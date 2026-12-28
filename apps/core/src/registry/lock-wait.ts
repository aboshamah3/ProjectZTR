// Waiting for a lock that an approval holds while a sending tool such as VoyCiv answers. The runtime ends any
// statement after 30 s (`APP_POOL_TIMEOUTS`), so whoever waits longer got the database's own error.
import { ZtrError } from '@ztr/sdk';
import type { Tx } from '@ztr/db';

/** `details.reason` of the refusal: nothing happened, and the same call works once the other one is done. */
export const STILL_WORKING = 'still_working';

/** query_canceled (the statement took too long) and lock_not_available. */
const WAITED_TOO_LONG = new Set(['57014', '55P03']);

/** Runs `lock`, one statement that takes a lock, in a savepoint: the lock stays, and a wait that is too long leaves the transaction usable. */
export async function waitForLock<T>(tx: Tx, lock: (sp: Tx) => Promise<T>): Promise<T> {
  try {
    return await tx.transaction(lock);
  } catch (err) {
    const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
    if (!WAITED_TOO_LONG.has(String(e?.cause?.code ?? e?.code))) throw err;
    throw new ZtrError('conflict', 'another approval or change is still being worked on, so this one did not start; try again in a minute', {
      reason: STILL_WORKING,
      plain: 'Another approval is still being worked on. Nothing is lost: try again in a minute.',
    });
  }
}
