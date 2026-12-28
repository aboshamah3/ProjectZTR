// Provider key-value store (`ProviderCtx.store`): the `tool_kv` table, scoped to one tool
// (the provider's own) and, through RLS, to the workspace of the caller's transaction. Reads and
// writes join that transaction, like tool tables: a rolled-back action leaves no store write.
// Values are JSON: `get` returns what `set` stored after a JSON round trip (a Date comes back as
// its ISO string); a missing key reads as `undefined`; `set(key, undefined)` deletes the key.
import { and, eq, sql } from 'drizzle-orm';
import { ZtrError, type KeyValue } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';

/** Longest key, in characters. */
export const STORE_KEY_MAX = 512;
/** Largest stored value, in bytes of its JSON text. */
export const STORE_VALUE_MAX_BYTES = 1_000_000;

function checkKey(key: unknown): string {
  if (typeof key !== 'string' || key.length === 0 || key.length > STORE_KEY_MAX) {
    throw new ZtrError('invalid_input', `store keys are 1 to ${STORE_KEY_MAX} characters`);
  }
  return key;
}

function encode(value: unknown): unknown {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new ZtrError('invalid_input', 'store values must be JSON-serialisable');
  }
  if (text === undefined) throw new ZtrError('invalid_input', 'store values must be JSON-serialisable');
  if (Buffer.byteLength(text, 'utf8') > STORE_VALUE_MAX_BYTES) {
    throw new ZtrError('invalid_input', `store values are at most ${STORE_VALUE_MAX_BYTES} bytes of JSON`);
  }
  return JSON.parse(text) as unknown;
}

/** The store of `toolId` in the workspace of `tx` (`app.workspace_id`, checked against `workspaceId`). */
export function toolStore(tx: Tx, workspaceId: string, toolId: string): KeyValue {
  const t = schema.toolKv;
  const where = (key: string) => and(eq(t.toolId, toolId), eq(t.key, key));
  const del = async (key: string) => {
    await tx.delete(t).where(where(key));
  };
  return {
    async get(key) {
      const [row] = await tx.select({ value: t.value }).from(t).where(where(checkKey(key))).limit(1);
      return row === undefined ? undefined : (row.value as unknown);
    },
    async set(key, value) {
      checkKey(key);
      if (value === undefined) return del(key);
      const v = encode(value);
      await tx
        .insert(t)
        .values({ workspaceId, toolId, key, value: sql`${JSON.stringify(v)}::jsonb` })
        .onConflictDoUpdate({ target: [t.workspaceId, t.toolId, t.key], set: { value: sql`excluded.value`, updatedAt: new Date() } });
    },
    async delete(key) {
      await del(checkKey(key));
    },
  };
}

/**
 * The store of `toolId` where every read and write runs and commits on its own connection
 * (`db`, the app pool, RLS-scoped to `workspaceId`), outside the caller's transaction. For
 * providers whose calls have side effects at the vendor that no rollback can undo (a sequencing
 * provider creating and starting a campaign): their idempotency records ("create sent with this
 * token", "launch already started") must survive a rollback of the caller, or a retry would
 * create a second campaign at the vendor.
 */
export function committedToolStore(db: Db, workspaceId: string, toolId: string): KeyValue {
  const run = <T>(fn: (s: KeyValue) => Promise<T>) => withWorkspace(db, workspaceId, (tx) => fn(toolStore(tx, workspaceId, toolId)));
  return {
    get: (key) => run((s) => s.get(key)),
    set: (key, value) => run((s) => s.set(key, value)),
    delete: (key) => run((s) => s.delete(key)),
  };
}
