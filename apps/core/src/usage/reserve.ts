// Spend reservations: money is reserved before every billable attempt, against the
// spending limit when it is on, and settled into the usage ledger afterwards.
//
// `reserve` runs in its own committed transaction (a separate pooled connection, never the caller's
// transaction) under one advisory lock per workspace, so two concurrent attempts cannot both pass the
// caps, and a caller that rolls back or crashes keeps the money counted. A crash between the vendor call
// and `settle` leaves the row `held`; after 24 hours the daily job settles it at its full amount. The
// ledger may then over-count a call, never under-count it. A vendor call may also repeat after a crash:
// nothing here makes a vendor call happen exactly once.
import { and, eq, lt, sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import type { Billing } from './billing.js';
import { assertRunId, dayStart, isPurchaseRun, loadBudget, monthStart, usedSince, type BudgetReason } from './breaker.js';
import { recordCost, recordUsage, type UsageInput } from './ledger.js';
import { log } from '../log.js';
import { emitEvent } from '../registry/events.js';
import { BUDGET_EXHAUSTED, type BudgetExhaustedPayload } from '../runs/events.js';

export { dayStart, type BudgetReason } from './breaker.js';

export type ReservationKind = 'ai' | 'provider' | 'send';

/** A `held` reservation older than this is settled at its full amount, never released. */
export const STALE_HOLD_MS = 24 * 3_600_000;

/** Serializes every reserve, settle and release of one workspace. */
async function lockBudget(tx: Tx, workspaceId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('ztr.budget:' || ${workspaceId}, 0))`);
}

/**
 * What is left today (UTC) and this month under the spending limit: its amounts minus the money recorded and
 * held, never below 0. Null while the limit is off: then there is nothing to run out of.
 */
export async function remaining(tx: Tx, now: Date = new Date()): Promise<{ dayMicros: number; monthMicros: number } | null> {
  const budget = await loadBudget(tx);
  if (!budget.enabled) return null;
  const day = await usedSince(tx, dayStart(now));
  const month = await usedSince(tx, monthStart(now));
  return {
    dayMicros: Math.max(0, budget.perDayMicros - day),
    monthMicros: Math.max(0, budget.perMonthMicros - month),
  };
}

/**
 * Reserves `micros` before a billable attempt. With the spending limit on, inserts a `held` row only when the day
 * and the month still hold with it; otherwise returns the first one it would pass and what is left under it. With
 * the limit off it always holds. Commits on its own, whatever the caller's transaction does later.
 * `purchase` is set only by the router: `runId` is a purchase's (`purchaseRunId`). `billing` is what the
 * attempt is paid with (default `money`); the ledger row keeps it. The limit counts money only, so credits
 * always hold.
 */
export async function reserve(
  db: Db,
  workspaceId: string,
  q: { kind: ReservationKind; micros: number; toolId?: string; provider?: string; runId?: string; purchase?: true; billing?: Billing; now?: Date },
): Promise<{ ok: true; reservationId: string } | { ok: false; reason: BudgetReason; remainingMicros: number }> {
  if (!Number.isFinite(q.micros) || q.micros < 0) {
    throw new ZtrError('invalid_input', 'micros must be a non-negative number', { fields: ['micros'] });
  }
  assertRunId(q);
  const micros = Math.round(q.micros);
  const billing = q.billing ?? 'money';
  const now = q.now ?? new Date();
  return withWorkspace(db, workspaceId, async (tx) => {
    await lockBudget(tx, workspaceId);
    const budget = await loadBudget(tx);
    if (budget.enabled && billing === 'money' && micros > 0) {
      for (const c of [
        { reason: 'per_day', cap: budget.perDayMicros, since: dayStart(now) },
        { reason: 'per_month', cap: budget.perMonthMicros, since: monthStart(now) },
      ] as const) {
        const used = await usedSince(tx, c.since);
        if (used + micros > c.cap) {
          await noticeExhausted(tx, workspaceId, c.reason, c.cap, now);
          return { ok: false as const, reason: c.reason, remainingMicros: Math.max(0, c.cap - used) };
        }
      }
    }
    const [row] = await tx
      .insert(schema.spendReservation)
      .values({
        workspaceId,
        kind: q.kind,
        toolId: q.toolId ?? null,
        provider: q.provider ?? null,
        runId: q.runId ?? null,
        micros,
        billing,
        state: 'held',
        createdAt: now,
      })
      .returning({ id: schema.spendReservation.id });
    return { ok: true as const, reservationId: row!.id };
  });
}

/**
 * `budget.exhausted` for a refused reservation, at most once per cap per UTC day (a unique
 * `budget_notice` row). Written in `reserve`'s own transaction, which commits whatever the refused
 * caller does next, so the event survives the caller's rollback.
 */
async function noticeExhausted(tx: Tx, workspaceId: string, cap: 'per_day' | 'per_month', capMicros: number, now: Date): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  const fresh = await tx
    .insert(schema.budgetNotice)
    .values({ workspaceId, cap, day })
    .onConflictDoNothing()
    .returning({ cap: schema.budgetNotice.cap });
  if (fresh.length === 0) return;
  const payload: BudgetExhaustedPayload = { cap, capMicros };
  await emitEvent(tx, workspaceId, { type: BUDGET_EXHAUSTED, actor: 'system:budget', payload });
}

/**
 * `budget.exhausted` for a call the approval gate refused by its estimate before any reservation was
 * made (`budget_exceeded` from registry/approval.ts). Its own transaction, like `reserve`'s, so it commits while
 * the refused call rolls back; the same `budget_notice` row keeps it to once per cap per UTC day.
 */
export async function noticeCapRefused(db: Db, workspaceId: string, cap: 'per_day' | 'per_month', now: Date = new Date()): Promise<void> {
  await withWorkspace(db, workspaceId, async (tx) => {
    const budget = await loadBudget(tx);
    await noticeExhausted(tx, workspaceId, cap, cap === 'per_day' ? budget.perDayMicros : budget.perMonthMicros, now);
  });
}

/** Locks a reservation row and refuses anything but a `held` one. */
async function heldRow(tx: Tx, workspaceId: string, reservationId: string, verb: string) {
  await lockBudget(tx, workspaceId);
  const r = schema.spendReservation;
  const [row] = await tx.select().from(r).where(eq(r.id, reservationId)).for('update');
  if (!row) throw new ZtrError('not_found', 'spend reservation not found');
  if (row.state !== 'held') throw new ZtrError('conflict', `cannot ${verb} a ${row.state} spend reservation`, { state: row.state });
  return row;
}

/**
 * Records the real cost in the ledger, with the reservation's billing, and marks the reservation
 * settled, in one transaction. The difference between the reserved and the real amount is free again
 * from then on. A real cost above the reserved amount is recorded in full, counts at once and is logged.
 */
export async function settle(db: Db, workspaceId: string, reservationId: string, usage: UsageInput): Promise<void> {
  const { row, costMicros } = await withWorkspace(db, workspaceId, async (tx) => {
    const row = await heldRow(tx, workspaceId, reservationId, 'settle');
    const costMicros = await recordCost(tx, { ...usage, billing: row.billing });
    await tx
      .update(schema.spendReservation)
      .set({ state: 'settled', settledAt: new Date() })
      .where(eq(schema.spendReservation.id, reservationId));
    return { row, costMicros };
  });
  if (costMicros > row.micros) {
    log.warn('a call cost more than was held for it; its whole cost is recorded', {
      toolId: row.toolId ?? usage.toolId ?? null,
      provider: row.provider ?? usage.provider ?? null,
      heldMicros: row.micros,
      costMicros,
    });
  }
}

/**
 * Frees a reservation without recording any cost. Only when the vendor was provably not reached
 * (the request never left this process); an uncertain outcome is settled, never released.
 */
export async function release(db: Db, workspaceId: string, reservationId: string): Promise<void> {
  await withWorkspace(db, workspaceId, async (tx) => {
    await heldRow(tx, workspaceId, reservationId, 'release');
    await tx
      .update(schema.spendReservation)
      .set({ state: 'released', settledAt: new Date() })
      .where(eq(schema.spendReservation.id, reservationId));
  });
}

/**
 * Daily sweep (the partitions job): every `held` reservation older than 24 hours is settled at its
 * full amount, dated when it was reserved, in every workspace. Returns how many it settled.
 */
export async function settleStaleReservations(db: Db, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - STALE_HOLD_MS);
  const workspaces = await db.select({ id: schema.organization.id }).from(schema.organization);
  let settled = 0;
  for (const { id: workspaceId } of workspaces) {
    settled += await withWorkspace(db, workspaceId, async (tx) => {
      await lockBudget(tx, workspaceId);
      const r = schema.spendReservation;
      const stale = await tx
        .select()
        .from(r)
        .where(and(eq(r.state, 'held'), lt(r.createdAt, cutoff)))
        .for('update');
      for (const row of stale) {
        await recordUsage(tx, {
          // The ledger knows `ai` and `provider`; a paid message is a provider cost.
          kind: row.kind === 'ai' ? 'ai' : 'provider',
          ...(row.toolId !== null ? { toolId: row.toolId } : {}),
          ...(row.provider !== null ? { provider: row.provider } : {}),
          ...(row.runId !== null ? { runId: row.runId } : {}),
          ...(isPurchaseRun(row.runId) ? { purchase: true as const } : {}),
          costMicros: row.micros,
          billing: row.billing,
          occurredAt: row.createdAt,
        });
        await tx.update(r).set({ state: 'settled', settledAt: now }).where(eq(r.id, row.id));
      }
      return stale.length;
    });
  }
  return settled;
}
