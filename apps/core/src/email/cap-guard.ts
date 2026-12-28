// Cap hook for the `email-deliverability` tool. The tool cannot call
// `mailboxes.update_cap` (a tool's system principal holds no permissions), so it emits
// `deliverability.cap_lower_requested` and this subscriber applies it. It can only LOWER a cap:
// a request that does not reduce the cap is ignored, so a tool can never widen a send limit.
// Only events written by the tool itself (actor `tool:email-deliverability`) count, and only
// while the tool is installed in that workspace.
import { and, eq } from 'drizzle-orm';
import { schema, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { isUuid } from '../registry/approval.js';
import { subscribe, type OutboxEvent } from '../jobs/outbox-relay.js';

export const DELIVERABILITY_TOOL_ID = 'email-deliverability';
export const CAP_LOWER_TOPIC = 'deliverability.cap_lower_requested';

export type CapLowerResult = 'lowered' | 'ignored';

export async function applyCapLowerRequest(tx: Tx, event: Pick<OutboxEvent, 'workspaceId' | 'eventId' | 'payload'>): Promise<CapLowerResult> {
  const [src] = await tx.select({ actor: schema.event.actor }).from(schema.event).where(eq(schema.event.id, event.eventId)).limit(1);
  if (src?.actor !== `tool:${DELIVERABILITY_TOOL_ID}`) return 'ignored';
  const [inst] = await tx.select({ state: schema.toolInstall.state }).from(schema.toolInstall).where(eq(schema.toolInstall.toolId, DELIVERABILITY_TOOL_ID)).limit(1);
  if (!inst) return 'ignored';
  const p = (event.payload ?? {}) as { mailboxId?: unknown; dailyCap?: unknown };
  if (typeof p.mailboxId !== 'string' || !isUuid(p.mailboxId) || typeof p.dailyCap !== 'number' || !Number.isInteger(p.dailyCap) || p.dailyCap < 1) return 'ignored';
  const t = schema.channelAccount;
  const [a] = await tx.select().from(t).where(eq(t.id, p.mailboxId)).limit(1);
  if (!a || p.dailyCap >= a.dailyCap) return 'ignored';
  await tx.update(t).set({ dailyCap: p.dailyCap, updatedAt: new Date() }).where(and(eq(t.id, a.id)));
  await emitEvent(tx, event.workspaceId, {
    type: 'mailbox.cap_updated',
    actor: `tool:${DELIVERABILITY_TOOL_ID}`,
    entityType: 'channel_account',
    entityId: a.id,
    payload: { id: a.id, dailyCap: p.dailyCap, previousCap: a.dailyCap, by: DELIVERABILITY_TOOL_ID },
  });
  return 'lowered';
}

/** Subscribes the hook to the outbox. Returns a function that removes it. */
export function registerCapGuard(): () => void {
  return subscribe(CAP_LOWER_TOPIC, (tx, event) => applyCapLowerRequest(tx, event).then(() => undefined));
}
