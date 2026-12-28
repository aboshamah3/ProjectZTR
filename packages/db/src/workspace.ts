import { sql } from 'drizzle-orm';
import type { Db, Tx } from './client.js';

/**
 * Runs `fn` in a transaction scoped to one workspace. The setting is transaction-local
 * (`set_config(..., true)`), so a pooled connection carries no workspace afterwards and
 * the tenant policy (`workspace_id = nullif(current_setting('app.workspace_id', true), '')`)
 * then matches no rows.
 *
 * A failed call gives back the error that `fn` threw or, when it threw nothing, the commit's error.
 * On a connection the database has closed, drizzle's `rollback` fails too and would replace it.
 */
export async function withWorkspace<T>(db: Db, workspaceId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
    throw new Error('withWorkspace requires a non-empty workspaceId');
  }
  let failed: { error: unknown } | undefined;
  const keep = (error: unknown): never => {
    failed ??= { error };
    throw error;
  };
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${workspaceId}, true)`);
      const result = await fn(tx).catch(keep);
      // What is left on `tx` is drizzle's `commit` and, if that fails, its `rollback`: keep the first error.
      const execute = tx.execute.bind(tx);
      tx.execute = ((query: Parameters<typeof execute>[0]) => Promise.resolve(execute(query)).catch(keep)) as typeof tx.execute;
      return result;
    });
  } catch (error) {
    throw failed ? failed.error : error;
  }
}
