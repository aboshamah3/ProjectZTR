import { sql, type SQL } from 'drizzle-orm';
import { STAGES, ZtrError, type Stage } from '@ztr/sdk';
import type { Tx } from '@ztr/db';
import { isUuid } from './people.js';

export const MAX_STAGE_IDS = 500;

/** Dispatch states in which the message left (or was handed to an external sequencer). */
const SENT_DISPATCH = sql`('accepted', 'delivered', 'bounced', 'delegated')`;

/** A tool event names its person in `payload.personId`; a core event may use the entity columns. */
const eventFor = (alias: string) =>
  sql.raw(`(${alias}.payload->>'personId' = p.id::text or (${alias}.entity_type = 'person' and ${alias}.entity_id = p.id::text))`);

/**
 * The stage of the person row aliased `p` in the enclosing query, as one scalar SQL expression
 * (the rules of `stagesOf`). `people.list` filters on it; `stagesOf` selects it.
 */
export function stageOfPersonSql(): SQL {
  return sql`(
    select
      case
        when won.hit then 'won'
        when booked.hit then 'booked'
        when replied.hit then 'replied'
        when outreach.hit then 'in_outreach'
        when ready.hit then 'ready'
        else 'found'
      end
    from (select 1) as one
    cross join lateral (
      select exists (
        select 1 from deal d join pipeline_stage st on st.id = d.stage_id
        where d.person_id = p.id and st.kind = 'won'
      ) as hit
    ) won
    cross join lateral (
      select exists (
        select 1 from event b
        where b.type = 'booking.booked' and ${eventFor('b')}
          and not exists (
            select 1 from event c
            where c.type = 'booking.cancelled'
              and c.payload->>'bookingId' = b.payload->>'bookingId'
              and c.occurred_at >= b.occurred_at
          )
      ) as hit
    ) booked
    cross join lateral (
      select (
        exists (
          select 1 from message m join conversation cv on cv.id = m.conversation_id
          where cv.person_id = p.id and m.direction = 'in'
        )
        or exists (
          select 1 from event r
          where r.type in ('whatsapp.message.received', 'telegram.message.received') and ${eventFor('r')}
        )
        or exists (select 1 from event hr where hr.type = 'outreach.hand_replied' and hr.person_id = p.id)
      ) as hit
    ) replied
    cross join lateral (
      select (
        exists (select 1 from enrollment en where en.person_id = p.id and en.state in ('active', 'paused'))
        or exists (select 1 from dispatch dp where dp.person_id = p.id and dp.state in ${SENT_DISPATCH})
        or exists (select 1 from event hs where hs.type in ('outreach.hand_sent', 'outreach.hand_no_reply') and hs.person_id = p.id)
      ) as hit
    ) outreach
    cross join lateral (
      select exists (
        select 1 from contact_point cp
        where cp.person_id = p.id
          and ((cp.kind = 'email' and cp.verification_state <> 'invalid') or cp.kind = 'phone')
      ) as hit
    ) ready
  )`;
}

/**
 * The stage of each person, in ONE statement (a lateral subquery per rule), furthest wins:
 * - won: a deal for the person in a stage of kind `won`
 * - booked: a `booking.booked` event for the person with no later `booking.cancelled` of the same
 *   `bookingId` (cancellations written before the booking tool sent `bookingId` match nothing)
 * - replied: an inbound message in a conversation of the person, a WhatsApp/Telegram received event, or an
 *   answer recorded to a message sent by hand
 * - in_outreach: an enrollment `active`/`paused`, a dispatch in a sent state, or a message sent by hand
 * - ready: an email contact point not `invalid`, or a phone
 * - found: otherwise
 * A lost deal never yields Won and never hides Replied. Runs under the caller's workspace (RLS).
 * IDs that are not a person of this workspace are left out of the map.
 */
export async function stagesOf(tx: Tx, personIds: string[]): Promise<Map<string, Stage>> {
  if (personIds.length > MAX_STAGE_IDS) {
    throw new ZtrError('invalid_input', `at most ${MAX_STAGE_IDS} person ids`, { fields: ['personIds'] });
  }
  const ids = [...new Set(personIds.filter(isUuid).map((id) => id.toLowerCase()))];
  const out = new Map<string, Stage>();
  if (ids.length === 0) return out;
  const res = await tx.execute<{ id: string; stage: Stage }>(sql`
    select p.id, ${stageOfPersonSql()} as stage
    from person p
    where p.id = any(${`{${ids.join(',')}}`}::uuid[])
  `);
  for (const r of res.rows) if ((STAGES as readonly string[]).includes(r.stage)) out.set(r.id, r.stage);
  return out;
}
