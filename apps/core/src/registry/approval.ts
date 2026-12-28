import { createHash } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { ZtrError, moduleMembers, type ActionDef, type CostEstimate, type EstimateCtx, type Principal } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { emitEvent } from './events.js';
import { canonicalJson } from './idempotency.js';
import { handlerMayRun } from './handler-allowlist.js';
import { jobMayRun } from './job-allowlist.js';
import { assertPairedKeyCall } from './paired-key.js';
import { isPairedKey } from '../auth/principal.js';
import { resolveEntityId } from '../people/people.js';
import { RAISE_LIMITS_HINT, isOwnerAssistant, loadLimits, type Limits } from '../usage/limits.js';
import { loadBudget } from '../usage/breaker.js';
import { remaining as remainingSpend } from '../usage/reserve.js';
import { toolRuntimeFromEnv } from '../tools/install.js';
import type { ToolUpdate } from '../tools/upgrade-preview.js';

/** Action-kind approval tickets live this long. */
export const APPROVAL_TTL_MS = 72 * 3600_000;

const GATED_EFFECTS = new Set(['write', 'outbound', 'spend']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

/** sha256 (hex) over the canonical JSON (sorted keys) of `parts`. Reused by dispatch. */
export function bindingHash(parts: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(parts)).digest('hex');
}

/** The binding of an action-kind approval: action id, registry version and parsed input. */
export function actionBindingHash(def: Pick<ActionDef<any, any>, 'id' | 'version'>, input: unknown): string {
  return bindingHash({ actionId: def.id, version: def.version, input });
}

/** A human using the web UI or the CLI. */
export function isHumanSession(principal: Principal): boolean {
  return principal.kind === 'user' && (principal.via === 'web' || principal.via === 'cli');
}

/**
 * True when the principal is not a human web/cli user and the action's effects include `write`,
 * `outbound` or `spend`. An operator skips the wait for `write` only, never for `outbound` or
 * `spend`.
 */
export function needsApproval(def: ActionDef<any, any>, principal: Principal): boolean {
  if (isHumanSession(principal)) return false;
  if (principal.operator) return def.effects.includes('outbound') || def.effects.includes('spend');
  return def.effects.some((e) => GATED_EFFECTS.has(e));
}

// ---- The approval mode ------------------------------------------------------
// What an assistant acting for the owner (an API key or OAuth client with role owner) may run without
// a ticket follows the workspace's approval mode and limits, as this table says:
//
// | Action                                   | ask_every | ask_launches | within_limits                      |
// |------------------------------------------|-----------|--------------|------------------------------------|
// | paid, estimate fits the spending limit   | ask       | run          | run                                |
// | paid, no estimate available              | ask       | ask          | ask                                |
// | paid, estimate over the spending limit   | refused   | refused      | refused                            |
// | purchase (PURCHASE_ACTIONS), fits        | ask       | ask          | ask                                |
// | campaign launch                          | ask       | ask          | run if recipients and cost fit     |
// | single message (SINGLE_MESSAGE_ACTIONS)  | ask       | run          | run                                |
// | any other outbound action                | ask       | ask          | ask                                |
// | write (no send, no spend)                | run       | run          | run                                |
// | permission grant (direct call)           | ask       | ask          | ask                                |
// | loosens a rule (direct call)             | ask       | ask          | ask                                |
// | update of a module                       | ask       | ask          | ask                                |
//
// A purchase of a domain or a mailbox always asks, because a domain is not refunded and a mailbox is
// charged again at every renewal, outside these limits. It is a call of its own: another action cannot
// make it or approve its ticket (`ctx.run`), whoever started that action, and the router serves the
// buying methods to nothing else (`tools/router.ts`). A person in the web app needs no ticket for it, but
// the spending limit counts for them too (tools/router.ts).
//
// The spending limit is off until somebody switches it on (usage/limits.ts). Off, every estimate fits: no row
// of the table refuses, and a paid call runs without a question where its row says `run`. On, it counts the money
// of an estimate (`moneyMicros`), not the credits; a person who is asked still approves the whole.
//
// An update of a module asks everybody but a person and the owner's operator key over REST (`updateTicket`).
// The two rows before it are rules of the action's input, not its effects (`registerDirectCallRule`, and
// `TOOL_GRANT_ACTIONS` for the tool actions that record a grant): they hold for every caller that is not
// a person, and a withdrawal of permission or a stricter rule never asks anyone.
//
// A refusal over the spending limit comes before any other question. A person (web app or CLI) never waits; every other
// principal (a member key, a tool's job, a user over MCP) keeps `needsApproval`. The policy gate still
// checks every message at send time, and a run that goes ahead still gets its execution budget and its
// reservations (execute.ts, usage/reserve.ts): the mode decides who asks, never how much may be spent.

export type AskReason = 'mode' | 'purchase' | 'no_estimate' | 'over_launch_limit' | 'not_owner' | 'permission_grant' | 'loosens_rule' | 'tool_update';

/**
 * What a `no_estimate` ticket says about its cost (`preview.costNote`): there is no maximum, and a
 * person's approval runs it bounded only by the spending limit (owner decision), when one is on.
 */
export const NO_ESTIMATE_NOTE =
  'No cost estimate: this action has no maximum cost. If a person approves it, only the spending limit stops it.';
/** The same while the spending limit is off: then nothing bounds it. */
export const NO_ESTIMATE_NO_LIMIT_NOTE = 'ZTR cannot say what this will cost, and no spending limit is on.';

export type Requirement =
  | { kind: 'run' }
  | { kind: 'ask'; reason: AskReason }
  | { kind: 'refuse'; reason: 'per_day' | 'per_month'; estimateMicros: number; remainingMicros: number };

/** The fixed list of single-message actions: one message to one person, ticketed only in `ask_every`. */
export const SINGLE_MESSAGE_ACTIONS: ReadonlySet<string> = new Set([
  'inbox.reply.draft',
  'dispatch.channel.create',
  'mailboxes.send_test',
  'telegram.inbox.reply',
  'telegram.send',
  'whatsapp.inbox.reply',
  'whatsapp.send',
]);

/** The campaign launch: the one outbound action `within_limits` may start without asking. */
export const LAUNCH_SUBMIT_ACTIONS: ReadonlySet<string> = new Set(['campaigns.launches.submit']);

/**
 * The fixed list of tool actions whose direct call records a permission grant: they ask a
 * person in every mode, as `permission.record` does. Core's list only: a tool cannot add itself or another.
 */
export const TOOL_GRANT_ACTIONS: ReadonlySet<string> = new Set(['voice.consent.record']);

const MAILBOX_PROVIDERS_TOOL = 'mailbox-providers';

/**
 * The fixed list of purchases: action id -> the one tool that serves it. A direct call asks a person
 * in every mode. Core's list only: a tool cannot add itself, and another tool's action of that id is not one.
 */
export const PURCHASE_ACTIONS: ReadonlyMap<string, string> = new Map([
  ['mailbox_providers.domains.buy', MAILBOX_PROVIDERS_TOOL],
  ['mailbox_providers.mailboxes.buy', MAILBOX_PROVIDERS_TOOL],
]);

/** A core id from core, a tool id from the tool named before its first dot: no other tool's action of that id. */
function servedByItsOwner(def: Pick<ActionDef<any, any>, 'id' | 'toolId'>): boolean {
  const head = def.id.split('.')[0]!;
  return def.toolId === undefined ? head !== 'telegram' && head !== 'whatsapp' : def.toolId === head;
}

function isSingleMessage(def: Pick<ActionDef<any, any>, 'id' | 'toolId'>): boolean {
  return SINGLE_MESSAGE_ACTIONS.has(def.id) && servedByItsOwner(def);
}

function isToolGrant(def: Pick<ActionDef<any, any>, 'id' | 'toolId'>): boolean {
  return TOOL_GRANT_ACTIONS.has(def.id) && def.toolId !== undefined && servedByItsOwner(def);
}

/** One of `PURCHASE_ACTIONS`, from the tool that serves it. */
export function isPurchase(def: Pick<ActionDef<any, any>, 'id' | 'toolId'>): boolean {
  return def.toolId !== undefined && PURCHASE_ACTIONS.get(def.id) === def.toolId;
}

function isLaunchSubmit(def: Pick<ActionDef<any, any>, 'id' | 'toolId'>): boolean {
  return LAUNCH_SUBMIT_ACTIONS.has(def.id) && def.toolId === undefined;
}

const RUN: Requirement = { kind: 'run' };
const ask = (reason: AskReason): Requirement => ({ kind: 'ask', reason });

/**
 * Whether this call runs, waits for a ticket or is refused (the table above). `def` is the action as
 * the gate sees it: a spend another ticket or grant carries (capped spend, a dispatch ticket's cost,
 * a conditional no-spend call) is already taken out. `estimate` is the action's own maximum (null when
 * it has none); `remaining` what the spending limit still allows (null while it is off: nothing is refused);
 * `launch` the reviewed launch's facts, when the call is a launch submit and they are known.
 */
export function approvalRequirement(a: {
  def: ActionDef<any, any>;
  principal: Principal;
  limits: Limits;
  estimate: CostEstimate | null;
  remaining: { dayMicros: number; monthMicros: number } | null;
  launch?: { recipients: number };
}): Requirement {
  const { def, principal, limits, estimate, remaining } = a;
  if (isHumanSession(principal)) return RUN;
  if (!isOwnerAssistant(principal)) return needsApproval(def, principal) ? ask('not_owner') : RUN;

  const spends = def.effects.includes('spend');
  const launch = isLaunchSubmit(def);
  // 1. The spending limit: an estimate whose money does not fit is refused, before any launch or mode question.
  const money = estimate === null ? 0 : moneyOf(estimate);
  if (remaining !== null && (spends || launch) && money > 0) {
    if (money > remaining.dayMicros) {
      return { kind: 'refuse', reason: 'per_day', estimateMicros: money, remainingMicros: remaining.dayMicros };
    }
    if (money > remaining.monthMicros) {
      return { kind: 'refuse', reason: 'per_month', estimateMicros: money, remainingMicros: remaining.monthMicros };
    }
  }
  // A purchase asks in every mode, whatever else its effects say.
  if (isPurchase(def)) return ask(estimate === null ? 'no_estimate' : 'purchase');
  // 2. A campaign launch: only `within_limits` starts one, and only one it can count and price.
  if (launch) {
    if (limits.approvalMode !== 'within_limits') return ask('mode');
    if (!a.launch || a.launch.recipients > limits.maxRecipients) return ask('over_launch_limit');
    if (spends && estimate === null) return ask('no_estimate');
    return RUN;
  }
  // 3. One message to one person: asks only in `ask_every` (its price is reserved at send).
  if (isSingleMessage(def)) return limits.approvalMode === 'ask_every' ? ask('mode') : RUN;
  // 4. Any other outbound action (warmup start, held-message release, VoyCiv campaign operations).
  if (def.effects.includes('outbound')) return ask('mode');
  // 5. A paid action: without an estimate it always asks; with one that fits, the mode decides.
  if (spends) {
    if (estimate === null) return ask('no_estimate');
    return limits.approvalMode === 'ask_every' ? ask('mode') : RUN;
  }
  // 6. A write (or admin) with no send and no spend.
  return RUN;
}

/** A purchase the day or month limit has no room for: nothing was bought, and only a person makes room. */
export function purchaseOverCap(reason: 'per_day' | 'per_month', details: { reason: string; estimateMicros: number; remainingMicros: number }): ZtrError {
  const cap = reason === 'per_day' ? 'daily' : 'monthly';
  return new ZtrError(
    'budget_exceeded',
    `nothing was bought: this purchase may cost more than the ${cap} spend limit has left. A person raises the ${cap} limit in the web app (Settings, Sending & approvals)`,
    { ...details, hint: RAISE_LIMITS_HINT },
  );
}

/** `budget_exceeded` for a refused requirement (the same details the router and the AI service give). */
function capRefusal(def: ActionDef<any, any>, r: Extract<Requirement, { kind: 'refuse' }>): ZtrError {
  const cap = r.reason === 'per_day' ? 'daily' : 'monthly';
  const details = { reason: r.reason, estimateMicros: r.estimateMicros, remainingMicros: r.remainingMicros };
  if (isPurchase(def)) return purchaseOverCap(r.reason, details);
  return new ZtrError('budget_exceeded', `"${def.id}" may cost more than the ${cap} spend limit has left`, details);
}

/**
 * The requirement for one call, with the workspace's limits, what is left under them and the action's estimate
 * read only for an owner assistant (nobody else's answer depends on them).
 */
async function requirementOf(
  tx: Tx,
  def: ActionDef<any, any>,
  input: unknown,
  principal: Principal,
  now: Date,
  estimateCtx: Omit<EstimateCtx, 'tx'> | undefined,
  launch?: { recipients: number },
): Promise<{ requirement: Requirement; estimate: CostEstimate | null }> {
  if (!isOwnerAssistant(principal)) {
    const requirement = approvalRequirement({ def, principal, limits: NO_LIMITS, estimate: null, remaining: null });
    return { requirement, estimate: null };
  }
  const priced = def.effects.includes('spend') || isLaunchSubmit(def);
  const estimate = priced ? await estimateCostFor(tx, def, input, principal, estimateCtx) : null;
  const limits = await loadLimits(tx);
  const remaining = priced ? await remainingSpend(tx, now) : null;
  const requirement = approvalRequirement({ def, principal, limits, estimate, remaining, ...(launch ? { launch } : {}) });
  return { requirement, estimate };
}

/** Placeholders for principals whose requirement does not read the limits (never consulted). */
const NO_LIMITS: Limits = {
  approvalMode: 'ask_every',
  chatApprovals: false,
  spendingLimit: { enabled: true, perDayMicros: 0, perMonthMicros: 0 },
  maxRecipients: 0,
};

/** What `estimateCost` gets when the executor did not supply `run` and `capability`. */
function bareEstimateCtx(tx: Tx, workspaceId: string): EstimateCtx {
  return {
    tx,
    workspaceId,
    run: async (id) => {
      throw new ZtrError('unavailable', `"${id}" cannot be run while estimating a cost here`);
    },
    capability: async (name) => {
      throw new ZtrError('unavailable', `capability "${String(name)}" is not available while estimating a cost here`);
    },
  };
}

const isAmount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function isCostEstimate(v: unknown): v is CostEstimate {
  const c = v as Partial<CostEstimate> | null;
  return (
    typeof c === 'object' &&
    c !== null &&
    isAmount(c.maxMicros) &&
    (c.moneyMicros === undefined || isAmount(c.moneyMicros)) &&
    c.currency === 'USD' &&
    typeof c.basis === 'string'
  );
}

/** The part of an estimate that the spending limit counts: its money. Without a `moneyMicros` that is all of it. */
function moneyOf(c: CostEstimate): number {
  return Math.min(c.moneyMicros ?? c.maxMicros, c.maxMicros);
}

/**
 * The action's own estimate of its maximum cost, or `null` when it has none, throws or returns
 * something malformed. It runs in a savepoint, so a failing statement inside it cannot abort the
 * transaction that creates the ticket, and anything it wrote is rolled back.
 */
async function estimateCostFor(
  tx: Tx,
  def: ActionDef<any, any>,
  input: unknown,
  principal: Principal,
  estimateCtx?: Omit<EstimateCtx, 'tx'>,
): Promise<CostEstimate | null> {
  if (!def.estimateCost) return null;
  const estimate = def.estimateCost.bind(def);
  try {
    return await tx.transaction(async (sp) => {
      const ctx: EstimateCtx = estimateCtx ? { ...estimateCtx, tx: sp } : bareEstimateCtx(sp, principal.workspaceId);
      const c = await estimate(ctx, input);
      if (!isCostEstimate(c)) throw new ZtrError('invalid_input', `"${def.id}" returned a malformed cost estimate`);
      const nothing = c.buysNothing === true;
      const maxMicros = nothing ? 0 : Math.ceil(c.maxMicros);
      return {
        maxMicros,
        ...(c.moneyMicros !== undefined ? { moneyMicros: Math.min(Math.ceil(c.moneyMicros), maxMicros) } : {}),
        currency: 'USD',
        basis: c.basis.slice(0, 300),
        ...(nothing ? { buysNothing: true as const } : {}),
      };
    });
  } catch {
    return null;
  }
}

/**
 * The action's estimate (or `null`), for the execution budget of a top-level paid action
 * that runs without a ticket. Same rules as a ticket's estimate: in a savepoint, malformed or
 * throwing estimates (an estimate that calls a priced method is refused) give `null`.
 */
export async function estimateCostOf(
  tx: Tx,
  def: ActionDef<any, any>,
  input: unknown,
  principal: Principal,
  estimateCtx?: Omit<EstimateCtx, 'tx'>,
): Promise<CostEstimate | null> {
  return estimateCostFor(tx, def, input, principal, estimateCtx);
}

/**
 * Inserts a pending action-kind approval holding the parsed input; expires in 72 h. The preview
 * carries the action's cost estimate (`cost`, `null` without one); a failing estimate still
 * creates the ticket and never runs the action.
 */
export async function createActionApproval(
  tx: Tx,
  def: ActionDef<any, any>,
  input: unknown,
  principal: Principal,
  now: Date = new Date(),
  estimateCtx?: Omit<EstimateCtx, 'tx'>,
  /** The estimate the decision already made (not run again) and why the call asks. */
  known?: { cost: CostEstimate | null; reason: AskReason; change?: RuleChange; basis?: unknown; title?: string; update?: ToolUpdate },
): Promise<{ approvalId: string; expiresAt: Date }> {
  const hash = actionBindingHash(def, input);
  // The same principal proposing the same action and input while its ticket waits gets that
  // ticket again, also when two calls race: the lookup and the insert run under one advisory lock on
  // the binding (`ticketLockKey`, shared with tools that write their own tickets, e.g. VoyCiv).
  const reused = await pendingTicketFor(tx, { workspaceId: principal.workspaceId, requestedBy: principal.id, actionId: def.id, bindingHash: hash, now });
  const held = await heldBasis(tx, def, input, known);
  if (reused && !isPurchase(def) && !(held && (await replaceOldRule(tx, reused.approvalId, held.basis)))) return reused;
  const expiresAt = new Date(now.getTime() + APPROVAL_TTL_MS);
  const cost = known ? known.cost : await estimateCostFor(tx, def, input, principal, estimateCtx);
  if (reused && isPurchase(def) && !(await replaceOldQuote(tx, reused.approvalId, cost))) return reused;
  const [row] = await tx
    .insert(schema.approval)
    .values({
      workspaceId: principal.workspaceId,
      kind: 'action',
      status: 'pending',
      requestedBy: principal.id,
      actionId: def.id,
      input: input === undefined ? null : input,
      bindingHash: hash,
      preview: {
        title: known?.title ?? def.title,
        effects: def.effects,
        version: def.version,
        cost,
        ...(known ? { reason: known.reason } : {}),
        ...(known?.reason === 'no_estimate' ? { costNote: (await loadBudget(tx)).enabled ? NO_ESTIMATE_NOTE : NO_ESTIMATE_NO_LIMIT_NOTE } : {}),
        ...(known?.change ? { change: known.change } : {}),
        ...(known?.update ? { update: known.update } : {}),
        ...held,
      },
      expiresAt,
    })
    .returning({ id: schema.approval.id });
  await emitEvent(tx, principal.workspaceId, {
    type: 'approval.requested',
    actor: principal.id,
    entityType: 'approval',
    entityId: row!.id,
    payload: { approvalId: row!.id, kind: 'action', actionId: def.id },
  });
  return { approvalId: row!.id, expiresAt };
}

/**
 * A purchase asked again when its waiting ticket no longer says what it costs: that ticket is closed, so the
 * person reads the price of now on a new one. False: it still says the same, there is no price now, or somebody
 * is deciding it right now (its row is locked).
 */
async function replaceOldQuote(tx: Tx, approvalId: string, cost: CostEstimate | null): Promise<boolean> {
  if (cost === null) return false;
  const t = schema.approval;
  const [row] = await tx.select({ preview: t.preview }).from(t).where(and(eq(t.id, approvalId), eq(t.status, 'pending'))).limit(1).for('update', { skipLocked: true });
  if (!row || canonicalJson((row.preview as { cost?: unknown } | null)?.cost ?? null) === canonicalJson(cost)) return false;
  await tx
    .update(t)
    .set({ status: 'void', result: { reason: 'price_changed', hint: 'a newer request says what it costs now' } })
    .where(eq(t.id, approvalId));
  return true;
}

/**
 * The same for a ticket that holds the rule it was made under (`preview.basis`): when that rule changed since, the
 * ticket is closed. True also while somebody is deciding it (its row is locked): their yes is refused as outdated
 * (`assertBasisUnchanged`), so the caller gets a new ticket either way and never waits for them.
 */
async function replaceOldRule(tx: Tx, approvalId: string, basis: unknown): Promise<boolean> {
  const t = schema.approval;
  const [row] = await tx.select({ preview: t.preview }).from(t).where(eq(t.id, approvalId)).limit(1);
  if (sameBasis(row?.preview, basis)) return false;
  const [free] = await tx.select({ id: t.id }).from(t).where(and(eq(t.id, approvalId), eq(t.status, 'pending'))).limit(1).for('update', { skipLocked: true });
  if (free) {
    await tx
      .update(t)
      .set({ status: 'void', result: { reason: RULE_CHANGED, hint: 'a newer request shows how it is now' } })
      .where(eq(t.id, approvalId));
  }
  return true;
}

/**
 * Takes the transaction-scoped advisory lock of one ticket binding (workspace, requester,
 * binding hash), then returns that requester's pending, unexpired, undecided action ticket of the same
 * action and binding, or null. The lock is held until the transaction ends, so a racing call waits for
 * the first one's insert and then finds it. The key is computed in SQL from text; a tool that writes
 * its own tickets (VoyCiv `requestApproval`) computes the same key the same way.
 */
export async function pendingTicketFor(
  tx: Tx,
  a: { workspaceId: string; requestedBy: string; actionId: string; bindingHash: string; now: Date },
): Promise<{ approvalId: string; expiresAt: Date } | null> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`approval-ticket:${a.workspaceId}:${a.requestedBy}:${a.bindingHash}`}, 0))`);
  const t = schema.approval;
  const [row] = await tx
    .select({ id: t.id, expiresAt: t.expiresAt })
    .from(t)
    .where(
      and(
        eq(t.kind, 'action'),
        eq(t.status, 'pending'),
        eq(t.requestedBy, a.requestedBy),
        eq(t.actionId, a.actionId),
        eq(t.bindingHash, a.bindingHash),
        isNull(t.decidedAt),
        gt(t.expiresAt, a.now),
      ),
    )
    .orderBy(desc(t.createdAt))
    .limit(1);
  return row && row.expiresAt ? { approvalId: row.id, expiresAt: row.expiresAt } : null;
}

/**
 * Outbound authority outside a ticket decision (a person approving a launch with `approve: true`):
 * a person (`kind: 'user'`). No key or OAuth client has it. Ticket decisions go through
 * `assertDecisionAuthority` instead.
 */
export async function assertOutboundAuthority(_tx: Tx, principal: Principal, what: string): Promise<void> {
  if (principal.kind === 'user') return;
  throw new ZtrError('forbidden', `${what} needs a person`, { hint: 'ask the owner to do it in the web app' });
}

/** The hint every refused chat decision carries: only the MCP `approve` tool decides in chat. */
export const USE_APPROVE_TOOL_HINT = 'use the approve tool';

/** The ticket row facts `assertDecisionAuthority` judges (read under the row lock). */
export interface DecisionTicket {
  kind: 'action' | 'dispatch';
  requestedBy: string;
  bindingHash: string | null;
  preview: unknown;
  /** The dispatch's provider, read from the dispatch row (dispatch tickets only; null when none). */
  dispatchProvider?: string | null;
}

/**
 * The single check of who may decide a ticket.
 *
 * - An owner assistant (API key or OAuth client with role owner) decides only in chat: the workspace
 *   has `chatApprovals` on, the call came from the MCP `approve` tool (`chatDecision`, set by that
 *   tool's handler only, never by `propose_action`, REST, the CLI client or a nested call) and the
 *   `bindingHash` it sends is the ticket's. For it this one rule replaces "a requester may not decide"
 *   and "no key decides a paid dispatch". The hash proves the assistant read this ticket, not that a
 *   person agreed (accepted risk, docs/security.md).
 * - Everyone else keeps the earlier rules: an `ai_run` never decides; a requester may not decide its
 *   own ticket (a person in the web app may confirm a message they wrote); an action ticket, a dispatch
 *   that carries a cost and any other dispatch need a person (`kind: 'user'`).
 */
export async function assertDecisionAuthority(
  tx: Tx,
  principal: Principal,
  ctx: { ticket: DecisionTicket; chatDecision: boolean; bindingHash?: string | undefined },
): Promise<void> {
  const { ticket } = ctx;
  if (principal.kind === 'ai_run') throw new ZtrError('forbidden', 'ai_run principals may not decide approvals');
  if (isOwnerAssistant(principal)) {
    // Only the owner's own sign-in or an operator key approves in chat, never a limited key.
    if (!principal.operator) {
      throw new ZtrError('forbidden', 'only the owner\'s own assistant sign-in or an operator key may approve in chat', {
        reason: 'not_operator',
        hint: 'ask the owner to decide it in the web app (Dashboard, Approvals)',
      });
    }
    if (!ctx.chatDecision) {
      throw new ZtrError('forbidden', 'an assistant decides an approval only through the approve tool, after showing the person its summary', {
        reason: 'chat_decision_required',
        hint: USE_APPROVE_TOOL_HINT,
      });
    }
    if (!(await loadLimits(tx)).chatApprovals) {
      throw new ZtrError('forbidden', 'approving in chat is switched off for this workspace; the person decides in the web app', {
        reason: 'chat_approvals_off',
        hint: 'ask the owner to decide it in the web app (Dashboard, Approvals)',
      });
    }
    if (typeof ctx.bindingHash !== 'string' || ticket.bindingHash === null || ctx.bindingHash !== ticket.bindingHash) {
      throw new ZtrError('forbidden', 'the bindingHash does not match this ticket: read it with get_approval and show its summary first', {
        reason: 'binding_mismatch',
        hint: USE_APPROVE_TOOL_HINT,
      });
    }
    return;
  }
  if (ctx.chatDecision) {
    throw new ZtrError('forbidden', 'only an owner assistant decides in chat', { reason: 'not_owner', hint: 'ask the owner to decide it in the web app' });
  }
  // A person in the web app may confirm a message they wrote or edited themselves (a dispatch
  // ticket); every other requester, and every action ticket, needs someone else.
  const ownDispatchInWeb = ticket.kind === 'dispatch' && principal.kind === 'user' && principal.via === 'web';
  if (principal.id === ticket.requestedBy && !ownDispatchInWeb) {
    throw new ZtrError('forbidden', 'the requester cannot decide their own approval');
  }
  // An action ticket runs its stored input as the approver: only a person decides it.
  if (ticket.kind === 'action' && principal.kind !== 'user') {
    throw new ZtrError('forbidden', 'only a person may decide an action approval', { hint: 'ask the owner to decide it in the web app' });
  }
  if (ticket.kind === 'dispatch') {
    // A dispatch ticket that carries a cost approves spend too; the channel is read from the
    // dispatch row itself, never from the ticket's preview.
    if (principal.kind !== 'user' && dispatchTicketCarriesCost(ticket.preview, ticket.dispatchProvider ?? null)) {
      throw new ZtrError('forbidden', 'this message carries a cost: only a person may decide it', { hint: 'ask the owner to decide it in the web app' });
    }
    await assertOutboundAuthority(tx, principal, 'deciding an outbound approval');
  }
}

// ---- Sequencer host exemption (owner decision) ----------------------------
// Exactly these three bookkeeping host actions (apps/core/src/actions/sequence.ts) may run
// without an approval, and only for the system principal of the tool that owns the
// campaign (the loader registers that check per tool principal). Nothing else is exempt:
// `sequence.delegate` (outbound) and every send or spend still need a human-approved auto-send limit.

/** The only actions the exemption covers. */
export const SEQUENCE_HOST_ACTIONS: ReadonlySet<string> = new Set([
  'sequence.dispatch_update',
  'sequence.record_reply',
  'sequence.cancel_delegated',
]);

/** Decides whether a tool owns the campaign (or enrolment) named in a host action's input. */
export type SequenceOwnerCheck = (tx: Tx, input: unknown) => Promise<boolean>;

const sequenceOwnerChecks = new WeakMap<Principal, SequenceOwnerCheck>();

/** A tool's system principal (`tool:<id>`, kind `system`, via `job`): its tool id, else null. */
export function toolIdOfPrincipal(principal: Principal): string | null {
  if (principal.kind !== 'system' || principal.via !== 'job' || principal.operator) return null;
  if (!principal.id.startsWith('tool:')) return null;
  const id = principal.id.slice('tool:'.length);
  return id.length > 0 ? id : null;
}

/**
 * Called by the tool loader only, for the principal object it builds for tool code. Core
 * code is the only holder of these objects, so the check cannot be attached to another one.
 */
export function registerSequenceOwnerCheck(principal: Principal, check: SequenceOwnerCheck): void {
  if (toolIdOfPrincipal(principal) === null) throw new ZtrError('invalid_input', 'only tool system principals take a sequencer owner check');
  sequenceOwnerChecks.set(principal, check);
}

/** True for one of the three host actions as registered by core (not a tool action of that id). */
export function isSequenceHostAction(def: ActionDef<any, any>): boolean {
  return SEQUENCE_HOST_ACTIONS.has(def.id) && def.toolId === undefined;
}

/**
 * The exemption: `true` lets a tool principal run a host action without a ticket; a tool
 * principal that does not own the campaign gets `forbidden`. Anything else returns `false`
 * (normal approval rules). An action that sends or spends is never exempt.
 */
async function sequenceHostExempt(tx: Tx, def: ActionDef<any, any>, input: unknown, principal: Principal): Promise<boolean> {
  if (!isSequenceHostAction(def)) return false;
  const toolId = toolIdOfPrincipal(principal);
  if (toolId === null) return false;
  if (def.effects.some((e) => e !== 'write')) return false;
  const check = sequenceOwnerChecks.get(principal);
  if (!check || !(await check(tx, input))) {
    throw new ZtrError('forbidden', `tool "${toolId}" does not own this sequencer campaign`, { reason: 'not_campaign_owner', toolId });
  }
  return true;
}

/**
 * Executor hook: with `approvalId`, the call must be the single execution of an action-kind
 * ticket that this principal is approving right now (inside `approvals.decide`). Without one, a
 * principal that `needsApproval` gets a ticket instead of running the handler.
 * Returns a ticket to raise as `approval_required`, or `null` to proceed.
 */
export async function decideApproval(args: {
  tx: Tx;
  def: ActionDef<any, any>;
  input: unknown;
  principal: Principal;
  approvalId?: string;
  now: Date;
  /** `run` and `capability` for the action's `estimateCost` (read actions only). */
  estimateCtx?: Omit<EstimateCtx, 'tx'>;
  /**
   * Set only by the executor for a nested call that a capped-spend action covers and that is
   * already charged to a capped approval (or costs nothing): its `spend` is not gated again.
   */
  spendCovered?: boolean;
  /** Set only by the executor for a call another action makes (`ctx.run`): direct-call rules do not apply. */
  nested?: boolean;
}): Promise<{ approvalId: string; expiresAt: Date } | null> {
  const { tx, def, input, principal, approvalId } = args;
  // The terminal's key runs what its list names and is refused the rest. It never gets a ticket.
  if (isPairedKey(principal)) {
    await assertPairedKeyCall(tx, def, input, principal);
    return null;
  }
  if (approvalId !== undefined) {
    await assertApprovedExecution(tx, def, input, principal, approvalId);
    return null;
  }
  if (isToolUpdate(def) && !updatesAtOnce(principal, args.nested === true)) return updateTicket(args);
  // The yes to a module's new permissions is one a person gives on its own, to the names they see.
  if (args.nested && def.toolId === undefined && (def.id === 'tools.connect' || def.id === 'tools.configure') && (args.input as { allowNewPermissions?: unknown }).allowNewPermissions !== undefined) {
    throw new ZtrError('forbidden', "a module's new permissions are allowed with a call of its own, never by another action", { reason: 'permissions_nested' });
  }
  // Removing a module that waits for that yes would take the pause along (lifecycle.ts refuses the assistants).
  if (args.nested && def.toolId === undefined && def.id === 'tools.uninstall' && (await waitsForPermissions(tx, (args.input as { id: string }).id))) {
    throw new ZtrError('forbidden', 'a module that waits for new permissions is removed with a call of its own, never by another action', { reason: 'permissions_nested' });
  }
  // The yes is for this one purchase, so no other action buys on the side of its own yes.
  if (args.nested && isPurchase(def)) {
    throw new ZtrError('forbidden', `"${def.id}" buys something: it is called on its own, never by another action`, { reason: 'purchase_nested' });
  }
  // Deciding a ticket never waits for another ticket; its handler's `assertDecisionAuthority`
  // is the one check of who may decide (a member key's decision is refused there, not ticketed). It is a
  // call of its own: a person who starts another action has not seen the ticket that action would approve.
  if (def.id === 'approvals.decide' && def.toolId === undefined) {
    if (args.nested) throw new ZtrError('forbidden', 'an approval is decided on its own, never by another action', { reason: 'decision_nested' });
    return null;
  }
  if (args.nested && def.toolId === undefined && directCallRules.get(def)?.directOnly) {
    throw new ZtrError('forbidden', `"${def.id}" is called on its own, never by another action`, { reason: 'rule_nested' });
  }
  // What this input means decides, before the mode does (a permission grant or withdrawal, a looser rule).
  const rule = args.nested ? undefined : directCallRuleOf(def);
  if (rule) {
    const verdict = await rule(tx, input, principal);
    if (verdict === 'run') return null;
    if (verdict === 'ask') return createActionApproval(tx, def, input, principal, args.now, args.estimateCtx, { cost: null, reason: 'permission_grant' });
    if (verdict !== null) {
      const { ask: reason, change, basis } = verdict;
      return createActionApproval(tx, def, input, principal, args.now, args.estimateCtx, { cost: null, reason, change, basis });
    }
  }
  // A launch submit binds its ticket to the content a person reviewed; its
  // check may refuse the call or demand a ticket (also from a person), never skip one. For an
  // owner assistant the mode then decides: refused over a cap, else asked unless
  // `within_limits` and the launch's facts (handed over by the check) fit.
  const binding = ticketBindingOf(def);
  if (binding) {
    const checked = await binding.check(tx, input, principal);
    if (checked.ticket) {
      let known: { cost: CostEstimate | null; reason: AskReason } | undefined;
      if (isOwnerAssistant(principal)) {
        const { requirement, estimate } = await requirementOf(tx, def, input, principal, args.now, args.estimateCtx, checked.launch);
        if (requirement.kind === 'refuse') throw capRefusal(def, requirement);
        if (requirement.kind === 'run') return null;
        known = { cost: estimate, reason: requirement.reason };
      }
      const raised = await createActionApproval(tx, def, input, principal, args.now, args.estimateCtx, known);
      await binding.ticketed(tx, input, raised.approvalId);
      return raised;
    }
  }
  // A capped-spend action, and the nested call it covers, are gated here for their other
  // effects only; their spend is gated per paid step against a capped approval (execute.ts).
  // An action whose cost is shown on, and covered by, the dispatch ticket it ends in is gated
  // here for its other effects only; the person approving that dispatch approves its cost.
  const spendDeferred =
    cappedSpendOf(def) !== undefined || args.spendCovered === true || dispatchTicketSpend(def) || (await noSpendThisCall(tx, def, input));
  const { requirement, estimate } = await requirementOf(tx, spendDeferred ? withoutSpend(def) : def, input, principal, args.now, args.estimateCtx);
  if (requirement.kind === 'refuse') throw capRefusal(def, requirement);
  // A conditional spend that spends on this call (`tools.check` with `deep: true` on a paid probe)
  // runs only under a person's approved maximum: its handler refuses an unapproved paid call, so
  // it still asks in every mode rather than answer `conflict` (stricter than the table; a follow-up
  // may let the handler accept the mode's estimate budget).
  const conditionalPaid = !spendDeferred && conditionalSpendOf(def) !== undefined && isOwnerAssistant(principal);
  if (requirement.kind === 'run' && !conditionalPaid) return null;
  // A single message asks once, on the dispatch ticket that carries its cost (in `ask_every` that
  // dispatch ticket is the question; no action ticket comes before it). This holds
  // for the WhatsApp and Telegram reply and send actions too: they only draft through
  // `dispatch.channel.create`, which raises that ticket, and their price is reserved at send.
  if (isSingleMessage(def) && requirement.kind === 'ask' && requirement.reason === 'mode') return null;
  if (await sequenceHostExempt(tx, def, input, principal)) return null;
  // A listed read/bookkeeping core action of the subscriber's own tool.
  if (handlerMayRun(def, principal)) return null;
  // A granted job's listed people read/write, for the people of the run a person started or
  // approved (`assertJobScope`). The guard admits read/write effects only, never outbound or spend.
  if (jobMayRun(def, principal)) return null;
  const reason: AskReason = requirement.kind === 'ask' ? requirement.reason : 'mode';
  const known = isOwnerAssistant(principal) ? { cost: estimate, reason } : undefined;
  return createActionApproval(tx, def, input, principal, args.now, args.estimateCtx, known);
}

// ---- Updates of a module -----------------------------------------------------------------------
// New code for the server: a person says yes to one version of one module, having read what it may do that the
// installed one may not. Not a direct-call rule: those are for actions that only write, and this one's yes also
// fixes the version when the caller left it out.

/** Found by its id, so that no other definition of the action goes unasked. */
function isToolUpdate(def: Pick<ActionDef<any, any>, 'id' | 'toolId'>): boolean {
  return def.id === 'tools.upgrade' && def.toolId === undefined;
}

/**
 * A person in the web app, and the terminal. Core sees `ztr` as a REST call with the owner's operator key, which
 * only the owner makes, in person at a terminal. The same key over MCP belongs to an assistant.
 */
export function updatesAtOnce(principal: Principal, nested: boolean): boolean {
  if (isHumanSession(principal)) return true;
  return !nested && principal.kind === 'api_key' && principal.operator && principal.via === 'rest';
}

/** Whether the module, or a part that goes with it, waits for a person's yes to new permissions. */
async function waitsForPermissions(tx: Tx, toolId: string): Promise<boolean> {
  const t = schema.toolInstall;
  const rows = await tx.select({ settings: t.settings }).from(t).where(inArray(t.toolId, moduleMembers(toolId)));
  return rows.some((row) => (row.settings as { reapproval?: unknown } | null)?.reapproval === true);
}

/** The ticket of an update, or null when the call would change nothing (the action then says so itself). */
async function updateTicket(args: Parameters<typeof decideApproval>[0]): Promise<{ approvalId: string; expiresAt: Date } | null> {
  const { tx, def, principal } = args;
  // The ticket of a nested call would be rolled back with the call around it: nobody could say yes to it.
  if (args.nested) {
    throw new ZtrError('forbidden', 'a module is updated with a call of its own, never by another action', { reason: 'update_nested' });
  }
  const input = args.input as { id: string; version?: string };
  // Not imported at the top: the code of the tools imports this file.
  const { previewUpdate, updateTitle } = await import('../tools/upgrade-preview.js');
  const preview = await previewUpdate(tx, toolRuntimeFromEnv(), input);
  if (!preview) return null;
  const { update, basis } = preview;
  return createActionApproval(tx, def, { ...input, version: update.to }, principal, args.now, args.estimateCtx, {
    cost: null,
    reason: 'tool_update',
    title: updateTitle(update),
    update,
    basis,
  });
}

/** Refuses a yes to an update when the installed version or the package on offer is not the one the person read about. */
async function assertUpdateUnchanged(tx: Tx, input: unknown, approvalId: string, preview: unknown): Promise<void> {
  const { updateBasis } = await import('../tools/upgrade-preview.js');
  const now = await updateBasis(tx, toolRuntimeFromEnv(), input as { id: string; version: string });
  if (sameBasis(preview, now)) return;
  const details = { approvalId, reason: RULE_CHANGED, charged: false };
  if ((preview as { basis?: { from?: unknown } } | null)?.basis?.from !== now.from) {
    throw new ZtrError('conflict', 'This module is no longer at the version this request names. Nothing was changed. Ask for the update again.', details);
  }
  throw new ZtrError('conflict', 'The version this request names is no longer offered as it was. Nothing was changed. Ask for the update again.', details);
}

// ---- Direct-call rules ------------------------------------------------------------
// An action whose input, not its effects, decides whether a person must be asked: `permission.record`,
// and the tool actions core lists in `TOOL_GRANT_ACTIONS`. It is judged for a direct call only: an action that records permission
// nested (`ctx.run`) went through its own approval decision. The rule never sees an approved execution.

/** What the person reads on a ticket that loosens a rule, in core's own words: about what, the rule of now, the new one. */
export interface RuleChange {
  title: string;
  from: string;
  to: string;
}

/**
 * `ask`: raise a ticket whatever the mode; `run`: never one; `null`: the usual rules. Throws to refuse.
 * `loosens_rule`: a ticket too, which shows `change` and holds `basis`, the rule (JSON) that `change.from` describes.
 */
export type DirectCallVerdict = 'ask' | 'run' | null | { ask: 'loosens_rule'; change: RuleChange; basis: unknown };
export type DirectCallRule = (tx: Tx, input: unknown, principal: Principal) => Promise<DirectCallVerdict>;

export interface DirectCallOpts {
  /**
   * The rule as it is now, in the shape a verdict's `basis` has. Every ticket of the action holds it, and it is
   * read again when an approved one runs: a different rule refuses it. The handler runs right after, in the same
   * transaction, so read the rule `for update`: then nobody changes it in between.
   */
  basis?: (tx: Tx, input: unknown) => Promise<unknown>;
  /** The rule judges direct calls only, so a call by another action is refused: nobody would be asked. */
  directOnly?: boolean;
}

const directCallRules = new WeakMap<ActionDef<any, any>, DirectCallOpts & { rule: DirectCallRule }>();

/** Core only, and only for an action that neither sends nor spends: those keep the table above. */
export function registerDirectCallRule(def: ActionDef<any, any>, rule: DirectCallRule, opts: DirectCallOpts = {}): void {
  if (def.toolId !== undefined) throw new ZtrError('invalid_input', 'only core actions take a direct-call rule');
  if (def.effects.some((e) => e !== 'write')) throw new ZtrError('invalid_input', `"${def.id}" must only write to take a direct-call rule`);
  directCallRules.set(def, { ...opts, rule });
}

function directCallRuleOf(def: ActionDef<any, any>): DirectCallRule | undefined {
  if (def.toolId === undefined) return directCallRules.get(def)?.rule;
  return isToolGrant(def) ? toolGrantRule : undefined;
}

/** `details.reason` of a yes to a ticket whose rule changed, and the `result.reason` of one closed for it. */
export const RULE_CHANGED = 'rule_changed';

/** `{ basis }` for the ticket's preview: the verdict's, else what the action's `basis` reads now; undefined without one. */
async function heldBasis(tx: Tx, def: ActionDef<any, any>, input: unknown, known: { basis?: unknown } | undefined): Promise<{ basis: unknown } | undefined> {
  if (known && 'basis' in known) return { basis: known.basis ?? null };
  const read = def.toolId === undefined ? directCallRules.get(def)?.basis : undefined;
  return read && { basis: (await read(tx, input)) ?? null };
}

function sameBasis(preview: unknown, basis: unknown): boolean {
  const p = preview as { basis?: unknown } | null | undefined;
  return p?.basis !== undefined && canonicalJson(p.basis) === canonicalJson(basis);
}

/** Refuses a yes to a ticket of an action with a `basis` when the rule is not the one the ticket was made under. */
async function assertBasisUnchanged(tx: Tx, def: ActionDef<any, any>, input: unknown, approvalId: string, preview: unknown): Promise<void> {
  const now = await heldBasis(tx, def, input, undefined);
  if (!now || sameBasis(preview, now.basis)) return;
  throw new ZtrError('conflict', 'this rule was changed after the request was made; ask again', { approvalId, reason: RULE_CHANGED, charged: false });
}

/** A listed tool action only ever records a grant: anyone but a person asks for it. */
const toolGrantRule: DirectCallRule = async (tx, input, principal) => {
  if (isHumanSession(principal)) return null;
  await assertPersonExists(tx, String((input as { personId?: unknown } | null)?.personId));
  return 'ask';
};

/** `not_found` for a grant about nobody, before a person is asked about it. */
export async function assertPersonExists(tx: Tx, rawPersonId: string): Promise<void> {
  const notFound = () => new ZtrError('not_found', `person "${rawPersonId}" not found`);
  if (!isUuid(rawPersonId)) throw notFound();
  const personId = await resolveEntityId(tx, 'person', rawPersonId);
  const [person] = await tx.select({ id: schema.person.id }).from(schema.person).where(eq(schema.person.id, personId)).limit(1);
  if (!person) throw notFound();
}

async function assertApprovedExecution(
  tx: Tx,
  def: ActionDef<any, any>,
  input: unknown,
  principal: Principal,
  approvalId: string,
): Promise<void> {
  if (!isUuid(approvalId)) throw new ZtrError('not_found', `approval "${approvalId}" not found`);
  const t = schema.approval;
  const [row] = await tx
    .select({
      kind: t.kind,
      status: t.status,
      actionId: t.actionId,
      bindingHash: t.bindingHash,
      decidedBy: t.decidedBy,
      decidedAt: t.decidedAt,
      preview: t.preview,
    })
    .from(t)
    .where(eq(t.id, approvalId))
    .limit(1);
  if (!row) throw new ZtrError('not_found', `approval "${approvalId}" not found`);
  // `approvals.decide` stamps decided_by/decided_at on the still-pending row, executes, and
  // only then sets status 'approved' in the same transaction: an approved row never re-runs.
  const usable =
    row.kind === 'action' &&
    row.status === 'pending' &&
    row.decidedAt !== null &&
    row.decidedBy === principal.id &&
    // `approvals.decide` rebinds a ticket to its input as the action reads it today before it
    // executes, so the binding here is always the current one.
    row.actionId === def.id &&
    row.bindingHash === actionBindingHash(def, input);
  if (!usable) {
    throw new ZtrError('conflict', `approval "${approvalId}" does not authorise this execution`, {
      approvalId,
      status: row.status,
    });
  }
  await assertBasisUnchanged(tx, def, input, approvalId, row.preview);
  if (isToolUpdate(def)) await assertUpdateUnchanged(tx, input, approvalId, row.preview);
  // Whoever said yes to this ticket read that it buys nothing. What stood in the way may be gone by now.
  if (isPurchase(def) && (row.preview as { cost?: { buysNothing?: unknown } | null } | null)?.cost?.buysNothing === true) {
    throw new ZtrError('conflict', 'nothing was bought: this request says that it would buy nothing. If the reason it names is gone, ask again: a new request says what it costs', {
      approvalId,
      reason: 'ticket_buys_nothing',
      charged: false,
    });
  }
  // An owner assistant's paid call that had no estimate asked for that reason; its ticket
  // carries no maximum. Owner decision: a PERSON's approval (web session or the
  // local CLI) lets it run with no maximum of its own, bounded by the spending limit alone, when one is on
  // (every provider or AI call still reserves). An approval decided by an assistant in chat does not.
  if (
    (row.preview as { reason?: unknown } | null)?.reason === 'no_estimate' &&
    approvedMaxMicros(row.preview) === undefined &&
    !isHumanSession(principal)
  ) {
    throw new ZtrError('conflict', `approval "${approvalId}" carries no maximum cost: a paid run needs one`, {
      approvalId,
      reason: 'no_maximum',
      hint: 'a person approves it in the web app (Dashboard, Approvals); it then runs without a maximum of its own, and only a spending limit that is on can stop it',
    });
  }
}

/** The `maxMicros` of the cost estimate stored on an approval's preview, or `undefined`. */
export function approvedMaxMicros(preview: unknown): number | undefined {
  const cost = (preview as { cost?: unknown } | null)?.cost;
  return isCostEstimate(cost) ? cost.maxMicros : undefined;
}

/** The part of that maximum that is money, which is all the spending limit counts, or `undefined`. */
export function approvedMoneyMicros(preview: unknown): number | undefined {
  const cost = (preview as { cost?: unknown } | null)?.cost;
  return isCostEstimate(cost) ? moneyOf(cost) : undefined;
}

// ---- Capped spend (owner decision) --------------------------------------------
// A core action that spends only on some calls, in paid steps of a bounded size (the setup
// wizard's AI interview), is approved once for a maximum instead of once per step. The action
// declares `spend` and an `estimateCost` (the maximum). Its calls are not ticketed up front: each
// paid step it makes through `ctx.run` (only the action ids it names in `covers`) needs a capped
// approval of this action, requested by this same principal, approved by a person, not older
// than APPROVAL_TTL_MS, with at least one step's maximum left. Without one, the whole call is
// rolled back and a ticket for it is raised instead. What each covered step really cost (the AI
// usage ledger rows it added) is added to the approval's `preview.spentMicros`. Nested calls are
// not exempt in general: only the covered ids, only inside this action, only under such a grant.

export interface CappedSpend {
  /** The nested actions whose cost the approval covers (and only inside this action). */
  covers: ReadonlySet<string>;
  /** The most one covered call can cost; 0 when it cannot cost anything (then no approval is needed). */
  stepMaxMicros(tx: Tx): Promise<number>;
}

const cappedSpends = new WeakMap<ActionDef<any, any>, CappedSpend>();

/** Core only: marks one of core's own `spend` actions as approved per maximum, not per call. */
export function registerCappedSpend(def: ActionDef<any, any>, spec: CappedSpend): void {
  if (def.toolId !== undefined) throw new ZtrError('invalid_input', 'only core actions take a capped spend');
  if (!def.effects.includes('spend') || !def.estimateCost) {
    throw new ZtrError('invalid_input', `"${def.id}" must declare spend and estimateCost to take a capped spend`);
  }
  cappedSpends.set(def, spec);
}

/** The capped-spend spec of a core action as core registered it, else undefined. */
export function cappedSpendOf(def: ActionDef<any, any>): CappedSpend | undefined {
  return def.toolId === undefined ? cappedSpends.get(def) : undefined;
}

// ---- Conditional spend -----------------------------------------------------------------------
// A core action that spends only for some inputs (`tools.check` with `deep: true` on a provider
// whose test call costs money) declares `spend` and an `estimateCost`, and core registers a
// predicate that says whether this call spends. Only a predicate that answers false (and does not
// throw) lifts the spend gate for that call; everything else is gated as spend. The handler must
// itself refuse to spend without an approval when the predicate said it would not (state can
// change between the decision and the handler's locks).

const conditionalSpends = new WeakMap<ActionDef<any, any>, (tx: Tx, input: unknown) => Promise<boolean>>();

/** Core only: marks one of core's own `spend` actions as spending only when `spends` says so. */
export function registerConditionalSpend(def: ActionDef<any, any>, spends: (tx: Tx, input: unknown) => Promise<boolean>): void {
  if (def.toolId !== undefined) throw new ZtrError('invalid_input', 'only core actions take a conditional spend');
  if (!def.effects.includes('spend') || !def.estimateCost) {
    throw new ZtrError('invalid_input', `"${def.id}" must declare spend and estimateCost to take a conditional spend`);
  }
  conditionalSpends.set(def, spends);
}

/** The conditional-spend predicate of a core action as core registered it, else undefined. */
function conditionalSpendOf(def: ActionDef<any, any>): ((tx: Tx, input: unknown) => Promise<boolean>) | undefined {
  return def.toolId === undefined ? conditionalSpends.get(def) : undefined;
}

/** True only when the action's registered predicate says this call spends nothing. */
async function noSpendThisCall(tx: Tx, def: ActionDef<any, any>, input: unknown): Promise<boolean> {
  const spends = def.toolId === undefined ? conditionalSpends.get(def) : undefined;
  if (!spends) return false;
  try {
    // In a savepoint: a failing statement must not abort the transaction that may create a ticket.
    return (await tx.transaction(async (sp) => spends(sp, input))) === false;
  } catch {
    return false;
  }
}

function withoutSpend(def: ActionDef<any, any>): ActionDef<any, any> {
  return { ...def, effects: def.effects.filter((e) => e !== 'spend') };
}

export interface SpendGrant {
  approvalId: string;
  maxMicros: number;
  spentMicros: number;
}

function grantOf(row: { id: string; preview: unknown }): SpendGrant | null {
  const maxMicros = approvedMaxMicros(row.preview);
  if (maxMicros === undefined) return null;
  const spent = (row.preview as { spentMicros?: unknown }).spentMicros;
  return { approvalId: row.id, maxMicros, spentMicros: typeof spent === 'number' && spent > 0 ? spent : 0 };
}

/**
 * The grant a covered step may run under, locked for the rest of the transaction. With
 * `approvalId` (the person's approval running right now), that ticket; otherwise the newest
 * approved, unexpired ticket of `actionId` requested by `principalId` with `stepMaxMicros` left.
 */
export async function lockSpendGrant(
  tx: Tx,
  args: { actionId: string; principalId: string; now: Date; stepMaxMicros: number; approvalId?: string },
): Promise<SpendGrant | null> {
  const t = schema.approval;
  const cols = { id: t.id, preview: t.preview };
  if (args.approvalId !== undefined) {
    const [row] = await tx.select(cols).from(t).where(and(eq(t.id, args.approvalId), eq(t.actionId, args.actionId))).limit(1).for('update');
    return row ? grantOf(row) : null;
  }
  const rows = await tx
    .select(cols)
    .from(t)
    .where(
      and(
        eq(t.kind, 'action'),
        eq(t.status, 'approved'),
        eq(t.actionId, args.actionId),
        eq(t.requestedBy, args.principalId),
        gt(t.decidedAt, new Date(args.now.getTime() - APPROVAL_TTL_MS)),
      ),
    )
    .orderBy(desc(t.decidedAt))
    .limit(20)
    .for('update');
  for (const row of rows) {
    const g = grantOf(row);
    if (g && g.maxMicros - g.spentMicros >= args.stepMaxMicros) return g;
  }
  return null;
}

/**
 * Reserves one step's maximum on a grant before the step runs, in a transaction of its own that
 * commits at once: the reservation survives whatever happens to
 * the caller's transaction afterwards, so a paid step that is followed by a throw (and a rollback)
 * still counts against the cap. Concurrent steps serialize on the grant row. `null` when no grant
 * has `stepMaxMicros` left.
 */
export async function reserveSpendGrant(
  db: Db,
  workspaceId: string,
  args: { actionId: string; principalId: string; now: Date; stepMaxMicros: number },
): Promise<SpendGrant | null> {
  return withWorkspace(db, workspaceId, async (own) => {
    const grant = await lockSpendGrant(own, args);
    if (!grant) return null;
    await chargeSpendGrant(own, grant.approvalId, args.stepMaxMicros);
    return { ...grant, spentMicros: grant.spentMicros + Math.ceil(Math.max(0, args.stepMaxMicros)) };
  });
}

/**
 * Corrects a reservation once the step's real cost is known (`deltaMicros` = real cost minus the
 * reservation; negative gives back what was not used), also committed on its own. A step that
 * throws is not settled: its whole reservation stays charged.
 */
export async function settleSpendGrant(db: Db, workspaceId: string, approvalId: string, deltaMicros: number): Promise<void> {
  if (!Number.isFinite(deltaMicros) || deltaMicros === 0) return;
  const delta = deltaMicros > 0 ? Math.ceil(deltaMicros) : -Math.floor(-deltaMicros);
  const t = schema.approval;
  await withWorkspace(db, workspaceId, (own) =>
    own
      .update(t)
      .set({
        preview: sql`jsonb_set(coalesce(${t.preview}, '{}'::jsonb), '{spentMicros}', to_jsonb(greatest(0, coalesce((${t.preview}->>'spentMicros')::bigint, 0) + ${delta}::bigint)))`,
      })
      .where(eq(t.id, approvalId)),
  );
}

/** Adds a covered step's real cost to its approval. */
export async function chargeSpendGrant(tx: Tx, approvalId: string, micros: number): Promise<void> {
  if (!(micros > 0)) return;
  const t = schema.approval;
  await tx
    .update(t)
    .set({
      preview: sql`jsonb_set(coalesce(${t.preview}, '{}'::jsonb), '{spentMicros}', to_jsonb(coalesce((${t.preview}->>'spentMicros')::bigint, 0) + ${Math.ceil(micros)}::bigint))`,
    })
    .where(eq(t.id, approvalId));
}

/**
 * AI cost in the ledger (workspace-scoped by RLS) since this transaction began, taken before and
 * after a covered step. Rows the step adds default `occurred_at` to the transaction's start; rows
 * another transaction commits meanwhile can only raise the difference, never lower it.
 */
export async function aiLedgerTotal(tx: Tx): Promise<number> {
  const u = schema.usageLedger;
  const res = await tx.execute<{ n: string }>(
    sql`select coalesce(sum(${u.costMicros}), 0)::text as n from ${u} where ${u.kind} = 'ai' and ${u.occurredAt} >= transaction_timestamp()`,
  );
  return Number(res.rows[0]?.n ?? 0);
}

// ---- Ticket binding of a launch -------------------------------------------
// `campaigns.launches.submit` asks a person to approve content core froze at review. Before any
// ticket for it is raised, and before a person's direct call runs, core checks the launch (nothing
// flagged, the content hash the caller saw is still the current one) and decides whether this
// call must wait for a ticket. The ticket's binding is the action binding of the input, which
// carries that content hash. The check can only refuse a call or demand a ticket (from a person
// too); it never lets a call skip one: a call it lets through meets every rule below, and
// `approvals.decide` by a key stays `forbidden`.

export interface TicketBinding {
  /**
   * Throws to refuse; `ticket: true` makes this call wait for a person's approval, unless the caller
   * is an owner assistant whose approval mode lets it start: only with `launch`, the locked
   * launch's facts (without them it asks).
   */
  check(tx: Tx, input: unknown, principal: Principal): Promise<{ ticket: boolean; launch?: { recipients: number } }>;
  /** Records the raised ticket (in the same transaction). */
  ticketed(tx: Tx, input: unknown, approvalId: string): Promise<void>;
}

const ticketBindings = new WeakMap<ActionDef<any, any>, TicketBinding>();

/** Core only: binds an outbound core action's tickets to content core froze (a launch). */
export function registerTicketBinding(def: ActionDef<any, any>, spec: TicketBinding): void {
  if (def.toolId !== undefined) throw new ZtrError('invalid_input', 'only core actions take a ticket binding');
  if (!def.effects.includes('outbound')) throw new ZtrError('invalid_input', `"${def.id}" must declare outbound to take a ticket binding`);
  ticketBindings.set(def, spec);
}

/** The ticket binding of a core action as core registered it, else undefined. */
export function ticketBindingOf(def: ActionDef<any, any>): TicketBinding | undefined {
  return def.toolId === undefined ? ticketBindings.get(def) : undefined;
}

// ---- Spend covered by the dispatch ticket (owner decision) -------------------
// A core action that ends in an outbound (dispatch) ticket does not get a separate spend ticket
// first: that dispatch ticket shows the estimated cost and a person approves the send and its
// cost once (`dispatch/create.ts` `dispatchCostPreview`, `ai/draft.ts` for an AI draft's own
// cost). Keys still cannot decide such a ticket, even when agents may approve outbound
// (`actions/approvals.ts`). Paid actions that do not end in a dispatch ticket are not covered.

const dispatchTicketSpends = new WeakSet<ActionDef<any, any>>();

/** Core only: marks one of core's own `spend` actions whose cost its dispatch ticket carries. */
export function registerDispatchTicketSpend(def: ActionDef<any, any>): void {
  if (def.toolId !== undefined) throw new ZtrError('invalid_input', 'only core actions take a dispatch-ticket spend');
  if (!def.effects.includes('spend') || !def.effects.includes('write')) {
    throw new ZtrError('invalid_input', `"${def.id}" must declare write and spend to take a dispatch-ticket spend`);
  }
  dispatchTicketSpends.add(def);
}

/** True for a core action registered by core with `registerDispatchTicketSpend`. */
export function dispatchTicketSpend(def: ActionDef<any, any>): boolean {
  return def.toolId === undefined && dispatchTicketSpends.has(def);
}

/**
 * True when a dispatch ticket carries a cost: only a person may decide it. Core decides it
 * from the dispatch's `provider` (read from the dispatch row, not from the ticket or the
 * requester): every non-email channel is billed by its provider at send, so it always carries a
 * cost, whatever maximum was stated. For a mailbox, and for a ticket with no dispatch behind it
 * (`null`: approving it sends nothing), the core-written preview decides: money already spent
 * drafting it (an AI draft), a core maximum above zero, or an unknown cost.
 */
export function dispatchTicketCarriesCost(preview: unknown, provider: string | null): boolean {
  if (provider !== null && provider.includes(':')) return true;
  const p = (preview ?? {}) as { cost?: unknown; spentMicros?: unknown };
  if (typeof p.spentMicros === 'number' && p.spentMicros > 0) return true;
  if (!('cost' in p)) return false;
  if (p.cost === null) return true;
  return !isCostEstimate(p.cost) || p.cost.maxMicros > 0;
}
