// Fixed-window rate limiting in Postgres (table `rate_limit_window`). Each check runs in its own
// workspace transaction so a later rollback of the guarded work never refunds the hit.
import { createHash } from 'node:crypto';
import { and, eq, lt, sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';

export interface RateLimit {
  /** Bucket name, e.g. `form:<ip hash>` or `webhook:<slug>`. Never a raw IP address. */
  bucket: string;
  limit: number;
  windowMs: number;
}

export const FORM_POSTS_PER_IP: Omit<RateLimit, 'bucket'> = { limit: 20, windowMs: 60 * 60_000 };
export const WEBHOOK_POSTS_PER_ENDPOINT: Omit<RateLimit, 'bucket'> = { limit: 600, windowMs: 60_000 };
/** Before a webhook's signature is checked: per client IP (vendors send from few addresses, so it is generous). */
export const WEBHOOK_POSTS_PER_IP: Omit<RateLimit, 'bucket'> = { limit: 1200, windowMs: 60_000 };

/** A stable, non-reversible bucket key for a client address (scoped to the workspace). */
export function ipBucket(workspaceId: string, ip: string): string {
  return createHash('sha256').update(`rate-limit\u0000${workspaceId}\u0000${ip}`, 'utf8').digest('base64url');
}

/**
 * Counts one hit in the current window and throws `throttled` once the count passes `limit`.
 * Older windows of the same bucket are deleted on the way.
 */
/** Counts one hit in the caller's own workspace transaction (no second pool connection) and returns the count. */
async function countHit(tx: Tx, workspaceId: string, rl: RateLimit, start: Date, now: Date): Promise<number> {
  const t = schema.rateLimitWindow;
  const [row] = await tx
    .insert(t)
    .values({ workspaceId, bucket: rl.bucket, windowStart: start, count: 1 })
    .onConflictDoUpdate({
      target: [t.workspaceId, t.bucket, t.windowStart],
      set: { count: sql`${t.count} + 1`, updatedAt: now },
    })
    .returning({ count: t.count });
  await tx.delete(t).where(and(eq(t.bucket, rl.bucket), lt(t.windowStart, start)));
  return row!.count;
}

function refuseOver(count: number, rl: RateLimit, start: Date, now: Date): void {
  if (count > rl.limit) {
    const retryAfter = Math.ceil((start.getTime() + rl.windowMs - now.getTime()) / 1000);
    throw new ZtrError('throttled', 'Too many requests', { retryAfterSeconds: retryAfter });
  }
}

const windowStart = (rl: RateLimit, now: Date) => new Date(Math.floor(now.getTime() / rl.windowMs) * rl.windowMs);

export async function hitRateLimit(db: Db, workspaceId: string, rl: RateLimit, now: Date): Promise<void> {
  const start = windowStart(rl, now);
  const count = await withWorkspace(db, workspaceId, (tx) => countHit(tx, workspaceId, rl, start, now));
  refuseOver(count, rl, start, now);
}

/**
 * The same limit inside an open workspace transaction. Use it there instead of `hitRateLimit`, which
 * would take a second pool connection while the first is held (ten such requests stall the pool).
 */
export async function hitRateLimitInTx(tx: Tx, workspaceId: string, rl: RateLimit, now: Date): Promise<void> {
  const start = windowStart(rl, now);
  refuseOver(await countHit(tx, workspaceId, rl, start, now), rl, start, now);
}
