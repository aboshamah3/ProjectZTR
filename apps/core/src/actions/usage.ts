import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { defineAction, ZtrError, type ActionDef } from '@ztr/sdk';
import { schema, type Db, type Tx } from '@ztr/db';
import { aiStepMax } from '../ai/service.js';
import { readInstalledManifest, toolDir, type ToolRuntime } from '../tools/install.js';
import { billingOf, type Billing } from '../usage/billing.js';
import { checkBudget, dayStart, isPurchaseRun, loadBudget, monthStart, recordedSince, spentByGrant } from '../usage/breaker.js';
import { reserve, settle } from '../usage/reserve.js';
import { SpendingLimitView } from './limits.js';
import { assertHandlerMaySpend } from '../registry/handler-allowlist.js';
import { jobScopeOf } from '../registry/job-allowlist.js';
import { chargeExecBudget, execBudgetOf, spendLeft } from '../registry/exec-budget.js';

export const UsageSummaryInput = z.object({});
export const UsageSummaryOutput = z.object({
  /** `costMicros` is money; `creditsMicros` what was paid with credits of a provider's plan, which no limit counts. */
  month: z.object({ since: z.date(), costMicros: z.number(), creditsMicros: z.number() }),
  day: z.object({ costMicros: z.number(), creditsMicros: z.number() }),
  spendingLimit: SpendingLimitView,
});

export const UsageCheckBudgetInput = z.object({
  kind: z.enum(['ai', 'provider']).default('ai'),
  /** The caller's run id. It changes nothing: the limit counts the day and the month, not single runs. */
  runId: z.string().min(1).max(200).optional(),
  costMicros: z.number().int().min(0).max(1_000_000_000_000),
  /** Whose call it is, as in `usage.reserve`: a provider paid with credits passes the limit. Without both it is money. */
  toolId: z.string().min(1).max(100).optional(),
  provider: z.string().min(1).max(100).optional(),
});
export const UsageCheckBudgetOutput = z.object({
  ok: z.boolean(),
  /** `approved_max`: a granted job run would pass the maximum a person approved for it. */
  reason: z.enum(['per_run', 'per_day', 'per_month', 'approved_max']).optional(),
});

export const UsageReserveInput = z.object({
  kind: z.enum(['ai', 'provider']),
  /** The most this attempt can cost. An AI hold is bounded by what one step of the saved AI can cost. */
  micros: z.number().int().min(0).max(1_000_000_000_000),
  toolId: z.string().min(1).max(100).optional(),
  provider: z.string().min(1).max(100).optional(),
  runId: z.string().min(1).max(200).optional(),
});
export const UsageReserveOutput = z.object({
  ok: z.boolean(),
  /** With ok: the reservation to settle, and the amount held. */
  reservationId: z.string().optional(),
  micros: z.number().optional(),
  /** Without ok: the first limit it would pass and what is left under it. */
  reason: z.enum(['per_run', 'per_day', 'per_month', 'exec_budget', 'approved_max']).optional(),
  remainingMicros: z.number().optional(),
});

export const UsageSettleInput = z.object({
  reservationId: z.string().uuid(),
  /** What the attempt really cost: the reported usage, else the held amount (never zero by default). */
  costMicros: z.number().int().min(0).max(1_000_000_000_000),
  /** Counts such as `{ inputTokens, outputTokens }` or `{ lookup: 1 }`. */
  units: z.record(z.string().max(64), z.number().finite()).optional(),
});
export const UsageSettleOutput = z.object({ settled: z.boolean() });

/**
 * What tool code pays provider `provider` of tool `toolId` with, from the manifest installed in this workspace.
 * Money when that cannot be told: no such tool here, files that cannot be read, no provider named.
 */
async function installedBilling(tx: Tx, modules: ToolRuntime | undefined, toolId: string | undefined, provider: string | undefined): Promise<Billing> {
  if (!modules || toolId === undefined || provider === undefined) return 'money';
  const t = schema.toolInstall;
  const [row] = await tx.select({ toolId: t.toolId, version: t.version }).from(t).where(eq(t.toolId, toolId)).limit(1);
  if (!row) return 'money';
  return billingOf(await readInstalledManifest(toolDir(modules, row.toolId, row.version)).catch(() => null), provider);
}

/** `usage.summary`, `usage.check_budget`, `usage.reserve`, `usage.settle`. `modules`: where installed manifests are. */
export function usageActions(deps: { db?: Db; modules?: ToolRuntime | undefined } = {}): ActionDef<any, any>[] {
  /** AI is money, whatever tool and provider it names. */
  const billingFor = async (tx: Tx, q: { kind: 'ai' | 'provider'; toolId?: string | undefined; provider?: string | undefined }): Promise<Billing> =>
    q.kind === 'ai' ? 'money' : installedBilling(tx, deps.modules, q.toolId, q.provider);
  const summary = defineAction({
    id: 'usage.summary',
    version: 1,
    title: 'Usage summary',
    description:
      'What was spent this month and today (micro-dollars, UTC): money, and credits of providers that are paid with a plan, each on its own. With the spending limit, which counts money only and stops nothing while it is off.',
    input: UsageSummaryInput,
    output: UsageSummaryOutput,
    effects: ['read'],
    permissions: ['policy:manage'],
    idempotent: true,
    async handler(ctx) {
      const now = ctx.now();
      const since = monthStart(now);
      return {
        month: { since, ...(await recordedSince(ctx.tx, since)) },
        day: await recordedSince(ctx.tx, dayStart(now)),
        spendingLimit: await loadBudget(ctx.tx),
      };
    },
  });
  // Tool code (e.g. personalization's AI calls) asks for the spending limit before spending;
  // a tool throws `quota_exhausted` when this returns ok: false. Read-only, so it needs no
  // permission (like `ai.status`) and is hidden from MCP.
  const check = defineAction({
    id: 'usage.check_budget',
    version: 1,
    title: 'Check spend budget',
    description:
      'Whether spending costMicros more stays inside the spending limit (day and month; always while it is off, and for a provider paid with credits) and the approved maximum of a background run; returns the first one it would pass.',
    input: UsageCheckBudgetInput,
    output: UsageCheckBudgetOutput,
    effects: ['read'],
    permissions: [],
    idempotent: true,
    mcp: 'hidden',
    async handler(ctx, input) {
      // A tool event subscriber never spends: refused, not "over budget".
      assertHandlerMaySpend(ctx.principal);
      // A granted job: never past the maximum the person approved for its run.
      const job = jobScopeOf(ctx.principal);
      if (job && (await spentByGrant(ctx.tx, job.grant.id)) + input.costMicros > job.grant.maxMicros) {
        return { ok: false, reason: 'approved_max' as const };
      }
      const r = await checkBudget(ctx.tx, {
        kind: input.kind,
        costMicros: input.costMicros,
        billing: await billingFor(ctx.tx, input),
        now: ctx.now(),
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
      });
      return r.ok ? { ok: true } : { ok: false, ...(r.reason ? { reason: r.reason } : {}) };
    },
  });
  // Tool code that spends outside the router (enrichment's
  // key-only alternatives, the AI calls of personalization, sales-assets, scoring and research-agent)
  // reserves through these two actions, reached with ctx.run, exactly as core does (`usage/reserve.ts`:
  // its own committed connection, under the workspace budget lock). They are hidden from MCP and an
  // agent may not call them directly (NO_DIRECT_AGENT_CALL). Their effect is `read` like
  // `usage.check_budget`: they write only reservation bookkeeping on their own connection, never the
  // caller's transaction, so a nested call from an approved run does not raise a second ticket.
  const needDb = (): Db => {
    if (!deps.db) throw new ZtrError('unavailable', 'spend reservations are not configured');
    return deps.db;
  };
  const reserveAction = defineAction({
    id: 'usage.reserve',
    version: 1,
    title: 'Reserve spend',
    description:
      'Holds micros before one billable attempt, against the spending limit (day and month) when it is on and the provider is paid with money. Returns the reservation to settle, or the first limit it would pass and what is left.',
    input: UsageReserveInput,
    output: UsageReserveOutput,
    effects: ['read'],
    permissions: [],
    idempotent: false,
    mcp: 'hidden',
    async handler(ctx, input) {
      assertHandlerMaySpend(ctx.principal);
      const db = needDb();
      let micros = input.micros;
      const stepMax = input.kind === 'ai' ? await aiStepMax(ctx.tx) : null;
      if (stepMax !== null) micros = Math.min(micros, stepMax);
      const job = jobScopeOf(ctx.principal);
      if (job) {
        const spent = await spentByGrant(ctx.tx, job.grant.id);
        if (spent + micros > job.grant.maxMicros) {
          return { ok: false, reason: 'approved_max' as const, remainingMicros: Math.max(0, job.grant.maxMicros - spent) };
        }
      }
      // The execution budget of this run (a person's approved maximum, the estimate or the run's grant):
      // a hold past what is left is refused, never shrunk, and every hold counts until it is settled.
      const budget = execBudgetOf(ctx);
      if (budget && micros > spendLeft(budget)) {
        return { ok: false, reason: 'exec_budget' as const, remainingMicros: spendLeft(budget) };
      }
      const r = await reserve(db, ctx.workspaceId, {
        kind: input.kind,
        micros,
        ...(input.toolId !== undefined ? { toolId: input.toolId } : {}),
        ...(input.provider !== undefined ? { provider: input.provider } : {}),
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        // `usage.settle` keeps what is written here.
        billing: await billingFor(ctx.tx, input),
        now: ctx.now(),
      });
      if (!r.ok) return { ok: false, reason: r.reason, remainingMicros: r.remainingMicros };
      if (budget) chargeExecBudget(budget, micros);
      return { ok: true, reservationId: r.reservationId, micros };
    },
  });
  const settleAction = defineAction({
    id: 'usage.settle',
    version: 1,
    title: 'Settle spend',
    description:
      'Records what one reserved attempt cost in the usage ledger (tool, provider and run come from the reservation) and frees the rest of the hold.',
    input: UsageSettleInput,
    output: UsageSettleOutput,
    effects: ['read'],
    permissions: [],
    idempotent: false,
    mcp: 'hidden',
    async handler(ctx, input) {
      const db = needDb();
      const r = schema.spendReservation;
      const [row] = await ctx.tx.select().from(r).where(eq(r.id, input.reservationId));
      if (!row) throw new ZtrError('not_found', 'spend reservation not found');
      // A paid message's hold belongs to the dispatcher, never to tool code.
      if (row.kind === 'send') throw new ZtrError('forbidden', 'this reservation is settled by core', { reason: 'send_reservation' });
      // So does the hold of a purchase to the router: it knows what the item cost.
      if (isPurchaseRun(row.runId)) throw new ZtrError('forbidden', 'this reservation is settled by core', { reason: 'purchase_reservation' });
      await settle(db, ctx.workspaceId, input.reservationId, {
        kind: row.kind === 'ai' ? 'ai' : 'provider',
        ...(row.toolId !== null ? { toolId: row.toolId } : {}),
        ...(row.provider !== null ? { provider: row.provider } : {}),
        ...(row.runId !== null ? { runId: row.runId } : {}),
        ...(input.units !== undefined ? { units: input.units } : {}),
        costMicros: input.costMicros,
      });
      // The hold was charged to the execution budget at reserve time: charge the real cost instead.
      const budget = execBudgetOf(ctx);
      if (budget && row.state === 'held') budget.spentMicros = Math.max(0, budget.spentMicros - Number(row.micros) + Math.ceil(input.costMicros));
      return { settled: true };
    },
  });
  return [summary, check, reserveAction, settleAction];
}
