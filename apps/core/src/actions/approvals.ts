import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { HTTP_STATUS, ZtrError, defineAction, type ActionDef, type ErrorCode, type Principal } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { lintCopy } from '../ai/lint.js';
import { OWNER_IN_PERSON_ACTIONS, executeAction, isChatDecision, ownerInPersonRefusal, sameEnd, type ExecuteDeps } from '../registry/execute.js';
import { RULE_CHANGED, actionBindingHash, approvedMaxMicros, approvedMoneyMicros, assertDecisionAuthority, isUuid } from '../registry/approval.js';
import { usdAtMost } from '../registry/approval-summary.js';
import { remaining as remainingSpend } from '../usage/reserve.js';
import { emitEvent } from '../registry/events.js';
import { STILL_WORKING, waitForLock } from '../registry/lock-wait.js';
import { MAYBE_HANDED_OVER } from '../sequence/handover.js';
import { launchTicketCurrent } from '../campaigns/review.js';
import { loadBudget } from '../usage/breaker.js';
import { PERSON_ERASED } from '../privacy/approvals.js';

/** The action whose tickets bind a launch's reviewed content. */
const LAUNCH_SUBMIT = 'campaigns.launches.submit';

/** The action whose tickets hold a file. */
const CSV_IMPORT = 'import.csv.start';

const { APPROVAL_STATUSES } = schema;

const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
const LIMIT_NAME = { per_day: 'daily', per_month: 'monthly' } as const;

/**
 * The error `approvals.decide` returns when the approved action fails while it runs. The
 * decision rolls back with it (the ticket stays pending), so the message says why in plain words
 * and that the approval is still waiting; code and details are kept (plus `approvalId` and
 * `approvalStatus: 'pending'`). It says that nothing was spent only for a spend-limit refusal when
 * no provider was called during this decision (the router writes a usage row for every provider
 * attempt, committed even when this transaction rolls back); otherwise it warns that money may
 * already be spent or a provider run started. A start the provider itself refused
 * (`forbidden` with `details.reason: 'provider_refused_start'`, or `invalid_input` with
 * `details.reason: 'provider_rejected_start'` and status 400) also says that nothing was spent,
 * when it was the only provider call of the decision. So does an error that says itself that the provider charged
 * nothing (`details.charged: false`, a refused purchase), when the ledger holds no cost since the decision began;
 * its free calls (the price, the balance) do not count. `approval_required` passes through unchanged, and so
 * do `still_working` (`waitForLock`): nothing ran, `maybe_handed_over` (`sequence/handover.ts`): approving again is
 * then the right thing to do, and `rule_changed` (`registry/approval.ts`): every yes to that ticket is refused, so
 * it does not say that the approval is still waiting. An update of a tool (`tools.upgrade`) costs nothing and starts
 * no run, so its failure speaks of neither.
 */
export async function decideRunFailure(tx: Tx, err: unknown, approvalId: string, approvedMax: number | undefined, actionId?: string | null): Promise<unknown> {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== 'string' || !Object.prototype.hasOwnProperty.call(HTTP_STATUS, code) || code === 'approval_required') return err;
  const passed = (err as { details?: { reason?: unknown } | null }).details?.reason;
  if (passed === STILL_WORKING || passed === MAYBE_HANDED_OVER || passed === RULE_CHANGED) return err;
  const orig = err as { message?: unknown; details?: unknown };
  const details = (orig.details && typeof orig.details === 'object' && !Array.isArray(orig.details) ? orig.details : {}) as Record<string, unknown>;
  const reason = details.reason;
  if (actionId === 'tools.upgrade') {
    const m = typeof orig.message === 'string' && orig.message !== '' ? orig.message.replace(/[.\s]+$/, '') : code;
    return new ZtrError(code as ErrorCode, `The update did not finish: ${m}. The approval is still waiting.`, { ...details, approvalId, approvalStatus: 'pending' });
  }
  const budgetReason = code === 'quota_exhausted' && (reason === 'per_run' || reason === 'per_day' || reason === 'per_month' || reason === 'approved_max');
  const max = approvedMax !== undefined ? ` (${usdAtMost(approvedMax)})` : '';
  let why: string;
  if (budgetReason && (reason === 'per_day' || reason === 'per_month')) {
    // Read in a savepoint: a failing read must not hide the refusal itself.
    const budget = await tx.transaction((sp) => loadBudget(sp)).catch(() => null);
    const limit = budget ? ` (${usd(reason === 'per_day' ? budget.perDayMicros : budget.perMonthMicros)})` : '';
    why = `the ${LIMIT_NAME[reason]} spend limit${limit} has no room left for this run (${approvedMax === undefined ? 'this approval carries no maximum cost' : `approved maximum ${usdAtMost(approvedMax)}`})`;
  } else if (budgetReason) {
    why = reason === 'per_run' ? `this run has reached the most it may spend${max}` : `the approved maximum${max} is used up`;
  } else {
    const m = typeof orig.message === 'string' && orig.message !== '' ? orig.message : code;
    why = m.replace(/[.\s]+$/, '');
  }
  // `now()` is this transaction's start: a usage row since then means a provider was called
  // (rows of other runs of the workspace only make the answer more cautious).
  const { calls, paid } = await tx
    .transaction(async (sp) => {
      const u = schema.usageLedger;
      const r = await sp.execute<{ n: number; paid: number }>(
        sql`select count(*)::int as n, (count(*) filter (where ${u.costMicros} > 0))::int as paid from ${u} where ${u.occurredAt} >= now()`,
      );
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number.POSITIVE_INFINITY);
      return { calls: num(r.rows[0]?.n), paid: num(r.rows[0]?.paid) };
    })
    .catch(() => ({ calls: Number.POSITIVE_INFINITY, paid: Number.POSITIVE_INFINITY }));
  const called = calls > 0;
  // The provider refused to start the run (Apify HTTP 403 on `start`: no run exists, nothing
  // was charged). Only when that refused attempt is the single provider call of this decision.
  // The same for a start the provider rejected as a bad request (Apify HTTP 400 on `start`).
  const noRunStarted =
    (code === 'forbidden' && reason === 'provider_refused_start') || (code === 'invalid_input' && reason === 'provider_rejected_start' && details.status === 400);
  const refusedStart = noRunStarted && calls <= 1;
  const uncharged = details.charged === false && paid === 0;
  const message =
    (budgetReason && !called) || refusedStart || uncharged
      ? `The run could not start: ${why}. Nothing was spent and the approval is still waiting.`
      : `The run did not finish: ${why}. This may already have spent money or started a run at the provider; check the tool's runs before approving again. The approval is still waiting.`;
  return new ZtrError(code as ErrorCode, message, { ...details, approvalId, approvalStatus: 'pending' });
}

/**
 * The maximum cost of a paid action, as `estimateCost` returned it when the ticket was created. `moneyMicros` is
 * the part of it that is money, the rest is credits of a plan; without it all of it is money.
 */
export const CostEstimateView = z.object({ maxMicros: z.number(), moneyMicros: z.number().optional(), currency: z.literal('USD'), basis: z.string() });

export const ApprovalView = z.object({
  id: z.string(),
  kind: z.enum(['action', 'dispatch']),
  status: z.enum(APPROVAL_STATUSES),
  requestedBy: z.string(),
  decidedBy: z.string().nullable(),
  actionId: z.string().nullable(),
  /** As stored; a CSV import's file is left out and its size given as `fileBytes`. */
  input: z.unknown(),
  /** Free-form per kind; an action ticket for a paid action carries `cost` (null when the estimate failed). */
  preview: z.union([z.object({ cost: CostEstimateView.nullable().optional() }).loose(), z.null()]),
  expiresAt: z.date().nullable(),
  decidedAt: z.date().nullable(),
  createdAt: z.date(),
  result: z.unknown(),
});

/**
 * The stored input, but a CSV import's file (up to 20 MB of people's data) stays in the ticket: a reader
 * gets its size in bytes, `fileBytes`. Cut in the query, so a list of tickets does not load the files.
 */
const storedInput = schema.approval.input;
const shownInput = sql<unknown>`case
  when ${schema.approval.actionId} = ${CSV_IMPORT} and jsonb_typeof(${storedInput} -> 'contentBase64') = 'string'
  then (${storedInput} - 'contentBase64') || jsonb_build_object(
    'fileBytes', length(translate(${storedInput} ->> 'contentBase64', '= ' || chr(9) || chr(10) || chr(13), '')) * 3 / 4
  )
  else ${storedInput} end`;

const viewColumns = {
  id: schema.approval.id,
  kind: schema.approval.kind,
  status: schema.approval.status,
  requestedBy: schema.approval.requestedBy,
  decidedBy: schema.approval.decidedBy,
  actionId: schema.approval.actionId,
  input: shownInput,
  preview: schema.approval.preview,
  expiresAt: schema.approval.expiresAt,
  decidedAt: schema.approval.decidedAt,
  createdAt: schema.approval.createdAt,
  result: schema.approval.result,
};

/** What a reviewer reads before deciding: the copy, why it was written, and the copy check. */
export const ApprovalPreview = z
  .object({
    subject: z.string().nullable(),
    text: z.string().nullable(),
    groundedIn: z.array(z.object({ field: z.string(), source: z.string() })),
    lint: z.array(z.object({ rule: z.string(), severity: z.enum(['info', 'warning']), message: z.string() })),
    /** The HTML part that will be delivered, as stored (the web app shows it in a sandboxed frame). */
    html: z.string().nullable(),
    /** Every `href` in `html`, entity-decoded and de-duplicated, in order of first appearance. */
    links: z.array(z.string()),
    /** An action ticket for a paid action: the most it can cost (null when the estimate failed). */
    cost: CostEstimateView.nullable().optional(),
  })
  .loose();
export const ApprovalDetail = ApprovalView.extend({ preview: ApprovalPreview });

type Source = { field: string; source: string };

/** Turns the stored grounding refs (`assertion:<id>`, `offer:<id>`, ...) into field/source pairs. */
async function resolveGrounding(tx: Tx, refs: string[]): Promise<Source[]> {
  const out: Source[] = [];
  for (const ref of refs) {
    const i = ref.indexOf(':');
    const kind = i < 0 ? ref : ref.slice(0, i);
    const id = i < 0 ? '' : ref.slice(i + 1);
    if (kind === 'assertion' && isUuid(id)) {
      const [a] = await tx
        .select({
          field: schema.fieldAssertion.field,
          method: schema.fieldAssertion.method,
          source: schema.sourceRecord.source,
          toolId: schema.sourceRecord.toolId,
        })
        .from(schema.fieldAssertion)
        .leftJoin(schema.sourceRecord, eq(schema.sourceRecord.id, schema.fieldAssertion.sourceRecordId))
        .where(eq(schema.fieldAssertion.id, id))
        .limit(1);
      if (a) {
        out.push({ field: a.field, source: a.toolId ?? a.source ?? a.method });
        continue;
      }
    }
    const label = { offer: 'offer', step: 'campaign step', message: 'conversation message' }[kind];
    out.push({ field: label ?? kind, source: ref });
  }
  return out;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", '#x27': "'" };

/** The `href` values of an HTML part, entity-decoded, de-duplicated. */
export function htmlLinks(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    const v = raw.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (e, n: string) => {
      const k = n.toLowerCase();
      if (ENTITIES[k] !== undefined) return ENTITIES[k]!;
      if (k.startsWith('#x')) return String.fromCodePoint(parseInt(k.slice(2), 16));
      if (k.startsWith('#')) return String.fromCodePoint(parseInt(k.slice(1), 10));
      return e;
    });
    if (v) out.add(v);
  }
  return [...out];
}

async function approvalPreview(tx: Tx, row: { kind: string; input: unknown; preview: unknown }) {
  const stored = row.preview && typeof row.preview === 'object' ? (row.preview as Record<string, unknown>) : {};
  let subject: string | null = typeof stored.subject === 'string' ? stored.subject : null;
  let text: string | null = null;
  let html: string | null = null;
  const dispatchId = (row.input as { dispatchId?: unknown } | null)?.dispatchId;
  if (row.kind === 'dispatch' && typeof dispatchId === 'string' && isUuid(dispatchId)) {
    const [d] = await tx.select({ rendered: schema.dispatch.rendered }).from(schema.dispatch).where(eq(schema.dispatch.id, dispatchId)).limit(1);
    const r = d?.rendered as { subject?: string | null; text?: string; html?: string | null } | null | undefined;
    if (r) {
      subject = r.subject ?? subject;
      text = r.text ?? null;
      html = typeof r.html === 'string' && r.html !== '' ? r.html : null;
    }
  }
  const refs = Array.isArray(stored.groundedIn) ? stored.groundedIn.filter((x): x is string => typeof x === 'string') : [];
  const isAi = Array.isArray(stored.groundedIn);
  const lint = isAi
    ? (Array.isArray(stored.lint) ? (stored.lint as { code?: string; message?: string }[]) : []).map((l) => ({
        rule: String(l.code ?? 'lint'),
        severity: 'warning' as const,
        message: String(l.message ?? ''),
      }))
    : text
      ? lintCopy(text, { requireUnsubscribeHint: false }).issues.map((l) => ({ rule: l.code, severity: 'warning' as const, message: l.message }))
      : [];
  return { ...stored, subject, text, html, links: html ? htmlLinks(html) : [], groundedIn: await resolveGrounding(tx, refs), lint };
}

/** Full input, result and preview go to the requester and to principals who may decide. */
function seesDetail(p: Principal, row: { requestedBy: string }): boolean {
  return p.id === row.requestedBy || p.permissions.has('approvals:decide');
}

/** What anyone else reads: id, kind, state and title. */
function redactedView<T extends { input: unknown; result: unknown; preview: unknown }>(row: T): T {
  const stored = row.preview && typeof row.preview === 'object' ? (row.preview as Record<string, unknown>) : {};
  return { ...row, input: null, result: null, preview: { title: typeof stored.title === 'string' ? stored.title : null } };
}

/** Deciding a ticket that no longer waits; one that erasing a person closed says so in plain words. */
function alreadyDecided(row: { id: string; status: string; result: unknown }): ZtrError {
  const erased = (row.result as { reason?: unknown } | null)?.reason === PERSON_ERASED.reason;
  return new ZtrError('conflict', erased ? PERSON_ERASED.message : `approval "${row.id}" is ${row.status}`, {
    approvalId: row.id,
    status: row.status,
    ...(erased ? { reason: PERSON_ERASED.reason } : {}),
  });
}

export const ApprovalIdInput = z.object({ approvalId: z.string() });

export const ApprovalListInput = z.object({
  status: z.enum(APPROVAL_STATUSES).optional(),
  kind: z.enum(['action', 'dispatch']).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export const ApprovalListOutput = z.object({ approvals: z.array(ApprovalView) });

export const ApprovalDecideInput = z.object({
  approvalId: z.string(),
  decision: z.enum(['approve', 'reject']),
  note: z.string().max(2000).optional(),
  /**
   * The ticket's binding, as `get_approval` (or `dashboard.decisions`) showed it. Required for the
   * MCP `approve` tool's decision; optional for anyone else, who is refused (`conflict`, reason
   * `binding_mismatch`) when it is given and no longer matches.
   */
  bindingHash: z.string().max(200).optional(),
});
export const ApprovalDecideOutput = z.object({
  approvalId: z.string(),
  status: z.enum(APPROVAL_STATUSES),
  result: z.unknown().optional(),
});

/**
 * `approvals.list`, `approvals.get`, `approvals.decide`. `decide` re-enters the executor to run
 * the stored input as the approver, so the definitions close over `deps`.
 */
export function approvalActions(deps: ExecuteDeps): ActionDef<any, any>[] {
  const list = defineAction({
    id: 'approvals.list',
    version: 1,
    title: 'List approvals',
    description: 'Lists approval tickets, newest first, optionally filtered by status and kind.',
    input: ApprovalListInput,
    output: ApprovalListOutput,
    effects: ['read'],
    permissions: [],
    idempotent: true,
    async handler(ctx, input) {
      const t = schema.approval;
      const where: SQL[] = [];
      if (input.status) where.push(eq(t.status, input.status));
      if (input.kind) where.push(eq(t.kind, input.kind));
      const rows = await ctx.tx
        .select(viewColumns)
        .from(t)
        .where(where.length ? and(...where) : undefined)
        .orderBy(desc(t.createdAt))
        .limit(input.limit);
      return { approvals: rows.map((r) => (seesDetail(ctx.principal, r) ? r : redactedView(r))) };
    },
  });

  const get = defineAction({
    id: 'approvals.get',
    version: 1,
    title: 'Get approval',
    description: 'Returns one approval ticket with its status, a reviewer preview (subject, text, what it is grounded in, copy lint) and, once approved, the result.',
    input: ApprovalIdInput,
    output: ApprovalDetail,
    effects: ['read'],
    permissions: [],
    idempotent: true,
    async handler(ctx, input) {
      if (!isUuid(input.approvalId)) throw new ZtrError('not_found', `approval "${input.approvalId}" not found`);
      const [row] = await ctx.tx
        .select(viewColumns)
        .from(schema.approval)
        .where(eq(schema.approval.id, input.approvalId))
        .limit(1);
      if (!row) throw new ZtrError('not_found', `approval "${input.approvalId}" not found`);
      if (!seesDetail(ctx.principal, row)) {
        const r = redactedView(row);
        return { ...r, preview: { ...(r.preview as object), subject: null, text: null, html: null, links: [], groundedIn: [], lint: [] } };
      }
      return { ...row, preview: await approvalPreview(ctx.tx, row) };
    },
  });

  const decide = defineAction({
    id: 'approvals.decide',
    version: 1,
    title: 'Decide approval',
    description:
      'Approves or rejects a pending ticket. Approving an action ticket runs its stored input as the approver.',
    input: ApprovalDecideInput,
    output: ApprovalDecideOutput,
    effects: ['write'],
    permissions: ['approvals:decide'],
    idempotent: false,
    async handler(ctx, input) {
      const { principal, tx } = ctx;
      const t = schema.approval;
      if (!isUuid(input.approvalId)) throw new ZtrError('not_found', `approval "${input.approvalId}" not found`);
      const [row] = await waitForLock(tx, (sp) => sp.select().from(t).where(eq(t.id, input.approvalId)).limit(1).for('update'));
      if (!row) throw new ZtrError('not_found', `approval "${input.approvalId}" not found`);
      const chatDecision = isChatDecision(ctx);
      if (row.status !== 'pending' && !chatDecision) {
        throw alreadyDecided(row);
      }
      // The channel of a dispatch ticket is read from the dispatch row itself, never from its preview.
      const dispatchId = row.kind === 'dispatch' ? (row.input as { dispatchId?: unknown } | null)?.dispatchId : undefined;
      const [target] =
        typeof dispatchId === 'string' && isUuid(dispatchId)
          ? await tx.select({ provider: schema.dispatch.provider }).from(schema.dispatch).where(eq(schema.dispatch.id, dispatchId)).limit(1)
          : [];
      // One check for who may decide (registry/approval.ts).
      await assertDecisionAuthority(tx, principal, {
        ticket: { kind: row.kind, requestedBy: row.requestedBy, bindingHash: row.bindingHash, preview: row.preview, dispatchProvider: target?.provider ?? null },
        chatDecision,
        bindingHash: input.bindingHash,
      });
      // A person who sends the bindingHash of the version they reviewed (the Dashboard does) is
      // refused when the ticket now binds something else. Optional: without it nothing changes.
      if (!chatDecision && input.bindingHash !== undefined && input.bindingHash !== row.bindingHash) {
        throw new ZtrError('conflict', `approval "${row.id}" no longer matches what was reviewed; read it again`, {
          approvalId: row.id,
          status: row.status,
          reason: 'binding_mismatch',
        });
      }
      if (row.status !== 'pending') {
        // A chat decision repeated after it was made returns what the first one stored.
        const same = (input.decision === 'approve' && row.status === 'approved') || (input.decision === 'reject' && row.status === 'rejected');
        if (chatDecision && same && row.decidedBy === principal.id) {
          return { approvalId: row.id, status: row.status, ...(row.status === 'approved' && row.kind === 'action' ? { result: row.result } : {}) };
        }
        throw alreadyDecided(row);
      }

      const now = ctx.now();
      const finish = async (status: (typeof APPROVAL_STATUSES)[number], extra: { result?: unknown } = {}) => {
        await tx
          .update(t)
          .set({
            status,
            ...(status === 'expired' || status === 'void' ? {} : { decidedBy: principal.id, decidedAt: now }),
            ...('result' in extra ? { result: extra.result === undefined ? null : extra.result } : {}),
          })
          .where(eq(t.id, row.id));
        await emitEvent(tx, ctx.workspaceId, {
          type: 'approval.decided',
          actor: principal.id,
          entityType: 'approval',
          entityId: row.id,
          payload: { approvalId: row.id, kind: row.kind, status, note: input.note ?? null },
        });
        return { approvalId: row.id, status, ...('result' in extra ? { result: extra.result } : {}) };
      };

      if (row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime()) return finish('expired');
      if (input.decision === 'reject') return finish('rejected');
      if (row.kind === 'dispatch') return finish('approved');

      // A launch ticket approves the content a person reviewed: when the launch's messages, senders
      // or limits changed since (or it was reviewed again), the ticket is void, never approved.
      if (row.actionId === LAUNCH_SUBMIT && !(await launchTicketCurrent(tx, row.input))) {
        return finish('void', { result: { reason: 'launch_changed', hint: 'review the launch again and submit the new content hash' } });
      }
      const def = row.actionId === null ? undefined : deps.registry.get(row.actionId);
      // No ticket starts one of these. The executor refuses it as well; said here, it is not reported as a
      // run that failed and may have spent money.
      if (def && OWNER_IN_PERSON_ACTIONS.has(def.id)) throw ownerInPersonRefusal(def.id);
      if (!def || actionBindingHash(def, row.input) !== row.bindingHash) return finish('void');

      // The action may read the same input with one more default than when the ticket was made. Its
      // stored binding was checked just above; it is now rebound, in this transaction, to the input as
      // it is read today, so the executor (and a tool handler that looks up the ticket it runs under by
      // binding hash) sees one consistent binding.
      const current = def.input.safeParse(row.input);
      const rebind =
        current.success && actionBindingHash(def, current.data) !== row.bindingHash
          ? { input: current.data as unknown, bindingHash: actionBindingHash(def, current.data) }
          : {};
      // Stamp the decider on the still-pending row: the executor accepts `approvalId` only for
      // this state, and `finish('approved')` below closes it in the same transaction.
      await tx.update(t).set({ decidedBy: principal.id, decidedAt: now, ...rebind }).where(eq(t.id, row.id));
      // The maximum the person approved, from the ticket: a price that rose since does not raise it.
      const maxMicros = approvedMaxMicros(row.preview);
      // A chat decision re-checks that the money in the ticket's maximum still fits the spending limit.
      const money = approvedMoneyMicros(row.preview) ?? 0;
      if (chatDecision && money > 0) {
        const room = await remainingSpend(tx, now);
        // No room to report means that the spending limit is off.
        const over = room === null ? null : money > room.dayMicros ? { reason: 'per_day', remainingMicros: room.dayMicros } : money > room.monthMicros ? { reason: 'per_month', remainingMicros: room.monthMicros } : null;
        if (over) {
          throw new ZtrError('budget_exceeded', `this approval may cost more than the ${over.reason === 'per_day' ? 'daily' : 'monthly'} spend limit has left`, {
            approvalId: row.id,
            reason: over.reason,
            estimateMicros: money,
            remainingMicros: over.remainingMicros,
          });
        }
      }
      let result: unknown;
      try {
        result = await executeAction(deps, def.id, row.input, principal, {
          tx,
          ...sameEnd(ctx),
          approvalId: row.id,
          ...(maxMicros !== undefined ? { approvedMaxMicros: maxMicros } : {}),
        });
      } catch (err) {
        // The decision rolls back with the failed run; say why, in plain words.
        throw await decideRunFailure(tx, err, row.id, maxMicros, row.actionId);
      }
      return finish('approved', { result });
    },
  });

  return [list, get, decide];
}
