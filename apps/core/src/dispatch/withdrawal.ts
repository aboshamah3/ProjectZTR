// Withdrawal propagation: when a person withdraws permission, or an address hard
// bounces or complains, queued dispatches are cancelled, live enrollments end and (for a bounce or
// complaint) the address is suppressed. A dispatch already `sending` is left alone; ending the
// enrollment is what stops any follow-up.
//
// Per channel: the event's `channel` (or the channel of the dispatch it names;
// email when neither says) scopes the propagation. A WhatsApp withdrawal cancels only WhatsApp
// dispatches to that contact point and leaves email campaigns running (campaigns send email). An
// event whose channel is unknown or does not fit the contact point falls back to the old,
// channel-wide behaviour: when in doubt, more is stopped, never less.
import { and, eq, inArray } from 'drizzle-orm';
import { schema, type Tx } from '@ztr/db';
import { subscribe } from '../jobs/outbox-relay.js';
import { emitEvent } from '../registry/events.js';
import { isUuid } from '../people/people.js';
import { personAliases } from '../permission/ledger.js';
import { suppress } from '../permission/suppression.js';
import { OPEN_STATES, cancelDispatch } from './create.js';
import { contactMatchesChannel, isChannel, type Channel } from '../gate/channels.js';
import { dispatchChannel } from './channel.js';
import { finishLaunchIfDone } from '../campaigns/enrollment.js';

interface Payload {
  personId?: unknown;
  contactPointId?: unknown;
  dispatchId?: unknown;
  purpose?: unknown;
  hard?: unknown;
  bounceType?: unknown;
  channel?: unknown;
}

const str = (v: unknown): string | null => (typeof v === 'string' && isUuid(v) ? v : null);

export interface PropagationResult {
  cancelledDispatches: number;
  endedEnrollments: number;
  suppressed: boolean;
}

/** Applies a withdrawal for one contact point. Returns null when the event does not apply. */
export async function propagateWithdrawal(
  tx: Tx,
  workspaceId: string,
  topic: string,
  payload: Payload,
): Promise<PropagationResult | null> {
  if (topic === 'message.bounced' && !(payload.hard === true || payload.bounceType === 'hard')) return null;

  let contactPointId = str(payload.contactPointId);
  let personId = str(payload.personId);
  const dispatchId = str(payload.dispatchId);
  // `undefined`: not stated; `null`: stated but unusable (falls back to every channel).
  let channel: Channel | null | undefined =
    payload.channel === undefined ? undefined : isChannel(payload.channel) ? payload.channel : null;
  if (dispatchId && (!contactPointId || channel === undefined)) {
    const [d] = await tx
      .select({ cp: schema.dispatch.contactPointId, p: schema.dispatch.personId, provider: schema.dispatch.provider })
      .from(schema.dispatch)
      .where(eq(schema.dispatch.id, dispatchId));
    if (!contactPointId) {
      contactPointId = d?.cp ?? null;
      personId = personId ?? d?.p ?? null;
    }
    if (channel === undefined && d) channel = dispatchChannel(d.provider);
  }
  if (!contactPointId) return null;
  const [cp] = await tx.select().from(schema.contactPoint).where(eq(schema.contactPoint.id, contactPointId));
  if (!cp) return null;
  personId = personId ?? cp.personId;
  // Scope: the stated channel when it fits the contact point; otherwise (legacy payload on a
  // non-email point, unknown channel, mismatch) every channel, as before the per-channel split.
  const resolved: Channel = channel ?? 'email';
  const scope: Channel | null = channel !== null && contactMatchesChannel(cp, resolved) ? resolved : null;

  const exitState = topic === 'message.bounced' ? 'exited_bounce' : 'exited_unsub';
  const reason = topic === 'permission.withdrawn' ? 'permission withdrawn' : topic === 'message.bounced' ? 'hard bounce' : 'complaint';

  let suppressed = false;
  if (topic !== 'permission.withdrawn' && cp.kind === 'email') {
    await suppress(tx, {
      channel: 'email',
      canonical: cp.valueCanonical,
      reason: topic === 'message.bounced' ? 'bounce' : 'complaint',
    });
    suppressed = true;
  }

  const d = schema.dispatch;
  const open = await tx
    .select({ id: d.id, provider: d.provider })
    .from(d)
    .where(and(eq(d.contactPointId, contactPointId), inArray(d.state, [...OPEN_STATES])));
  let cancelledDispatches = 0;
  for (const r of open) {
    // A dispatch whose provider names no channel is never sent anyway; cancel it with the rest.
    const ch = dispatchChannel(r.provider);
    if (scope && ch !== null && ch !== scope) continue;
    if (await cancelDispatch(tx, r.id, reason, 'system')) cancelledDispatches++;
  }

  // End the person's live enrollments (for a withdrawal with a purpose, only that purpose's campaigns).
  const ids = await personAliases(tx, personId);
  const en = schema.enrollment;
  const live = await tx
    .select({ id: en.id, launchId: en.launchId, purpose: schema.campaign.purpose })
    .from(en)
    .innerJoin(schema.campaign, eq(schema.campaign.id, en.campaignId))
    .where(and(inArray(en.personId, ids), inArray(en.state, ['active', 'paused'])));
  const purpose = typeof payload.purpose === 'string' ? payload.purpose : null;
  // Campaigns send email: a withdrawal, bounce or complaint scoped to another channel ends none.
  const endsCampaigns = scope === null || scope === 'email';
  const ending = !endsCampaigns
    ? []
    : live.filter((r) => topic !== 'permission.withdrawn' || !purpose || r.purpose === null || r.purpose === purpose);
  for (const r of ending) {
    await tx
      .update(en)
      .set({ state: exitState, nextRunAt: null, expectedTransition: null, deadlineAt: null, pausedReason: reason })
      .where(eq(en.id, r.id));
    await emitEvent(tx, workspaceId, {
      type: 'enrollment.exited',
      actor: 'system',
      entityType: 'enrollment',
      entityId: r.id,
      payload: { enrollmentId: r.id, state: exitState, reason },
    });
  }
  // A withdrawal, bounce or complaint can end a launch's last enrollment.
  for (const launchId of new Set(ending.map((r) => r.launchId).filter((x): x is string => x !== null))) {
    await finishLaunchIfDone(tx, workspaceId, launchId);
  }

  const result = { cancelledDispatches, endedEnrollments: ending.length, suppressed };
  await emitEvent(tx, workspaceId, {
    type: 'withdrawal.propagated',
    actor: 'system',
    entityType: 'contact_point',
    entityId: contactPointId,
    payload: { personId, contactPointId, trigger: topic, channel: scope ?? 'all', ...result },
  });
  return result;
}

const TOPICS = ['permission.withdrawn', 'message.bounced', 'message.complained'] as const;

/** Subscribes to the three withdrawal topics. Returns a function that removes the subscribers. */
export function registerWithdrawalSubscribers(): () => void {
  const offs = TOPICS.map((topic) =>
    subscribe(topic, async (tx, event) => {
      await propagateWithdrawal(tx, event.workspaceId, topic, (event.payload ?? {}) as Payload);
    }),
  );
  return () => offs.forEach((off) => off());
}
