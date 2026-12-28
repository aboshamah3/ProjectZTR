// The notification delivery worker, one job per delivery on `QUEUES.notifyDeliver`.
//
// Three steps, each its own short transaction or none, so a slow or failing destination holds no lock and no other
// destination's job:
//   1. claim: lock the row; skip it unless it is `queued` and due; hold it for quiet hours (all categories but
//      `budget` and `connection`); else stamp `sending_at` and count the attempt, and commit.
//   2. send through the destination's channel, outside any transaction.
//   3. record: `sent`; `uncertain` (a timeout after the request went out: never retried); or a failure, retried after
//      1, 5 and 30 minutes and then `failed`. Every failure counts against the destination; 10 in a row pause it.
// A retried job that finds `sending_at` set without an outcome does not send again: after the lease it records
// `uncertain`. A notification may still go out twice after a crash between send and record; never zero times
// silently.
// Quiet hours: each destination's own (`notification_destination.quiet_hours`, else 20 to 8), in the workspace's time
// zone. Held deliveries wait until the window ends and go out as one grouped message per destination ("3 replies, 1 run
// finished").
import { and, asc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { loadPolicySettings } from '../gate/gate.js';
import { DEFAULT_QUIET_HOURS, quietHoursAt } from '../gate/quiet-hours.js';
import { enqueueWith } from '../jobs/boss.js';
import { QUEUES } from '../jobs/queues.js';
import { registerWorker, type WorkerDeps } from '../jobs/register-worker.js';
import type { TransportResolver } from '../dispatch/transport.js';
import type { EnqueueInTx } from '../registry/execute.js';
import { DeliveryError, type Channel, type ChannelDeps, type NotifyMessage } from './channel.js';
import { emailChannel } from './email.js';
import { URGENT_CATEGORIES } from './events.js';
import { telegramChannel } from './telegram.js';
import { webhookChannel } from './webhook.js';

export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000] as const;
export const PAUSE_AFTER_FAILURES = 10;
/** An attempt older than this without an outcome is recorded `uncertain`. */
export const SENDING_LEASE_MS = 2 * 60_000;

export interface NotifyDeliverPayload {
  workspaceId: string;
  deliveryId: string;
}

type ChannelName = 'telegram' | 'email' | 'webhook';
export const CHANNELS: Record<ChannelName, Channel> = { telegram: telegramChannel, email: emailChannel, webhook: webhookChannel };

export interface DeliverDeps {
  db: Db;
  enqueue: EnqueueInTx;
  clock?: { now(): Date };
  channels?: Partial<Record<ChannelName, Channel>>;
  channelDeps?: Omit<ChannelDeps, 'db'>;
}

export type DeliverResult = 'sent' | 'uncertain' | 'retry' | 'failed' | 'held' | 'skipped';

type Delivery = typeof schema.notificationDelivery.$inferSelect;
type DestRow = typeof schema.notificationDestination.$inferSelect;

const CATEGORY_WORDS: Record<string, [string, string]> = {
  reply: ['reply', 'replies'],
  launch: ['launch update', 'launch updates'],
  run: ['run finished', 'runs finished'],
  approval: ['approval waiting', 'approvals waiting'],
  budget: ['spending limit reached', 'spending limits reached'],
  connection: ['connection problem', 'connection problems'],
};
const ORDER = ['reply', 'launch', 'run', 'approval', 'budget', 'connection'];

/** "3 replies, 1 run finished" and the titles, one per line. */
export function groupedMessage(rows: Pick<Delivery, 'category' | 'title'>[]): { title: string; body: string } {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
  const parts = [...counts.entries()]
    .sort((a, b) => ORDER.indexOf(a[0]) - ORDER.indexOf(b[0]))
    .map(([c, n]) => {
      const w = CATEGORY_WORDS[c] ?? [c, c];
      return `${n} ${n === 1 ? w[0] : w[1]}`;
    });
  return { title: 'While quiet hours were on', body: `${parts.join(', ')}.\n\n${rows.map((r) => `- ${r.title}`).join('\n')}` };
}

interface Claim {
  dest: DestRow;
  batch: Delivery[];
  msg: NotifyMessage;
}

async function claim(deps: DeliverDeps, tx: Tx, p: NotifyDeliverPayload, now: Date): Promise<Claim | Exclude<DeliverResult, 'sent' | 'retry'>> {
  const t = schema.notificationDelivery;
  const [d] = await tx.select().from(t).where(eq(t.id, p.deliveryId)).for('update');
  if (!d || d.state !== 'queued') return 'skipped';
  if (d.sendingAt) {
    if (now.getTime() - d.sendingAt.getTime() < SENDING_LEASE_MS) return 'skipped';
    await tx.update(t).set({ state: 'uncertain', sendingAt: null, lastError: 'the attempt ended without an outcome', updatedAt: now }).where(eq(t.id, d.id));
    return 'uncertain';
  }
  if (d.nextAttemptAt && d.nextAttemptAt.getTime() > now.getTime()) return 'skipped';
  const [dest] = await tx.select().from(schema.notificationDestination).where(eq(schema.notificationDestination.id, d.destinationId));
  if (!dest) return 'skipped';
  if (d.kind === 'event' && (!dest.verifiedAt || dest.pausedAt)) {
    await tx
      .update(t)
      .set({ state: 'failed', lastError: dest.pausedAt ? 'the destination is paused' : 'the destination is not verified', updatedAt: now })
      .where(eq(t.id, d.id));
    return 'failed';
  }
  if (d.kind === 'event' && !URGENT_CATEGORIES.has(d.category)) {
    const { timezone } = await loadPolicySettings(tx);
    const hours = dest.quietHours;
    const q = quietHoursAt(now, timezone, hours ? [hours.start, hours.end] : DEFAULT_QUIET_HOURS);
    if (q.quiet && q.deferUntil) {
      await tx.update(t).set({ held: true, nextAttemptAt: q.deferUntil, updatedAt: now }).where(eq(t.id, d.id));
      await deps.enqueue(tx, QUEUES.notifyDeliver, { workspaceId: p.workspaceId, deliveryId: d.id }, { startAfter: q.deferUntil });
      return 'held';
    }
  }
  let batch: Delivery[] = [d];
  if (d.held) {
    // Every other delivery of this destination held for the same quiet hours goes out in this one message.
    const others = await tx
      .select()
      .from(t)
      .where(
        and(
          eq(t.destinationId, d.destinationId),
          eq(t.state, 'queued'),
          eq(t.held, true),
          isNull(t.sendingAt),
          lte(t.nextAttemptAt, now),
          sql`${t.id} <> ${d.id}`,
        ),
      )
      .orderBy(asc(t.createdAt))
      .for('update', { skipLocked: true });
    batch = [d, ...others];
  }
  await tx
    .update(t)
    .set({ sendingAt: now, attempts: sql`${t.attempts} + 1`, updatedAt: now })
    .where(inArray(t.id, batch.map((b) => b.id)));
  const text = batch.length > 1 ? groupedMessage(batch) : { title: d.title, body: d.body };
  return { dest, batch: batch.map((b) => ({ ...b, attempts: b.attempts + 1 })), msg: { id: d.id, ...text, category: d.category, at: d.createdAt } };
}

/** Delivers (or holds, retries, skips) one delivery; see the file comment. */
export async function deliverNotification(deps: DeliverDeps, p: NotifyDeliverPayload): Promise<DeliverResult> {
  const now = deps.clock?.now() ?? new Date();
  const c = await withWorkspace(deps.db, p.workspaceId, (tx) => claim(deps, tx, p, now));
  if (typeof c === 'string') return c;

  const channel = (deps.channels ?? {})[c.dest.channel] ?? CHANNELS[c.dest.channel];
  let outcome: 'sent' | 'uncertain' | 'error';
  let error = '';
  try {
    outcome = await channel.deliver(c.dest, c.msg, { db: deps.db, ...(deps.channelDeps ?? {}) });
  } catch (err) {
    outcome = 'error';
    // Our own messages only (DeliveryError / ZtrError text we wrote); anything else is summarised.
    error = err instanceof DeliveryError || (err as { code?: unknown } | null)?.code === 'forbidden' ? (err as Error).message.slice(0, 300) : 'the send failed';
  }

  return withWorkspace(deps.db, p.workspaceId, async (tx) => {
    const t = schema.notificationDelivery;
    const dt = schema.notificationDestination;
    const ids = c.batch.map((b) => b.id);
    const done = new Date();
    if (outcome !== 'error') {
      const verify = c.batch.some((b) => b.kind === 'verify');
      await tx
        .update(t)
        .set({
          state: outcome,
          sendingAt: null,
          lastError: outcome === 'uncertain' ? 'no answer before the timeout; not sent again' : null,
          ...(outcome === 'sent' ? { sentAt: done } : {}),
          // A verify code is not kept once it went out.
          ...(verify ? { body: 'A verification code was sent.' } : {}),
          updatedAt: done,
        })
        .where(inArray(t.id, ids));
      if (outcome === 'sent') {
        const lift = c.batch.some((b) => b.kind === 'test');
        await tx.update(dt).set({ failures: 0, ...(lift ? { pausedAt: null } : {}), updatedAt: done }).where(eq(dt.id, c.dest.id));
      }
      return outcome;
    }
    // A failure: retry each after its delay, or give up after the last.
    const primary = c.batch[0]!;
    let result: DeliverResult = 'failed';
    for (const b of c.batch) {
      const delay = RETRY_DELAYS_MS[b.attempts - 1];
      if (delay !== undefined) {
        const next = new Date(now.getTime() + delay);
        await tx.update(t).set({ sendingAt: null, nextAttemptAt: next, lastError: error, updatedAt: done }).where(eq(t.id, b.id));
        if (b.id === primary.id) {
          await deps.enqueue(tx, QUEUES.notifyDeliver, { workspaceId: p.workspaceId, deliveryId: b.id }, { startAfter: next });
          result = 'retry';
        }
      } else {
        await tx.update(t).set({ state: 'failed', sendingAt: null, lastError: error, updatedAt: done }).where(eq(t.id, b.id));
      }
    }
    const [dest] = await tx
      .update(dt)
      .set({ failures: sql`${dt.failures} + 1`, updatedAt: done })
      .where(eq(dt.id, c.dest.id))
      .returning({ failures: dt.failures, pausedAt: dt.pausedAt });
    if (dest && dest.failures >= PAUSE_AFTER_FAILURES && !dest.pausedAt) {
      await tx.update(dt).set({ pausedAt: done }).where(eq(dt.id, c.dest.id));
      console.error(`[notify] destination ${c.dest.id} paused after ${dest.failures} failed deliveries`);
    }
    return result;
  });
}

/** Registers the `notifyDeliver` worker; returns a function that stops it. */
export async function registerNotifyDeliverWorker(
  deps: WorkerDeps & { db: Db; clock?: { now(): Date }; transport?: TransportResolver },
): Promise<() => Promise<void>> {
  const d: DeliverDeps = {
    db: deps.db,
    enqueue: enqueueWith(deps.boss),
    ...(deps.clock ? { clock: deps.clock } : {}),
    channelDeps: deps.transport ? { transport: deps.transport } : {},
  };
  await registerWorker<NotifyDeliverPayload>(deps, QUEUES.notifyDeliver, async (p) => {
    await deliverNotification(d, p);
  });
  return async () => {
    await deps.boss.offWork(QUEUES.notifyDeliver);
  };
}
