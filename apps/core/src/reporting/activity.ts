// Latest activity for the Dashboard: real outcomes only, newest first, from the event log. Each kind
// is an event that is only written once the thing has happened (a reply stored, a booking stored, a
// run finished, a launch finished, an import finished, a deal moved to a won stage, a message
// accepted by the mail server or sequencer), so nothing queued or waiting is ever shown as done. A
// run that failed or stopped says so (`state`). Accepted messages are grouped per local day and
// campaign ("12 messages sent"). One entry is a notice, not an outcome: a new operator key made with
// `ztr token create --operator` (its name and time, never the key). The feed covers the last ACTIVITY_DAYS days.
import { sql } from 'drizzle-orm';
import { inArray } from 'drizzle-orm';
import { schema, type Tx } from '@ztr/db';
import { CAMPAIGN_LAUNCH_FINISHED, RUN_FINISHED } from '../runs/events.js';
import { BOOKED_EVENT, CONTACT_EVENTS, REPLY_EVENTS, WON_EVENT } from './metrics.js';

export const ACTIVITY_DAYS = 90;
const IMPORT_COMPLETED = 'import.completed';
/** Written by the CLI (apps/cli/src/commands/token.ts), which mirrors this name. */
const OPERATOR_KEY_CREATED = 'operator_key.created';

export type ActivityKind = 'reply' | 'meeting' | 'run' | 'launch' | 'messages_sent' | 'import' | 'deal_won' | 'operator_key';

export interface ActivityItem {
  /** Stable: the event id, or `sent:<local date>:<campaign id|none>` for a group of sent messages. */
  id: string;
  kind: ActivityKind;
  /** Business-language line, e.g. "Reply from Ada Lovelace", "12 messages sent: Spring outreach". */
  label: string;
  at: string;
  /** Messages in a `messages_sent` group; 1 otherwise. */
  count: number;
  person: { id: string; name: string | null } | null;
  /** The record to open, when one exists. */
  record: { type: 'conversation' | 'booking' | 'deal' | 'run' | 'launch' | 'import' | 'campaign'; id: string; toolId?: string } | null;
  /** reply: email | whatsapp | telegram. */
  channel?: string;
  /** run: succeeded | failed | cancelled | stopped_at_budget; the label says the same. */
  state?: string;
}

export interface ActivityAccess {
  /** Deal items are listed (pipeline:read). */
  deals: boolean;
  /** Person names are shown (people:read). */
  names: boolean;
}

const list = (xs: readonly string[]) => sql.join(xs.map((x) => sql`${x}`), sql`, `);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = (v: unknown): string | null => (typeof v === 'string' && UUID.test(v) ? v : null);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const RUN_NOUN: Record<string, string> = { prospecting: 'Search', enrichment: 'Enrichment', verification: 'Verification' };
const RUN_STATE: Record<string, string> = {
  succeeded: 'finished',
  failed: 'failed',
  cancelled: 'was cancelled',
  stopped_at_budget: 'stopped at its spending limit',
};

interface Raw extends Record<string, unknown> {
  id: string;
  type: string;
  at: Date | string;
  payload: Record<string, unknown> | null;
  n: number;
  campaign_id: string | null;
}

/** One page of the feed, and whether there is more. */
export async function activityPage(
  tx: Tx,
  ws: string,
  o: { now: Date; timezone: string; limit: number; offset: number; access: ActivityAccess },
): Promise<{ items: ActivityItem[]; nextOffset: number | null }> {
  const since = new Date(o.now.getTime() - ACTIVITY_DAYS * 86_400_000).toISOString();
  const single = [...REPLY_EVENTS, BOOKED_EVENT, RUN_FINISHED, CAMPAIGN_LAUNCH_FINISHED, IMPORT_COMPLETED, OPERATOR_KEY_CREATED, ...(o.access.deals ? [WON_EVENT] : [])];
  const res = await tx.execute<Raw>(sql`
    with single as (
      select e.id::text as id, e.type, e.occurred_at as at, e.payload, 1 as n, null::text as campaign_id
      from event e
      where e.workspace_id = ${ws} and e.occurred_at >= ${since}::timestamptz and e.type in (${list(single)})
    ),
    sent as (
      select (e.occurred_at at time zone ${o.timezone})::date::text as d, en.campaign_id::text as campaign_id, e.occurred_at as at
      from event e
      left join enrollment en on en.id = case when e.payload->>'enrollmentId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (e.payload->>'enrollmentId')::uuid end
      where e.workspace_id = ${ws} and e.occurred_at >= ${since}::timestamptz and e.type in (${list(CONTACT_EVENTS)})
    ),
    grouped as (
      select 'sent:' || d || ':' || coalesce(campaign_id, 'none') as id, 'messages_sent' as type, max(at) as at,
        null::jsonb as payload, count(*)::int as n, campaign_id
      from sent group by d, campaign_id
    )
    select * from (select * from single union all select * from grouped) x
    order by at desc, id desc
    limit ${o.limit + 1} offset ${o.offset}`);
  const rows = res.rows.slice(0, o.limit);
  const more = res.rows.length > o.limit;

  // Names, in three batched reads.
  const personIds = new Set<string>();
  const dealIds = new Set<string>();
  const campaignIds = new Set<string>();
  for (const r of rows) {
    const p = r.payload ?? {};
    const pid = uuid(p.personId);
    if (pid) personIds.add(pid);
    const did = uuid(p.dealId);
    if (did && r.type === WON_EVENT) dealIds.add(did);
    const cid = uuid(r.campaign_id) ?? (r.type === CAMPAIGN_LAUNCH_FINISHED ? uuid(p.campaignId) : null);
    if (cid) campaignIds.add(cid);
  }
  const names = new Map<string, string | null>();
  if (o.access.names && personIds.size) {
    for (const p of await tx.select({ id: schema.person.id, name: schema.person.displayName }).from(schema.person).where(inArray(schema.person.id, [...personIds]))) {
      names.set(p.id, p.name);
    }
  }
  const deals = new Map<string, { title: string; valueCents: number | null; currency: string | null }>();
  if (dealIds.size) {
    for (const d of await tx
      .select({ id: schema.deal.id, title: schema.deal.title, valueCents: schema.deal.valueCents, currency: schema.deal.currency })
      .from(schema.deal)
      .where(inArray(schema.deal.id, [...dealIds]))) {
      deals.set(d.id, d);
    }
  }
  const campaigns = new Map<string, string>();
  if (campaignIds.size) {
    for (const c of await tx.select({ id: schema.campaign.id, name: schema.campaign.name }).from(schema.campaign).where(inArray(schema.campaign.id, [...campaignIds]))) {
      campaigns.set(c.id, c.name);
    }
  }

  const items = rows.map((r): ActivityItem => {
    const p = r.payload ?? {};
    const at = (r.at instanceof Date ? r.at : new Date(r.at)).toISOString();
    const pid = uuid(p.personId);
    const person = pid ? { id: pid, name: o.access.names ? (names.get(pid) ?? null) : null } : null;
    const who = person?.name ?? null;
    const base = { id: r.id, at, count: r.n, person };
    switch (r.type) {
      case 'messages_sent': {
        const cname = r.campaign_id ? (campaigns.get(r.campaign_id) ?? 'a deleted campaign') : null;
        return {
          ...base,
          person: null,
          kind: 'messages_sent',
          label: `${plural(r.n, 'message', 'messages')} sent${cname ? `: ${cname}` : ''}`,
          record: r.campaign_id ? { type: 'campaign', id: r.campaign_id } : null,
        };
      }
      case BOOKED_EVENT: {
        const bid = uuid(p.bookingId);
        return { ...base, kind: 'meeting', label: who ? `Meeting booked with ${who}` : 'Meeting booked', record: bid ? { type: 'booking', id: bid } : null };
      }
      case WON_EVENT: {
        const did = uuid(p.dealId);
        const d = did ? deals.get(did) : undefined;
        return { ...base, kind: 'deal_won', label: d ? `Deal won: ${d.title}` : 'Deal won', record: did ? { type: 'deal', id: did } : null };
      }
      case RUN_FINISHED: {
        const kind = str(p.kind) ?? 'run';
        const state = str(p.state) ?? 'succeeded';
        const found = num(p.found);
        const noun = RUN_NOUN[kind] ?? 'Run';
        const tail = state === 'succeeded' && found !== null ? `: ${plural(found, 'result', 'results')}` : '';
        const runId = str(p.runId);
        const toolId = str(p.toolId);
        return {
          ...base,
          person: null,
          kind: 'run',
          state,
          label: `${noun} ${RUN_STATE[state] ?? state}${tail}`,
          record: runId ? { type: 'run', id: runId, ...(toolId ? { toolId } : {}) } : null,
        };
      }
      case CAMPAIGN_LAUNCH_FINISHED: {
        const cid = uuid(p.campaignId);
        const cname = cid ? (campaigns.get(cid) ?? 'a deleted campaign') : 'a campaign';
        const lid = uuid(p.launchId);
        return {
          ...base,
          person: null,
          kind: 'launch',
          label: `Launch finished: ${cname}, ${num(p.sent) ?? 0} sent, ${num(p.failed) ?? 0} failed, ${num(p.skipped) ?? 0} skipped`,
          record: lid ? { type: 'launch', id: lid } : null,
        };
      }
      case IMPORT_COMPLETED: {
        const created = num(p.created);
        const jid = uuid(p.importJobId);
        return {
          ...base,
          person: null,
          kind: 'import',
          label: created !== null ? `Import finished: ${plural(created, 'person', 'people')} added` : 'Import finished',
          record: jid ? { type: 'import', id: jid } : null,
        };
      }
      case OPERATOR_KEY_CREATED: {
        const name = str(p.name);
        return { ...base, person: null, kind: 'operator_key', label: name ? `Operator key created: ${name}` : 'Operator key created', record: null };
      }
      default: {
        const channel = r.type === 'reply.received' ? 'email' : r.type.startsWith('whatsapp') ? 'whatsapp' : 'telegram';
        const conv = uuid(p.conversationId);
        return { ...base, kind: 'reply', channel, label: who ? `Reply from ${who}` : 'Reply received', record: conv ? { type: 'conversation', id: conv } : null };
      }
    }
  });
  return { items, nextOffset: more ? o.offset + o.limit : null };
}
