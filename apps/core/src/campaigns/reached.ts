// Who a campaign has already written to, or may have: nobody gets the same message twice.
// `approveLaunch` is the guard that counts; `createLaunch` and `reviewLaunch` ask first, so that the number a
// person approves is right, and `outreach/hand.ts` asks before it gives a text to send by hand.
//
// When it is not certain that a message stayed here, it counts as sent: never twice wins over sent for sure.
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import { HAND_EVENTS } from '../outreach/hand.js';
import { DELEGATED_PROVIDER } from '../sequence/delegate.js';
import { isMark, isMarkOf } from '../sequence/handover.js';
import type { Campaign } from './campaigns.js';

/** `already_enrolled`: the campaign writes to them now. `already_written`: they got the message, or may have. */
export const REACHED_REASONS = ['already_enrolled', 'already_written'] as const;
export type ReachedReason = (typeof REACHED_REASONS)[number];

const CHUNK = 1000;

/**
 * The dispatch `d` left, may have left or still can. Not so: `failed`, `voided`, and `cancelled` before the first
 * attempt from our own mailbox. A cancelled one a sequencing tool already had may have gone out there.
 */
const mayArrive = (d: SQL): SQL =>
  sql`(${d}.state not in ('failed', 'voided') and not (${d}.state = 'cancelled' and ${d}.attempts = 0 and ${d}.provider <> ${DELEGATED_PROVIDER}))`;

/** `who(asked, id)`: each person asked about, with everybody merged into them. A merge leaves dispatches and events under the old id. */
const who = (personIds: readonly string[]): SQL => sql`
  who(asked, id) as (
    select x::uuid, x::uuid from jsonb_array_elements_text(${JSON.stringify(personIds)}::jsonb) x
    union
    select w.asked, r.from_id from who w join entity_redirect r on r.entity_type = 'person' and r.to_id = w.id and r.undone_at is null
  )`;

/**
 * `marks(asked, person_id, launch_id, campaign_id, stopped, gone)`, after `who`: launches that handed them to a
 * sequencing tool without core learning what became of it (`sequence/handover.ts`). `except` is the launch that asks.
 * `gone`: the launch was rolled back with the hand-over (or is another approval under way), so its campaign and texts
 * are not known, and until the tool has stopped it counts for every campaign. One lookup in the primary key per person
 * and tool, as in `launchMarks`, and only for tools that have marks: such a launch no longer names its tool.
 */
const marks = (except: string | null): SQL => sql`
  marks as (
    select w.asked, w.id as person_id, l.id as launch_id, l.campaign_id, k.value ? 'stoppedAt' as stopped,
           l.id is null and not (k.value ? 'stoppedAt') as gone
      from who w
      cross join (
        select x.id from (
          select s->>'toolId' as id from campaign_launch, jsonb_array_elements(senders) s where s->>'via' = 'tool'
          union select tool_id from tool_install) x
         where exists (select 1 from tool_kv where tool_id = x.id and ${isMark(sql`key`)})) t
      cross join lateral (select value from tool_kv where tool_id = t.id and ${isMarkOf(sql`key`, sql`w.id::text`)} offset 0) k
      left join campaign_launch l on l.id::text = k.value->>'launchId'
     where k.value->>'launchId' is distinct from ${except}::text
  )`;

const handTypes = () => sql.join(Object.values(HAND_EVENTS).map((t) => sql`${t}`), sql`, `);

/**
 * Those of `personIds` this campaign must leave out, each with the reason. A live enrollment always counts, and so does
 * a hand-over to a sequencing tool whose answer was lost, by this campaign, with one of these texts or by a launch
 * that is gone, until the tool has stopped. `launchId` is the launch that asks: its own hand-over does not count. The
 * rest counts only while the campaign's `reentry` is `never`:
 * - a message of this campaign (any version) may have reached them, or their ended enrollment got past its first
 *   message or left through a reply, a goal, a bounce or an unsubscribe;
 * - they were written to by hand with this campaign, or with one whose first email has the same text. An entry that
 *   names no campaign counts for the newest one of that moment: the one `handMessage` takes the text from;
 * - `contentHashes` (person id to the hashes of the messages about to go out): the same text went to them from any
 *   campaign, or a launch that is under way will send it;
 * - such a lost hand-over, once the tool has stopped: the first message may have gone out.
 */
export async function alreadyReached(
  tx: Tx,
  campaign: Pick<Campaign, 'id' | 'reentry'>,
  personIds: readonly string[],
  contentHashes: ReadonlyMap<string, readonly string[]> = new Map(),
  launchId: string | null = null,
): Promise<Map<string, ReachedReason>> {
  const out = new Map<string, ReachedReason>();
  for (let i = 0; i < personIds.length; i += CHUNK) {
    const ids = personIds.slice(i, i + CHUNK);
    const texts = ids.flatMap((person) => (contentHashes.get(person) ?? []).map((hash) => ({ person, hash })));
    const written = sql`
      union all
      select m.asked, false from mine m
       where m.state like 'exited%'
          or (not m.live and m.step_position > (select min(s.position) from campaign_step s
                where s.campaign_id = ${campaign.id}::uuid and s.campaign_version = m.campaign_version and s.kind <> 'wait'))
      union all
      select m.asked, false from mine m join dispatch d on d.enrollment_id = m.id where ${mayArrive(sql`d`)}
      union all
      select h.asked, false from handed h where h.stopped
      union all
      select h.asked, false from by_hand h
       where h.campaign_id = ${campaign.id}
          or exists (
            select 1 from campaign_step a join campaign_step b on a.subject_template = b.subject_template and a.body_template = b.body_template
             where a.kind = 'email' and b.kind = 'email' and a.campaign_id::text = h.campaign_id
               and a.position = (select min(f.position) from campaign_step f where f.campaign_id = a.campaign_id and f.campaign_version = a.campaign_version and f.kind = 'email')
               and b.campaign_id = ${campaign.id}::uuid and b.campaign_version = (select greatest(c.version, 1) from campaign c where c.id = ${campaign.id}::uuid))
      union all
      select w.asked, false from who w join texts t on t.person = w.asked join dispatch d on d.person_id = w.id and d.content_hash = t.hash
       where ${mayArrive(sql`d`)}
      union all
      select w.asked, false from who w join texts t on t.person = w.asked
        join enrollment e on e.person_id = w.id and e.state in ('active', 'paused')
        join who p on p.asked = w.asked
        join campaign_launch_message m on m.launch_id = e.launch_id and m.person_id = p.id and m.state = 'ready' and m.content_hash = t.hash`;
    const res = await tx.execute<{ person_id: string; live: boolean }>(sql`
      with recursive ${who(ids)},
      texts as (select * from jsonb_to_recordset(${JSON.stringify(texts)}::jsonb) as t(person uuid, hash text)),
      mine as (
        select w.asked, e.id, e.state, e.step_position, e.campaign_version, e.state in ('active', 'paused') as live
          from who w join enrollment e on e.person_id = w.id and e.campaign_id = ${campaign.id}::uuid
      ),
      ${marks(launchId)},
      handed as (
        select k.asked, k.stopped from marks k
         where k.campaign_id = ${campaign.id}::uuid or k.gone
            or exists (select 1 from texts t join campaign_launch_message m on m.content_hash = t.hash
                        where t.person = k.asked and m.launch_id = k.launch_id and m.person_id = k.person_id)
      ),
      by_hand as (
        select w.asked, coalesce(ev.payload->>'campaignId', (
                 select c.id::text from campaign c
                  where c.created_at <= ev.occurred_at and exists (select 1 from campaign_step s where s.campaign_id = c.id and s.kind = 'email')
                  order by c.created_at desc, c.id desc limit 1)) as campaign_id
          from who w join event ev on ev.person_id = w.id and ev.type in (${handTypes()})
      )
      select r.asked as person_id, bool_or(r.live) as live from (
        select m.asked, true as live from mine m where m.live
        union all
        select h.asked, true from handed h where not h.stopped
        ${campaign.reentry === 'never' ? written : sql``}
      ) r group by r.asked`);
    for (const r of res.rows) out.set(r.person_id, r.live ? 'already_enrolled' : 'already_written');
  }
  return out;
}

/**
 * Whether a message of this campaign, or the text with this hash from anywhere, went out from here to the person or
 * may have (`sent`; a hand-over whose answer was lost is one), or still will (`queued`). What was sent by hand does
 * not count.
 */
export async function wroteFromHere(tx: Tx, campaignId: string, personId: string, contentHash: string): Promise<'sent' | 'queued' | null> {
  const res = await tx.execute<{ sent: boolean | null }>(sql`
    with recursive ${who([personId])}, ${marks(null)}
    select bool_or(r.sent) as sent from (
      select not (d.state in ('pending_approval', 'approved') and d.attempts = 0) as sent
        from who w join dispatch d on d.person_id = w.id left join enrollment e on e.id = d.enrollment_id
       where ${mayArrive(sql`d`)} and (e.campaign_id = ${campaignId}::uuid or d.content_hash = ${contentHash})
      union all
      select false from who w join enrollment e on e.person_id = w.id and e.campaign_id = ${campaignId}::uuid and e.state = 'active'
      union all
      select true from marks k
       where k.campaign_id = ${campaignId}::uuid or k.gone
          or exists (select 1 from campaign_launch_message m where m.launch_id = k.launch_id and m.person_id = k.person_id and m.content_hash = ${contentHash})
    ) r`);
  const sent = res.rows[0]?.sent ?? null;
  return sent === null ? null : sent ? 'sent' : 'queued';
}
