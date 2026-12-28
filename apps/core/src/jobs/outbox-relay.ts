import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, or } from 'drizzle-orm';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';

/** One outbox row as a subscriber sees it. */
export interface OutboxEvent {
  id: string;
  workspaceId: string;
  eventId: string;
  topic: string;
  payload: unknown;
  createdAt: Date;
}

export type Subscriber = (tx: Tx, event: OutboxEvent) => Promise<void>;

const subscribers = new Map<string, Set<Subscriber>>();

/**
 * Registers an in-process subscriber for `topic`. The relay runs it inside the workspace
 * transaction that marks the row published. Returns a function that removes it.
 */
export function subscribe(topic: string, handler: Subscriber): () => void {
  let set = subscribers.get(topic);
  if (!set) subscribers.set(topic, (set = new Set()));
  set.add(handler);
  return () => {
    set.delete(handler);
  };
}

export interface RelayDeps {
  db: Db;
  clock?: { now(): Date };
}

export interface RelayOpts {
  /** Most rows claimed per workspace per tick. */
  batchSize?: number;
  /** Whether to delete old published rows too (default). The worker's one-second loop does it only once in a while. */
  cleanup?: boolean;
}

export interface RelayResult {
  delivered: number;
  failed: number;
  deleted: number;
  /** Rows that gave up this tick (MAX_ATTEMPTS failures). */
  deadLettered: number;
}

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A row whose subscriber keeps failing is retried with exponential backoff (30 s, 60 s, ... at
 * most once an hour) and dead-lettered after MAX_ATTEMPTS failures. The attempt count, the next
 * attempt time and the last error live in the row (`outbox.attempts`, `next_attempt_at`,
 * `dead_lettered_at`, `last_error`), so a restart keeps the backoff, and the claim query skips rows
 * that are not due: failing rows never hold back newer ones.
 */
export const RETRY_BASE_MS = 30_000;
export const RETRY_MAX_MS = 60 * 60 * 1000;
export const MAX_ATTEMPTS = 10;

/** Delay before the attempt after `attempts` failures. */
export function retryDelayMs(attempts: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

/**
 * One relay tick. Per workspace (so RLS stays in force): claims due, unpublished, not
 * dead-lettered outbox rows (oldest first) with `FOR UPDATE SKIP LOCKED`, runs the topic's
 * subscribers in a savepoint per row, sets `published_at` on rows whose subscribers all
 * succeeded, records a failure's backoff on the row, and (unless `cleanup` is false) deletes published
 * rows older than 7 days.
 */
export async function relayOutbox(deps: RelayDeps, opts: RelayOpts = {}): Promise<RelayResult> {
  const batchSize = opts.batchSize ?? 100;
  const result: RelayResult = { delivered: 0, failed: 0, deleted: 0, deadLettered: 0 };
  const workspaces = await deps.db.select({ id: schema.organization.id }).from(schema.organization);
  for (const { id: workspaceId } of workspaces) {
    const r = await withWorkspace(deps.db, workspaceId, (tx) => relayWorkspace(tx, deps, batchSize, opts.cleanup ?? true));
    result.delivered += r.delivered;
    result.failed += r.failed;
    result.deleted += r.deleted;
    result.deadLettered += r.deadLettered;
  }
  return result;
}

async function relayWorkspace(tx: Tx, deps: RelayDeps, batchSize: number, cleanup: boolean): Promise<RelayResult> {
  const o = schema.outbox;
  const now = deps.clock?.now() ?? new Date();
  const rows = await tx
    .select({
      id: o.id,
      workspaceId: o.workspaceId,
      eventId: o.eventId,
      topic: o.topic,
      payload: o.payload,
      createdAt: o.createdAt,
      attempts: o.attempts,
    })
    .from(o)
    .where(and(isNull(o.publishedAt), isNull(o.deadLetteredAt), or(isNull(o.nextAttemptAt), lte(o.nextAttemptAt, now))))
    .orderBy(asc(o.createdAt))
    .limit(batchSize)
    .for('update', { skipLocked: true });

  const published: string[] = [];
  let failed = 0;
  let deadLettered = 0;
  for (const { attempts, ...row } of rows) {
    const handlers = [...(subscribers.get(row.topic) ?? [])];
    try {
      if (handlers.length > 0) {
        // Nested drizzle transaction = savepoint: a failing subscriber undoes only its own row.
        await tx.transaction(async (sp) => {
          for (const h of handlers) await h(sp, row);
        });
      }
      published.push(row.id);
    } catch (err) {
      failed += 1;
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 1000);
      const n = attempts + 1;
      const dead = n >= MAX_ATTEMPTS;
      await tx
        .update(o)
        .set({
          attempts: n,
          lastError: message,
          nextAttemptAt: dead ? null : new Date(now.getTime() + retryDelayMs(n)),
          ...(dead ? { deadLetteredAt: now } : {}),
        })
        .where(eq(o.id, row.id));
      if (dead) {
        deadLettered += 1;
        console.error(`[outbox] row ${row.id} ("${row.topic}") dead-lettered after ${n} failed attempts: ${message}`);
      } else {
        console.error(`[outbox] subscriber for "${row.topic}" failed (attempt ${n}): ${message}`);
      }
    }
  }
  if (published.length > 0) {
    await tx.update(o).set({ publishedAt: now }).where(inArray(o.id, published));
  }

  const done = { delivered: published.length, failed, deadLettered };
  if (!cleanup) return { ...done, deleted: 0 };
  const cutoff = new Date(now.getTime() - RETENTION_MS);
  const deleted = await tx
    .delete(o)
    .where(and(isNotNull(o.publishedAt), lt(o.createdAt, cutoff)))
    .returning({ id: o.id });

  return { ...done, deleted: deleted.length };
}
