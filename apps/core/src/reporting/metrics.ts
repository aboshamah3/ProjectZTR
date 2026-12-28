// The Dashboard's numbers, aggregated in SQL over the core event log. Every statement runs on the
// action's ztr_app transaction (RLS scopes it to the workspace) and also filters `workspace_id`, so
// the event indexes (`event_ws_type_idx`, `event_ws_person_idx`) are used.
//
// Metric definitions (docs/mcp.md, "The Dashboard read"). The event types are the analytics tool's
// (tools/analytics/src/repo.ts STAGE_EVENTS; keep the two in step), plus the
// WhatsApp and Telegram inbound events that the person stage rule (people/stage.ts) already counts
// as replies:
//   contacted  distinct people with a `dispatch.accepted` event in the range. Only an accepted
//              message emits it: drafts, approvals waiting, failures, cancels and held messages
//              never do; one person messaged twice counts once.
//   replied    distinct people with a reply event in the range (`reply.received`, emitted for a
//              human reply only: out-of-office, bounces and replies waiting for manual matching
//              are not, until a person resolves the match), or a WhatsApp/Telegram inbound
//              message. The message it answers may be older than the range.
//   meetings   distinct bookings (`payload.bookingId`) with a `booking.booked` event in the range;
//              a retried event for the same booking counts once. A booking with a
//              `booking.cancelled` event at or after it does not count (the person stage rule; a
//              rescheduled meeting is a cancel and a new booking, so it counts once).
//   won        distinct deals (`payload.dealId`) with a `deal.won` event in the range. A deal won
//              again after being reopened counts once per range; a later reopen does not take back
//              a win (history is never rebuilt from today's stage).
//   wonValue   the won deals' current `value_cents`, summed per currency, never across currencies;
//              a deal with no amount is counted in `wonWithoutValue`, not as zero.
// Buckets count the same things per bucket (distinct within the bucket); a booking or a deal sits
// in the bucket of its first event in the range, so bucket wins and meetings add up to the totals.
// People counts per bucket do not add up to the range total (a person contacted on two days is one
// person in the range and one on each day).
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import type { Granularity, ResolvedRange } from './range.js';

export const CONTACT_EVENTS = ['dispatch.accepted'] as const;
export const REPLY_EVENTS = ['reply.received', 'whatsapp.message.received', 'telegram.message.received'] as const;
export const BOOKED_EVENT = 'booking.booked';
export const CANCELLED_EVENT = 'booking.cancelled';
export const WON_EVENT = 'deal.won';

const UUID_PATTERN = `'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`;
const list = (xs: readonly string[]) => sql.join(xs.map((x) => sql`${x}`), sql`, `);
/** A payload field as a uuid, or null when it is not a well-formed one (CASE keeps the cast safe). */
const uuidOf = (field: string, alias = 'e') =>
  sql.raw(`case when ${alias}.payload->>'${field}' ~ ${UUID_PATTERN} then (${alias}.payload->>'${field}')::uuid end`);

function bucketExpr(g: Granularity, from: string, tz: string): SQL {
  const local = sql`(e.occurred_at at time zone ${tz})`;
  if (g === 'day') return sql`(${local})::date`;
  return sql`greatest(date_trunc(${g}, ${local})::date, ${from}::date)`;
}

/**
 * The range's base CTEs: `ev` (every metric event in the range, with its bucket), then `contact`,
 * `reply`, `booking` and `won`, one row per counted thing. Callers append their own select.
 */
export function baseCtes(ws: string, r: ResolvedRange): SQL {
  const types = [...CONTACT_EVENTS, ...REPLY_EVENTS, BOOKED_EVENT, WON_EVENT];
  return sql`
    bounds as (
      select (${r.from}::date)::timestamp at time zone ${r.timezone} as since,
             ((${r.to}::date + 1))::timestamp at time zone ${r.timezone} as until
    ),
    ev as (
      select e.type, e.occurred_at as at, ${bucketExpr(r.granularity, r.from, r.timezone)}::text as b,
        ${uuidOf('personId')} as pid, ${uuidOf('bookingId')} as bid, ${uuidOf('dealId')} as did,
        ${uuidOf('enrollmentId')} as eid
      from event e, bounds
      where e.workspace_id = ${ws} and e.occurred_at >= bounds.since and e.occurred_at < bounds.until
        and e.type in (${list(types)})
    ),
    contact as (
      select pid, eid, b, at from ev where type in (${list(CONTACT_EVENTS)}) and pid is not null
    ),
    reply as (
      select pid, b, at from ev where type in (${list(REPLY_EVENTS)}) and pid is not null
    ),
    booking as (
      select ev.bid as k, (array_agg(ev.pid order by ev.at))[1] as pid, min(ev.at) as at, (array_agg(ev.b order by ev.at))[1] as b
      from ev
      where ev.type = ${BOOKED_EVENT} and ev.bid is not null
        and not exists (
          select 1 from event c
          where c.workspace_id = ${ws} and c.type = ${CANCELLED_EVENT}
            and c.payload->>'bookingId' = ev.bid::text and c.occurred_at >= ev.at
        )
      group by ev.bid
    ),
    won as (
      select ev.did as k, (array_agg(ev.pid order by ev.at))[1] as pid, min(ev.at) as at, (array_agg(ev.b order by ev.at))[1] as b
      from ev where ev.type = ${WON_EVENT} and ev.did is not null
      group by ev.did
    )`;
}

export type MetricName = 'contacted' | 'replied' | 'meetings' | 'won';
export interface Counts {
  contacted: number;
  replied: number;
  meetings: number;
  won: number;
}
const zero = (): Counts => ({ contacted: 0, replied: 0, meetings: 0, won: 0 });

/** Range totals and per-bucket counts (bucket key: its start date). */
export async function totalsAndBuckets(tx: Tx, ws: string, r: ResolvedRange): Promise<{ totals: Counts; buckets: Map<string, Counts> }> {
  const res = await tx.execute<{ m: MetricName; b: string | null; n: number }>(sql`
    with ${baseCtes(ws, r)},
    rows as (
      select 'contacted' as m, b, pid::text as k from contact
      union all select 'replied', b, pid::text from reply
      union all select 'meetings', b, k::text from booking
      union all select 'won', b, k::text from won
    )
    select m, b, count(distinct k)::int as n from rows group by grouping sets ((m), (m, b))`);
  const totals = zero();
  const buckets = new Map<string, Counts>();
  for (const row of res.rows) {
    if (row.b === null) totals[row.m] = row.n;
    else {
      const c = buckets.get(row.b) ?? zero();
      c[row.m] = row.n;
      buckets.set(row.b, c);
    }
  }
  return { totals, buckets };
}

export interface WonValue {
  /** ISO currency as stored on the deal; null when the deal has an amount but no currency. */
  currency: string | null;
  cents: number;
  deals: number;
}

/** The value of the deals won in the range per currency, and how many won deals have no amount. */
export async function wonValue(tx: Tx, ws: string, r: ResolvedRange): Promise<{ byCurrency: WonValue[]; withoutValue: number }> {
  const res = await tx.execute<{ currency: string | null; cents: string | null; deals: number; missing: number }>(sql`
    with ${baseCtes(ws, r)}
    select d.currency, sum(d.value_cents)::text as cents,
      count(*) filter (where d.value_cents is not null)::int as deals,
      count(*) filter (where d.value_cents is null)::int as missing
    from won w left join deal d on d.id = w.k and d.workspace_id = ${ws}
    group by d.currency order by d.currency nulls last`);
  let withoutValue = 0;
  const byCurrency: WonValue[] = [];
  for (const row of res.rows) {
    withoutValue += row.missing;
    if (row.deals > 0) byCurrency.push({ currency: row.currency, cents: Number(row.cents), deals: row.deals });
  }
  return { byCurrency, withoutValue };
}

export interface GroupRow extends Counts {
  /** Campaign id or source key; null for Unassigned. */
  group: string | null;
  label: string;
  /** Some result in this row is also counted in another row (a person reached by several campaigns). */
  sharedWithOtherRows: boolean;
}

/**
 * Results grouped by campaign or by source (the attribution rule, docs/mcp.md):
 * - by campaign: a contact belongs to the campaign of the accepted message's enrollment. A reply,
 *   meeting or win belongs to every campaign that had an accepted message to that person at or
 *   before it (any time, not only in the range); with none it is Unassigned. A result reached by
 *   several campaigns counts in each, and those rows carry `sharedWithOtherRows`.
 * - by source: everything about a person belongs to the person's source, the analytics tool's rule:
 *   the source record (its tool, else csv/form/manual) behind the person's earliest field
 *   assertion. One source per person, so never shared. No person or no source: Unassigned.
 * A meeting or deal with no person is Unassigned in both.
 */
export async function breakdown(tx: Tx, ws: string, r: ResolvedRange, by: 'campaign' | 'source'): Promise<GroupRow[]> {
  const tail =
    by === 'campaign'
      ? sql`,
    first_reply as (select pid, min(at) as at from reply group by pid),
    outc as (
      select 'replied' as m, pid::text as k, pid, at from first_reply
      union all select 'meetings', k::text, pid, at from booking
      union all select 'won', k::text, pid, at from won
    ),
    touch as (
      select e.person_id as pid, en.campaign_id::text as g, min(e.occurred_at) as first_at
      from event e
      join enrollment en on en.id = ${uuidOf('enrollmentId')}
      where e.workspace_id = ${ws} and e.type in (${list(CONTACT_EVENTS)})
        and e.person_id in (select pid from outc where pid is not null)
      group by 1, 2
    ),
    outc_g as (
      select o.m, o.k, t.g, count(t.g) over (partition by o.m, o.k) as n
      from outc o left join touch t on t.pid = o.pid and t.first_at <= o.at
    ),
    rows as (
      select 'contacted' as m, c.pid::text as k, en.campaign_id::text as g, 1::bigint as n
      from contact c left join enrollment en on en.id = c.eid
      union all select m, k, g, n from outc_g
    ),
    grouped as (
      select g,
        count(distinct k) filter (where m = 'contacted')::int as contacted,
        count(distinct k) filter (where m = 'replied')::int as replied,
        count(distinct k) filter (where m = 'meetings')::int as meetings,
        count(distinct k) filter (where m = 'won')::int as won,
        bool_or(n > 1) as shared
      from rows group by g
    )
    select gr.*, cp.name as label from grouped gr
    left join campaign cp on cp.workspace_id = ${ws} and cp.id::text = gr.g`
      : sql`,
    rows as (
      select 'contacted' as m, pid::text as k, pid from contact
      union all select 'replied', pid::text, pid from reply
      union all select 'meetings', k::text, pid from booking
      union all select 'won', k::text, pid from won
    ),
    people as (select distinct pid from rows where pid is not null),
    src as (
      select p.pid, s.src from people p
      left join lateral (
        select coalesce(sr.tool_id, sr.source) as src
        from field_assertion fa join source_record sr on sr.id = fa.source_record_id
        where fa.workspace_id = ${ws} and fa.entity_type = 'person' and fa.entity_id = p.pid
        order by fa.observed_at asc, fa.id asc limit 1
      ) s on true
    )
    select s.src as g, s.src as label,
      count(distinct k) filter (where m = 'contacted')::int as contacted,
      count(distinct k) filter (where m = 'replied')::int as replied,
      count(distinct k) filter (where m = 'meetings')::int as meetings,
      count(distinct k) filter (where m = 'won')::int as won,
      false as shared
    from rows left join src s on s.pid = rows.pid
    group by s.src`;
  const res = await tx.execute<{ g: string | null; label: string | null; contacted: number; replied: number; meetings: number; won: number; shared: boolean | null }>(
    sql`with ${baseCtes(ws, r)}${tail}`,
  );
  const rows: GroupRow[] = res.rows.map((x) => ({
    group: x.g,
    label: x.g === null ? 'Unassigned' : (x.label ?? (by === 'campaign' ? 'Deleted campaign' : x.g)),
    contacted: x.contacted,
    replied: x.replied,
    meetings: x.meetings,
    won: x.won,
    sharedWithOtherRows: x.shared === true,
  }));
  rows.sort(
    (a, b) =>
      b.contacted - a.contacted || b.replied - a.replied || b.meetings - a.meetings || b.won - a.won || a.label.localeCompare(b.label) || String(a.group).localeCompare(String(b.group)),
  );
  return rows;
}
