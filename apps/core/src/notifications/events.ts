// Notifications: which events notify, in which category, and the subscriber that turns one
// outbox event into one queued delivery per verified, unpaused destination subscribed to that category. The
// subscriber runs inside the relay's transaction and does no network: it inserts rows and enqueues
// `notifyDeliver` jobs in that same transaction (`deliver.ts` sends them).
//
// Messages carry names and counts resolved from ids in the payload, never a message body, a provider's error text
// or a credential value.
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { schema, type Tx } from '@ztr/db';
import { subscribe, type OutboxEvent } from '../jobs/outbox-relay.js';
import { QUEUES } from '../jobs/queues.js';
import type { EnqueueInTx } from '../registry/execute.js';
import {
  BUDGET_EXHAUSTED,
  CAMPAIGN_LAUNCH_FINISHED,
  RUN_FINISHED,
  type BudgetExhaustedPayload,
  type CampaignLaunchFinishedPayload,
  type RunFinishedPayload,
} from '../runs/events.js';

export type Category = 'reply' | 'launch' | 'run' | 'budget' | 'connection' | 'approval';
export const CATEGORIES: readonly Category[] = ['reply', 'launch', 'run', 'budget', 'connection', 'approval'];

export const EVENT_CATEGORY: Record<string, Category> = {
  'reply.received': 'reply',
  'telegram.message.received': 'reply',
  'whatsapp.message.received': 'reply',
  [CAMPAIGN_LAUNCH_FINISHED]: 'launch',
  'campaign_launch.paused': 'launch',
  [RUN_FINISHED]: 'run',
  [BUDGET_EXHAUSTED]: 'budget',
  'tool.paused': 'connection',
  'tool.connection_paused': 'connection',
  'mailbox.disconnected': 'connection',
  'mailbox.needs_reauth': 'connection',
  'approval.requested': 'approval',
};

export const NOTIFY_TOPICS: readonly string[] = Object.keys(EVENT_CATEGORY);

/** Categories sent during quiet hours too. */
export const URGENT_CATEGORIES: ReadonlySet<string> = new Set<Category>(['budget', 'connection']);

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether an event notifies at all. `tool.paused` notifies only when a check or the loader paused the tool
 * (`source` `health` or `loader`), never when a person paused it.
 */
export function notifies(type: string, payload: unknown): boolean {
  if (!(type in EVENT_CATEGORY)) return false;
  if (type === 'tool.paused') {
    const source = obj(payload).source;
    return source === 'health' || source === 'loader';
  }
  return true;
}

async function personName(tx: Tx, id: unknown): Promise<string> {
  const pid = str(id);
  if (!pid || !UUID_RE.test(pid)) return 'Someone';
  const [p] = await tx.select({ name: schema.person.displayName }).from(schema.person).where(eq(schema.person.id, pid)).limit(1);
  return p?.name?.trim() || 'A contact';
}

async function campaignName(tx: Tx, id: unknown): Promise<string> {
  const cid = str(id);
  if (!cid || !UUID_RE.test(cid)) return 'a campaign';
  const [c] = await tx.select({ name: schema.campaign.name }).from(schema.campaign).where(eq(schema.campaign.id, cid)).limit(1);
  return c?.name ?? 'a campaign';
}

async function mailboxAddress(tx: Tx, id: unknown): Promise<string> {
  const mid = str(id);
  if (!mid || !UUID_RE.test(mid)) return 'A mailbox';
  const [m] = await tx.select({ address: schema.channelAccount.address }).from(schema.channelAccount).where(eq(schema.channelAccount.id, mid)).limit(1);
  return m?.address ?? 'A mailbox';
}

export const usd = (micros: number): string => `$${(micros / 1_000_000).toFixed(2)}`;
const toolRef = (p: Record<string, unknown>): string => (str(p.toolId) ?? 'a tool').replace(/[^\w.-]/g, '');

/**
 * Title and body of one event's notification, with names resolved from the payload's ids; null when the event
 * does not notify. Never copies free text from the payload (message bodies, provider errors, reasons).
 */
export async function render(tx: Tx, type: string, payload: unknown): Promise<{ title: string; body: string } | null> {
  if (!notifies(type, payload)) return null;
  const p = obj(payload);
  switch (type) {
    case 'reply.received':
    case 'telegram.message.received':
    case 'whatsapp.message.received': {
      const name = await personName(tx, p.personId);
      const via = type === 'reply.received' ? 'email' : type.startsWith('telegram') ? 'Telegram' : 'WhatsApp';
      return { title: `Reply from ${name}`, body: `${name} replied by ${via}. Open the inbox to read it.` };
    }
    case CAMPAIGN_LAUNCH_FINISHED: {
      const f = p as Partial<CampaignLaunchFinishedPayload>;
      const name = await campaignName(tx, f.campaignId);
      return {
        title: `Launch finished: ${name}`,
        body: `${num(f.sent)} sent, ${num(f.failed)} failed, ${num(f.skipped)} skipped.`,
      };
    }
    case 'campaign_launch.paused': {
      const name = await campaignName(tx, p.campaignId);
      return {
        title: `Launch paused: ${name}`,
        body: p.reason === 'budget' ? 'Paused because the spending limit was reached.' : 'The launch was paused.',
      };
    }
    case RUN_FINISHED: {
      const r = p as Partial<RunFinishedPayload>;
      const kind = typeof r.kind === 'string' ? r.kind : 'run';
      const state =
        r.state === 'succeeded' ? 'finished' : r.state === 'stopped_at_budget' ? 'stopped at its budget' : r.state === 'cancelled' ? 'was cancelled' : 'failed';
      return { title: `Run finished: ${toolRef(p)}`, body: `The ${kind} run ${state}: ${num(r.found)} found.` };
    }
    case BUDGET_EXHAUSTED: {
      const b = p as Partial<BudgetExhaustedPayload>;
      const which = b.cap === 'per_month' ? 'monthly' : 'daily';
      const until = b.cap === 'per_month' ? 'next month (UTC)' : 'tomorrow (UTC)';
      return { title: 'Spending limit reached', body: `The ${which} limit of ${usd(num(b.capMicros))} is used up; paid work waits until ${until} or until a person raises the limit.` };
    }
    case 'tool.paused':
      return { title: `Tool paused: ${toolRef(p)}`, body: 'Its connection check failed. Re-check or reconnect it under connections.' };
    case 'tool.connection_paused':
      return { title: `Connection failed: ${toolRef(p)}`, body: 'One of its connected providers failed a check; the others keep working.' };
    case 'mailbox.disconnected':
    case 'mailbox.needs_reauth': {
      const address = await mailboxAddress(tx, p.id);
      return type === 'mailbox.disconnected'
        ? { title: `Mailbox disconnected: ${address}`, body: 'Its login was refused; sending from it is paused until it is reconnected.' }
        : { title: `Mailbox sign-in expired: ${address}`, body: 'Sign in again to keep sending and reading replies.' };
    }
    case 'approval.requested': {
      if (p.kind === 'dispatch') return { title: 'Approval waiting', body: 'A message waits for your approval.' };
      const id = str(p.approvalId);
      let what = 'An action';
      if (id && UUID_RE.test(id)) {
        const [a] = await tx.select({ preview: schema.approval.preview }).from(schema.approval).where(eq(schema.approval.id, id)).limit(1);
        const title = str(obj(a?.preview).title);
        if (title) what = title.slice(0, 120);
      }
      return { title: 'Approval waiting', body: `${what} waits for your approval.` };
    }
    default:
      return null;
  }
}

/**
 * The subscriber: one queued delivery per verified, unpaused destination subscribed to the event's category, and a
 * `notifyDeliver` job for each, in the caller's transaction. `unique(destination_id, event_id)` makes a relayed-again
 * event a no-op. Returns the number of deliveries created.
 */
export async function onNotifyEvent(tx: Tx, event: OutboxEvent, enqueue: EnqueueInTx): Promise<number> {
  const category = EVENT_CATEGORY[event.topic];
  if (!category || !notifies(event.topic, event.payload)) return 0;
  const t = schema.notificationDestination;
  const dests = await tx
    .select({ id: t.id })
    .from(t)
    .where(and(isNotNull(t.verifiedAt), isNull(t.pausedAt), sql`${category} = any(${t.categories})`));
  if (dests.length === 0) return 0;
  const msg = await render(tx, event.topic, event.payload);
  if (!msg) return 0;
  const rows = await tx
    .insert(schema.notificationDelivery)
    .values(dests.map((d) => ({ workspaceId: event.workspaceId, destinationId: d.id, eventId: event.eventId, category, title: msg.title, body: msg.body })))
    .onConflictDoNothing({ target: [schema.notificationDelivery.workspaceId, schema.notificationDelivery.destinationId, schema.notificationDelivery.eventId] })
    .returning({ id: schema.notificationDelivery.id });
  for (const r of rows) await enqueue(tx, QUEUES.notifyDeliver, { workspaceId: event.workspaceId, deliveryId: r.id });
  return rows.length;
}

/** Subscribes `onNotifyEvent` to every notifying topic; returns a function that removes them. */
export function registerNotificationSubscribers(deps: { enqueue: EnqueueInTx }): () => void {
  const offs = NOTIFY_TOPICS.map((topic) => subscribe(topic, (tx, event) => onNotifyEvent(tx, event, deps.enqueue).then(() => undefined)));
  return () => {
    for (const off of offs) off();
  };
}
