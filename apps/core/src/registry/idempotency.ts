import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';

/** JSON with object keys sorted, so equal values hash equally regardless of key order. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function hashInput(input: unknown): string {
  return createHash('sha256').update(canonicalJson(input)).digest('hex');
}

export interface IdempotencyScope {
  workspaceId: string;
  actionId: string;
  principalId: string;
  key: string;
}

/**
 * Serialises concurrent calls with the same scope (transaction-scoped advisory lock), then
 * returns the stored response for a repeat with the same input hash, throws `conflict` for a
 * repeat with a different one, or `{ hit: false }` when the key is new.
 */
export async function lookupIdempotent(
  tx: Tx,
  scope: IdempotencyScope,
  inputHash: string,
): Promise<{ hit: true; response: unknown } | { hit: false }> {
  const lockKey = canonicalJson([scope.workspaceId, scope.actionId, scope.principalId, scope.key]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
  const t = schema.idempotencyKey;
  const [row] = await tx
    .select({ inputHash: t.inputHash, response: t.response })
    .from(t)
    .where(
      and(
        eq(t.workspaceId, scope.workspaceId),
        eq(t.actionId, scope.actionId),
        eq(t.principalId, scope.principalId),
        eq(t.key, scope.key),
      ),
    )
    .limit(1);
  if (!row) return { hit: false };
  if (row.inputHash !== inputHash) {
    throw new ZtrError('conflict', `idempotency key reused with a different input for "${scope.actionId}"`);
  }
  return { hit: true, response: row.response };
}

export async function storeIdempotent(
  tx: Tx,
  scope: IdempotencyScope,
  inputHash: string,
  response: unknown,
): Promise<void> {
  await tx.insert(schema.idempotencyKey).values({
    workspaceId: scope.workspaceId,
    actionId: scope.actionId,
    principalId: scope.principalId,
    key: scope.key,
    inputHash,
    response: response === undefined ? null : response,
  });
}
