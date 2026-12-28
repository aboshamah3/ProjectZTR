// Mailbox health check (queue `healthCheck`, every 10 min). Two IMAP login
// failures in a row mark the mailbox `disconnected`, pause its active enrollments
// (`paused_reason: 'mailbox_disconnected'`) and emit `mailbox.disconnected`. A success resets
// the counter; reconnecting a disconnected mailbox stays an admin action (`mailboxes.check`).
import { and, eq } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, withWorkspace, type Db } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { transition } from '../campaigns/enrollment.js';
import { accountPassword, connectionOf, healthOf, verifyImap, type ChannelAccount, type MailboxHealth } from './accounts.js';

export const DISCONNECT_AFTER_FAILURES = 2;

type Health = MailboxHealth & { imapFailures?: number };

export interface HealthResult {
  ok: boolean;
  status: ChannelAccount['status'];
  failures: number;
}

export async function accountHealthCheck(
  deps: { db: Db; clock?: { now(): Date } },
  workspaceId: string,
  channelAccountId: string,
): Promise<HealthResult> {
  const now = deps.clock?.now() ?? new Date();
  const loaded = await withWorkspace(deps.db, workspaceId, async (tx) => {
    const [a] = await tx.select().from(schema.channelAccount).where(eq(schema.channelAccount.id, channelAccountId));
    if (!a) throw new ZtrError('not_found', `channel account "${channelAccountId}" not found`);
    let password: string | null = null;
    let error: string | null = null;
    try {
      password = await accountPassword(tx, a);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    return { account: a, password, error };
  });

  let error = loaded.error;
  if (loaded.password !== null) {
    try {
      await verifyImap(connectionOf(loaded.account), loaded.account.address, loaded.password);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  return withWorkspace(deps.db, workspaceId, async (tx) => {
    const [a] = await tx
      .select()
      .from(schema.channelAccount)
      .where(eq(schema.channelAccount.id, channelAccountId))
      .for('update');
    if (!a) throw new ZtrError('not_found', `channel account "${channelAccountId}" not found`);
    const prev = (healthOf(a) ?? (a.health as Health | null) ?? {}) as Health;
    const failures = error === null ? 0 : (prev.imapFailures ?? 0) + 1;
    const health: Health = {
      ...prev,
      imap: error === null ? 'ok' : 'failed',
      imapFailures: failures,
      checkedAt: now.toISOString(),
      lastError: error,
    };
    const disconnect = failures >= DISCONNECT_AFTER_FAILURES && a.status !== 'disconnected';
    const status = disconnect ? 'disconnected' : a.status;
    await tx
      .update(schema.channelAccount)
      .set({ health, status, updatedAt: now })
      .where(eq(schema.channelAccount.id, a.id));

    if (disconnect) {
      const en = schema.enrollment;
      const live = await tx
        .select()
        .from(en)
        .where(and(eq(en.channelAccountId, a.id), eq(en.state, 'active')));
      let paused = 0;
      for (const e of live) {
        const ok = await transition(tx, e.id, { state: e.state, version: e.version }, {
          state: 'paused',
          pausedReason: 'mailbox_disconnected',
          nextRunAt: null,
        });
        if (ok) paused++;
      }
      await emitEvent(tx, workspaceId, {
        type: 'mailbox.disconnected',
        actor: 'system:health',
        entityType: 'channel_account',
        entityId: a.id,
        payload: { id: a.id, address: a.address, failures, pausedEnrollments: paused, from: a.status },
      });
    }
    return { ok: error === null, status, failures };
  });
}
