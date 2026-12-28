// Retention for bookkeeping tables: cached action responses (`idempotency_key`)
// and stored webhook bodies (`webhook_receipt`) are kept only as long as they are useful, and an
// erased person's data is removed from cached responses at once (`forgetInCachedResponses`).
import { and, inArray, lt, or, sql, type SQL } from 'drizzle-orm';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';

/** A retried request finds its cached response for a week; after that it is a new request. */
export const IDEMPOTENCY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** A handled webhook body is kept 30 days (vendors retry for days, never for a month). */
export const WEBHOOK_RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** A rate limit window older than a day counts nothing any more. */
const RATE_LIMIT_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface PruneResult {
  idempotency: number;
  webhookReceipts: number;
  rateLimitWindows: number;
}

/** Daily sweep in every workspace (the partitions job). Returns how many rows it removed. */
export async function pruneRetention(db: Db, now: Date = new Date()): Promise<PruneResult> {
  const out: PruneResult = { idempotency: 0, webhookReceipts: 0, rateLimitWindows: 0 };
  const workspaces = await db.select({ id: schema.organization.id }).from(schema.organization);
  for (const { id: workspaceId } of workspaces) {
    await withWorkspace(db, workspaceId, async (tx) => {
      const i = schema.idempotencyKey;
      out.idempotency += (
        await tx
          .delete(i)
          .where(lt(i.createdAt, new Date(now.getTime() - IDEMPOTENCY_RETENTION_MS)))
          .returning({ key: i.key })
      ).length;
      const w = schema.webhookReceipt;
      out.webhookReceipts += (
        await tx
          .delete(w)
          // A receipt still waiting to be dispatched is never dropped.
          .where(and(inArray(w.status, ['dispatched', 'failed']), lt(w.receivedAt, new Date(now.getTime() - WEBHOOK_RECEIPT_RETENTION_MS))))
          .returning({ id: w.id })
      ).length;
      const r = schema.rateLimitWindow;
      out.rateLimitWindows += (
        await tx
          .delete(r)
          .where(lt(r.windowStart, new Date(now.getTime() - RATE_LIMIT_RETENTION_MS)))
          .returning({ bucket: r.bucket })
      ).length;
    });
  }
  return out;
}

/**
 * Erasure: deletes every cached action response that mentions one of `needles` (the person's ids
 * and contact values), case-insensitively, in the current workspace. Returns how many it deleted.
 */
export async function forgetInCachedResponses(tx: Tx, needles: string[]): Promise<number> {
  const values = [...new Set(needles.map((n) => n.trim().toLowerCase()).filter((n) => n.length >= 3))];
  if (values.length === 0) return 0;
  const i = schema.idempotencyKey;
  const text = sql`lower(${i.response}::text)`;
  const conds: SQL[] = values.map((v) => sql`position(${v} in ${text}) > 0`);
  const deleted = await tx
    .delete(i)
    .where(or(...conds))
    .returning({ key: i.key });
  return deleted.length;
}
