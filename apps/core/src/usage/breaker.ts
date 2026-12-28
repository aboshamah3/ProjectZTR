// The spending limit: an amount for the UTC day and one for the month, in micro-dollars, with a switch
// (`workspace_settings.spending_limit_enabled`, off until somebody switches it on; the amounts in `ai_budget`,
// $10 and $50 when nothing is stored). It counts money only, never credits of a plan the workspace already pays
// for. Off, it refuses nothing, and everything is still held, settled and recorded. `checkBudget` is the
// read-only preview (`usage.check_budget`); spending itself reserves through `reserve.ts`.
import { sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import type { Billing } from './billing.js';

/**
 * `per_run`: the maximum of this one run (approved by a person, or its execution budget) would be passed.
 * `exec_budget`: the execution budget a run carries is used up.
 */
export type BudgetReason = 'per_run' | 'per_day' | 'per_month' | 'exec_budget';

/**
 * How the run id of a purchase starts: on the reservation and the ledger row of an item the router
 * bought for one of `PURCHASE_ACTIONS` (registry/approval.ts). Only the router writes such a run id
 * (`assertRunId`), and only the router settles such a reservation: it knows what the item cost.
 */
const PURCHASE_RUN = 'purchase:';

export function isPurchaseRun(runId: string | null | undefined): boolean {
  return typeof runId === 'string' && runId.startsWith(PURCHASE_RUN);
}

/** The run id of a purchase made under `runId` (an approval), or by a person directly. */
export function purchaseRunId(runId: string | undefined): string {
  return `${PURCHASE_RUN}${runId ?? 'direct'}`;
}

/** Refuses a run id that claims to be a purchase to everyone who does not say `purchase` in code. */
export function assertRunId(q: { runId?: string | undefined; purchase?: true | undefined }): void {
  if (q.purchase !== true && isPurchaseRun(q.runId)) {
    throw new ZtrError('forbidden', `a run id may not start with "${PURCHASE_RUN}"`, { fields: ['runId'], reason: 'purchase_run' });
  }
}

/** The spending limit of a workspace. The amounts count only while `enabled`. */
export interface Budget {
  enabled: boolean;
  perDayMicros: number;
  perMonthMicros: number;
}

export const DEFAULT_BUDGET: Budget = {
  enabled: false,
  perDayMicros: 10_000_000,
  perMonthMicros: 50_000_000,
};

type BudgetRow = Pick<typeof schema.workspaceSettings.$inferSelect, 'aiBudget' | 'spendingLimitEnabled'>;

/** The spending limit stored in a settings row (the defaults for a missing row or amount; other keys are ignored). */
export function budgetOf(row: BudgetRow | undefined): Budget {
  const o = (row?.aiBudget ?? {}) as Record<string, unknown>;
  const n = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);
  return {
    enabled: row?.spendingLimitEnabled ?? DEFAULT_BUDGET.enabled,
    perDayMicros: n(o.perDayMicros, DEFAULT_BUDGET.perDayMicros),
    perMonthMicros: n(o.perMonthMicros, DEFAULT_BUDGET.perMonthMicros),
  };
}

export async function loadBudget(tx: Tx): Promise<Budget> {
  const t = schema.workspaceSettings;
  const [row] = await tx.select({ aiBudget: t.aiBudget, spendingLimitEnabled: t.spendingLimitEnabled }).from(t).limit(1);
  return budgetOf(row);
}

export function monthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** UTC midnight of `now`'s UTC day: the spend day. A time-zone setting never moves it. */
export function dayStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

const total = async (tx: Tx, query: ReturnType<typeof sql>): Promise<number> => Number((await tx.execute<{ n: string }>(query)).rows[0]?.n ?? 0);

/** What counts towards the limit since `since`: money recorded, plus money still held. Credits do not count. */
export function usedSince(tx: Tx, since: Date): Promise<number> {
  const l = schema.usageLedger;
  const r = schema.spendReservation;
  // One statement, one snapshot: a settle committing in between cannot be counted twice or missed.
  return total(
    tx,
    sql`
    select (
      (select coalesce(sum(${l.costMicros}), 0) from ${l} where ${l.occurredAt} >= ${since} and ${l.billing} = 'money')
      + (select coalesce(sum(${r.micros}), 0) from ${r} where ${r.state} = 'held' and ${r.createdAt} >= ${since} and ${r.billing} = 'money')
    )::text as n`,
  );
}

/** What one run recorded and still holds, money and credits alike: a person approved the whole. */
function usedByRun(tx: Tx, runId: string): Promise<number> {
  const l = schema.usageLedger;
  const r = schema.spendReservation;
  return total(
    tx,
    sql`
    select (
      (select coalesce(sum(${l.costMicros}), 0) from ${l} where ${l.runId} = ${runId})
      + (select coalesce(sum(${r.micros}), 0) from ${r} where ${r.state} = 'held' and ${r.runId} = ${runId})
    )::text as n`,
  );
}

/** What the ledger holds since `since`: money (`costMicros`) and credits, each on its own. */
export async function recordedSince(tx: Tx, since: Date): Promise<{ costMicros: number; creditsMicros: number }> {
  const l = schema.usageLedger;
  const res = await tx.execute<{ money: string; credits: string }>(sql`
    select coalesce(sum(${l.costMicros}) filter (where ${l.billing} = 'money'), 0)::text as money,
           coalesce(sum(${l.costMicros}) filter (where ${l.billing} = 'credits'), 0)::text as credits
    from ${l} where ${l.occurredAt} >= ${since}`);
  return { costMicros: Number(res.rows[0]?.money ?? 0), creditsMicros: Number(res.rows[0]?.credits ?? 0) };
}

/**
 * What one granted job run recorded: rows whose `run_id` is the grant id or starts with
 * `<grant id>:` (a tool's per-person run ids inside that job).
 */
export async function spentByGrant(tx: Tx, grantId: string): Promise<number> {
  const u = schema.usageLedger;
  const [row] = await tx
    .select({ total: sql<string>`coalesce(sum(${u.costMicros}), 0)::text` })
    .from(u)
    .where(sql`(${u.runId} = ${grantId} or starts_with(${u.runId}, ${grantId + ':'}))`);
  return Number(row?.total ?? 0);
}

/**
 * Whether spending `costMicros` more is allowed; the first limit it would pass is returned (run, day, month).
 * Counted is what is already recorded, plus what reservations still hold. A read-only preview: it reserves
 * nothing. A call that costs nothing passes no limit, so a paid search can still be read or stopped after the
 * limit was switched on or used up.
 *
 * `approvedMaxMicros`: the most this one run (`runId`) may spend, approved by a person on its ticket or
 * set by its execution budget. It holds with the spending limit off too; without it no run is refused for its size.
 *
 * `billing`: what the call is paid with (default `money`). Credits pass the day and the month, which count money
 * only; the maximum of the run counts them like money.
 */
export async function checkBudget(
  tx: Tx,
  q: { kind: 'ai' | 'provider'; runId?: string; costMicros: number; billing?: Billing; now?: Date; approvedMaxMicros?: number },
): Promise<{ ok: boolean; reason?: BudgetReason }> {
  if (q.costMicros <= 0) return { ok: true };
  if (q.approvedMaxMicros !== undefined) {
    const run = q.runId !== undefined ? await usedByRun(tx, q.runId) : 0;
    if (run + q.costMicros > q.approvedMaxMicros) return { ok: false, reason: 'per_run' };
  }
  if (q.billing === 'credits') return { ok: true };
  const budget = await loadBudget(tx);
  if (!budget.enabled) return { ok: true };
  const now = q.now ?? new Date();
  if ((await usedSince(tx, dayStart(now))) + q.costMicros > budget.perDayMicros) return { ok: false, reason: 'per_day' };
  if ((await usedSince(tx, monthStart(now))) + q.costMicros > budget.perMonthMicros) return { ok: false, reason: 'per_month' };
  return { ok: true };
}
