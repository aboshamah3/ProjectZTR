import { sql } from 'drizzle-orm';
import type { Db } from '@ztr/db';

/** First day (UTC) of the month `offset` months after `d`'s month. */
function monthStart(d: Date, offset: number): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1));
}

/** `event_YYYY_MM`, the child name `ztr_ensure_event_partition` uses. */
export function eventPartitionName(month: Date): string {
  return `event_${month.getUTCFullYear()}_${String(month.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Ensures the `event` partitions for `now`'s month and the next one. A partition that already
 * exists is skipped without calling `ztr_ensure_event_partition`, whose ALTER TABLE takes an
 * ACCESS EXCLUSIVE lock on the child. Returns the partitions it created.
 */
export async function ensureEventPartitions(db: Db, now: Date = new Date()): Promise<string[]> {
  const created: string[] = [];
  for (const offset of [0, 1]) {
    const month = monthStart(now, offset);
    const name = eventPartitionName(month);
    const found = await db.execute<{ oid: string | null }>(sql`select to_regclass(${`public.${name}`})::text as oid`);
    if (found.rows[0]?.oid) continue;
    const day = month.toISOString().slice(0, 10);
    await db.execute(sql`select ztr_ensure_event_partition(${day}::date)`);
    created.push(name);
  }
  return created;
}
