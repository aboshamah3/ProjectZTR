// Worker for `QUEUES.webhookDispatch` (stores the receipt durably, then dispatches).
// The ingress stores one receipt per (workspace, slug, dedupe key) and enqueues this job in the
// same transaction. The worker moves a `stored` receipt to `dispatched` and emits
// `webhook.received` in one transaction, so the endpoint's handlers (event subscribers, tool
// `subscribers['webhook.received']`) run once per receipt even when the job is retried.
import { and, eq } from 'drizzle-orm';
import { schema, withWorkspace, type Db } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { QUEUES } from './queues.js';
import { registerWorker, type WorkerDeps } from './register-worker.js';

export interface WebhookDispatchPayload {
  workspaceId: string;
  receiptId: string;
  slug: string;
}

export const WEBHOOK_RECEIVED = 'webhook.received' as const;

/** Dispatches one stored receipt; a receipt already dispatched (or missing) is a no-op. */
export async function dispatchWebhookReceipt(db: Db, p: WebhookDispatchPayload): Promise<boolean> {
  return withWorkspace(db, p.workspaceId, async (tx) => {
    const t = schema.webhookReceipt;
    const [row] = await tx
      .select({ id: t.id, slug: t.slug, dedupeKey: t.dedupeKey, status: t.status })
      .from(t)
      .where(eq(t.id, p.receiptId))
      .for('update');
    if (!row || row.status !== 'stored') return false;
    await tx
      .update(t)
      .set({ status: 'dispatched', updatedAt: new Date() })
      .where(and(eq(t.id, row.id), eq(t.status, 'stored')));
    await emitEvent(tx, p.workspaceId, {
      type: WEBHOOK_RECEIVED,
      actor: 'system:webhooks',
      entityType: 'webhook_receipt',
      entityId: row.id,
      payload: { receiptId: row.id, slug: row.slug, dedupeKey: row.dedupeKey },
    });
    return true;
  });
}

/** Registers the `webhookDispatch` worker; returns a function that stops it. */
export async function registerWebhookDispatchWorker(
  deps: WorkerDeps & { db: Db },
): Promise<() => Promise<void>> {
  await registerWorker<WebhookDispatchPayload>(deps, QUEUES.webhookDispatch, async (p) => {
    await dispatchWebhookReceipt(deps.db, p);
  });
  return async () => {
    await deps.boss.offWork(QUEUES.webhookDispatch);
  };
}
