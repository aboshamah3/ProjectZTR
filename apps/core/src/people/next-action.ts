// A person's last interaction and the one thing to do next. Reads only.
import { inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Stage } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { CHANNELS, contactMatchesChannel } from '../gate/channels.js';
import { personAliases } from '../permission/ledger.js';
import { canonicalFor, fingerprintFor } from '../permission/suppression.js';
import { fingerprint, workspaceKey } from '../crypto/keys.js';

export const NextAction = z.discriminatedUnion('kind', [
  /** An inbound message is the latest interaction and is unanswered. */
  z.object({ kind: z.literal('reply'), href: z.string() }),
  /** A draft or pending approval exists for this person. */
  z.object({ kind: z.literal('review_draft'), href: z.string() }),
  /** A due manual task (LinkedIn) exists. */
  z.object({ kind: z.literal('complete_task'), href: z.string() }),
  /** Stage replied, booking tool active, no booking. */
  z.object({ kind: z.literal('send_booking_link'), href: z.string() }),
  /** Stage booked, payments tool active, an open deal without a paid link. */
  z.object({ kind: z.literal('create_payment_link'), href: z.string() }),
  /** Stage ready, not in outreach. */
  z.object({ kind: z.literal('start_outreach'), href: z.string() }),
  /** Stage found. */
  z.object({ kind: z.literal('find_email'), href: z.string() }),
  /** Do not contact, won, or nothing to do right now. */
  z.object({ kind: z.literal('none'), reason: z.string() }),
]);
export type NextAction = z.infer<typeof NextAction>;

export const LastInteraction = z
  .object({
    at: z.string(),
    direction: z.enum(['in', 'out', 'none']),
    summary: z.string(),
    href: z.string().nullable(),
  })
  .nullable();
export type LastInteraction = z.infer<typeof LastInteraction>;

/**
 * Where a person decides what waits for them: Needs your review on the Dashboard. A link to one item
 * opens that row (`?approval=<approval id>`, `?item=<decision id>`); this is the list itself.
 */
export const APPROVALS_HREF = '/dashboard';
/** Due LinkedIn tasks are review items on the Dashboard too (`?item=task:<taskId>`). */
export const TASKS_HREF = '/dashboard';

/** The person's row on Contacts, opened. */
const personHref = (id: string) => `/contacts?person=${encodeURIComponent(id)}`;
/** One item of Needs your review on the Dashboard (`reply:<conversationId>`, `task:<taskId>`, `held:<dispatchId>`). */
const reviewItemHref = (itemId: string) => `/dashboard?item=${encodeURIComponent(itemId)}`;
const approvalHref = (approvalId: string) => `/dashboard?approval=${encodeURIComponent(approvalId)}`;

/** Dispatch states in which the message left (or was handed to an external sequencer). */
const SENT_DISPATCH = sql`('accepted', 'delivered', 'bounced', 'delegated')`;
/** Drafted messages a person still has to look at. */
const DRAFT_DISPATCH = sql`('pending_approval', 'held_review')`;
/** Inbound messages on tool channels, recorded as events. */
const CHANNEL_RECEIVED = sql`('whatsapp.message.received', 'telegram.message.received')`;
/** Other interactions shown as the last one, with no direction. */
const OTHER_INTERACTIONS: Record<string, string> = {
  'booking.booked': 'Meeting booked',
  'booking.cancelled': 'Meeting cancelled',
  'payments.paid': 'Paid',
  'voice.call.ended': 'Call ended',
  'linkedin_outreach.task_completed': 'LinkedIn task done',
};

/** Suppression reasons in plain words, the strongest first. */
const SUPPRESSION_WORDS: Record<string, string> = {
  complaint: 'marked a message as spam',
  unsubscribe: 'asked not to be contacted',
  erasure: 'data erased',
  manual: 'suppressed by your team',
  bounce: 'email bounced',
};
const SUPPRESSION_ORDER = Object.keys(SUPPRESSION_WORDS);

const idsArray = (ids: string[]) => `{${ids.join(',')}}`;

function snippet(subject: string | null, body: string | null, fallback: string): string {
  const s = (subject ?? '').trim() || (body ?? '').replace(/\s+/g, ' ').trim();
  if (s === '') return fallback;
  return s.length > 140 ? `${s.slice(0, 137)}...` : s;
}

function iso(v: unknown): string {
  return (v instanceof Date ? v : new Date(String(v))).toISOString();
}

/**
 * Why this person must not be contacted, or null. An erased person, a live withdrawal of
 * marketing permission (person-level, no later grant), or a suppression of any of their contact
 * points on any channel. The reason is in plain words.
 */
export async function doNotContactReason(tx: Tx, personId: string): Promise<string | null> {
  const ids = await personAliases(tx, personId);
  const [p] = (
    await tx.execute<{ erased_at: unknown }>(sql`select erased_at from person where id = ${personId}::uuid`)
  ).rows;
  if (p?.erased_at) return 'data erased';

  const points = (
    await tx.execute<{ kind: string; platform: string | null; value_canonical: string }>(sql`
      select kind, platform, value_canonical from contact_point where person_id = any(${idsArray(ids)}::uuid[])
    `)
  ).rows;
  const pairs: { channel: string; fp: Buffer }[] = [];
  for (const cp of points) {
    for (const channel of CHANNELS) {
      if (!contactMatchesChannel(cp, channel)) continue;
      try {
        pairs.push({ channel, fp: await fingerprintFor(tx, channel, cp.value_canonical) });
      } catch {
        // A stored value that does not parse for this channel cannot be suppressed on it.
      }
    }
  }
  if (pairs.length > 0) {
    const t = schema.suppression;
    const match = sql.join(
      pairs.map((x) => sql`(${t.channel} = ${x.channel} and ${t.fingerprint} = ${x.fp})`),
      sql` or `,
    );
    const rows = await tx.select({ reason: t.reason }).from(t).where(match);
    if (rows.length > 0) {
      const reasons = rows.map((r) => r.reason).sort((a, b) => SUPPRESSION_ORDER.indexOf(a) - SUPPRESSION_ORDER.indexOf(b));
      return SUPPRESSION_WORDS[reasons[0]!] ?? reasons[0]!;
    }
  }

  // A person-level withdrawal with no contact point to suppress at the time still counts.
  const [w] = (
    await tx.execute<{ kind: string }>(sql`
      select kind from permission_event
       where person_id = any(${idsArray(ids)}::uuid[]) and purpose = 'marketing' and contact_point_id is null
       order by occurred_at desc, created_at desc limit 1
    `)
  ).rows;
  if (w?.kind === 'withdraw') return SUPPRESSION_WORDS.unsubscribe!;
  return null;
}

type Comm = { at: Date; direction: 'in' | 'out'; summary: string; href: string | null };

/** The latest message to or from the person: email messages, sent dispatches, tool-channel inbound events. */
async function latestComm(tx: Tx, personId: string, ids: string[]): Promise<Comm | null> {
  const arr = idsArray(ids);
  const [m] = (
    await tx.execute<{ at: unknown; direction: 'in' | 'out'; subject: string | null; body: string | null; conversation_id: string }>(sql`
      select coalesce(m.received_at, m.created_at) as at, m.direction, m.subject, m.body_text as body, m.conversation_id
        from message m join conversation cv on cv.id = m.conversation_id
       where cv.person_id = any(${arr}::uuid[])
       order by coalesce(m.received_at, m.created_at) desc, m.created_at desc, (m.direction = 'in') desc limit 1
    `)
  ).rows;
  const [d] = (
    await tx.execute<{ at: unknown; rendered: { subject?: unknown; text?: unknown } | null }>(sql`
      select d.updated_at as at, d.rendered from dispatch d
       where d.person_id = any(${arr}::uuid[]) and d.state in ${SENT_DISPATCH}
         and not exists (select 1 from message mm where mm.dispatch_id = d.id)
       order by d.updated_at desc limit 1
    `)
  ).rows;
  const [e] = (
    await tx.execute<{ at: unknown; type: string }>(sql`
      select occurred_at as at, type from event
       where person_id = any(${arr}::uuid[]) and type in ${CHANNEL_RECEIVED}
       order by occurred_at desc limit 1
    `)
  ).rows;
  const all: Comm[] = [];
  if (m) {
    all.push({
      at: new Date(iso(m.at)),
      direction: m.direction,
      summary: `${m.direction === 'in' ? 'They wrote' : 'You wrote'}: ${snippet(m.subject, m.body, '(no subject)')}`,
      // A reply waits in Needs your review; a message the person sent is on their own row.
      href: m.direction === 'in' ? reviewItemHref(`reply:${m.conversation_id}`) : personHref(personId),
    });
  }
  if (d) {
    const r = d.rendered ?? {};
    const subject = typeof r.subject === 'string' ? r.subject : null;
    const text = typeof r.text === 'string' ? r.text : null;
    all.push({ at: new Date(iso(d.at)), direction: 'out', summary: `You wrote: ${snippet(subject, text, 'message sent')}`, href: personHref(personId) });
  }
  if (e) {
    const channel = e.type.startsWith('whatsapp.') ? 'WhatsApp' : 'Telegram';
    all.push({ at: new Date(iso(e.at)), direction: 'in', summary: `They wrote on ${channel}`, href: APPROVALS_HREF });
  }
  all.sort((a, b) => b.at.getTime() - a.at.getTime());
  return all[0] ?? null;
}

/**
 * The person's last interaction: the latest message either way, or a booking, payment, call or
 * LinkedIn task (direction `none`) when that is newer. Null when there is none.
 */
export async function lastInteractionFor(tx: Tx, personId: string): Promise<LastInteraction> {
  const ids = await personAliases(tx, personId);
  const comm = await latestComm(tx, personId, ids);
  const types = Object.keys(OTHER_INTERACTIONS);
  const [o] = (
    await tx.execute<{ at: unknown; type: string }>(sql`
      select occurred_at as at, type from event
       where person_id = any(${idsArray(ids)}::uuid[]) and type = any(${`{${types.join(',')}}`}::text[])
       order by occurred_at desc limit 1
    `)
  ).rows;
  const other = o ? { at: new Date(iso(o.at)), summary: OTHER_INTERACTIONS[o.type] ?? o.type } : null;
  if (other && (!comm || other.at.getTime() > comm.at.getTime())) {
    return { at: other.at.toISOString(), direction: 'none', summary: other.summary, href: null };
  }
  if (!comm) return null;
  return { at: comm.at.toISOString(), direction: comm.direction, summary: comm.summary, href: comm.href };
}

/**
 * `doNotContactReason` for many people at once (an export): the same rules and words, in a fixed
 * number of queries per call instead of several per person. `personIds` are surviving people;
 * the contact points and withdrawals of people merged into them count too. People with no reason
 * are left out of the map.
 */
export async function doNotContactReasons(tx: Tx, workspaceId: string, personIds: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (personIds.length === 0) return out;
  const ids = idsArray([...personIds]);
  // Each person with every id merged into them (redirect chains, as `personAliases` follows them).
  const aliases = sql`with recursive al(root, id, depth) as (
      select x, x, 0 from unnest(${ids}::uuid[]) x
      union
      select al.root, r.from_id, al.depth + 1 from entity_redirect r join al on r.to_id = al.id
       where r.entity_type = 'person' and r.undone_at is null and al.depth < 16
    )`;
  const erased = await tx.execute<{ id: string }>(sql`select id from person where id = any(${ids}::uuid[]) and erased_at is not null`);
  for (const r of erased.rows) out.set(r.id, 'data erased');

  const points = (
    await tx.execute<{ root: string; kind: string; platform: string | null; value_canonical: string }>(sql`
      ${aliases} select distinct al.root, c.kind, c.platform, c.value_canonical from al join contact_point c on c.person_id = al.id
    `)
  ).rows;
  const key = workspaceKey('suppression', workspaceId);
  const owners = new Map<string, { root: string; channel: string }[]>();
  for (const cp of points) {
    for (const channel of CHANNELS) {
      if (!contactMatchesChannel(cp, channel)) continue;
      let fp: Buffer;
      try {
        fp = fingerprint(key, channel, canonicalFor(channel, cp.value_canonical));
      } catch {
        continue; // A stored value that does not parse for this channel cannot be suppressed on it.
      }
      const k = `${channel}\u0000${fp.toString('hex')}`;
      const list = owners.get(k) ?? [];
      list.push({ root: cp.root, channel });
      owners.set(k, list);
    }
  }
  const best = new Map<string, string>();
  const fps = [...owners.keys()].map((k) => Buffer.from(k.split('\u0000')[1]!, 'hex'));
  for (let i = 0; i < fps.length; i += 1000) {
    const t = schema.suppression;
    const rows = await tx
      .select({ channel: t.channel, fingerprint: t.fingerprint, reason: t.reason })
      .from(t)
      .where(inArray(t.fingerprint, fps.slice(i, i + 1000)));
    for (const r of rows) {
      for (const o of owners.get(`${r.channel}\u0000${Buffer.from(r.fingerprint).toString('hex')}`) ?? []) {
        const cur = best.get(o.root);
        if (cur === undefined || SUPPRESSION_ORDER.indexOf(r.reason) < SUPPRESSION_ORDER.indexOf(cur)) best.set(o.root, r.reason);
      }
    }
  }
  for (const [root, reason] of best) if (!out.has(root)) out.set(root, SUPPRESSION_WORDS[reason] ?? reason);

  // A person-level withdrawal with no contact point to suppress at the time still counts.
  const withdrawn = await tx.execute<{ root: string; kind: string }>(sql`
    ${aliases} select distinct on (al.root) al.root, pe.kind from al join permission_event pe on pe.person_id = al.id
     where pe.purpose = 'marketing' and pe.contact_point_id is null
     order by al.root, pe.occurred_at desc, pe.created_at desc
  `);
  for (const r of withdrawn.rows) if (r.kind === 'withdraw' && !out.has(r.root)) out.set(r.root, SUPPRESSION_WORDS.unsubscribe!);
  return out;
}

/** Why there is nothing to do, by stage, when no kind applies. */
function idleReason(stage: Stage): string {
  switch (stage) {
    case 'won':
      return 'Won';
    case 'booked':
      return 'Meeting booked';
    case 'replied':
      return 'Replied; nothing to do right now';
    case 'in_outreach':
      return 'In outreach; waiting for a reply';
    default:
      return 'Nothing to do right now';
  }
}

/**
 * The one next action for a person, by precedence: reply, review draft, complete task, send booking
 * link, create payment link, start outreach, find email, else `none`. A person who must not be
 * contacted always gets `none` with `Do not contact: <reason>`. `activeTools` are the ids of the
 * workspace's active tools (`tool_install.state = 'active'`).
 */
export async function nextActionFor(
  tx: Tx,
  personId: string,
  stage: Stage,
  activeTools: ReadonlySet<string> | readonly string[],
): Promise<NextAction> {
  const active = activeTools instanceof Set ? (activeTools as ReadonlySet<string>) : new Set(activeTools as readonly string[]);
  const dnc = await doNotContactReason(tx, personId);
  if (dnc !== null) return { kind: 'none', reason: `Do not contact: ${dnc}` };

  const ids = await personAliases(tx, personId);
  const arr = idsArray(ids);

  const comm = await latestComm(tx, personId, ids);
  if (comm?.direction === 'in') return { kind: 'reply', href: comm.href ?? APPROVALS_HREF };

  const [draft] = (
    await tx.execute<{ approval_id: string | null; dispatch_id: string | null; state: string | null }>(sql`
      select * from (
        select d.approval_id::text as approval_id, d.id::text as dispatch_id, d.state from dispatch d
         where d.person_id = any(${arr}::uuid[]) and d.state in ${DRAFT_DISPATCH}
        union all
        select a.id::text, null, null from approval a where a.status = 'pending' and a.input->>'personId' = any(${arr}::text[])
      ) w limit 1
    `)
  ).rows;
  if (draft) {
    const href = draft.approval_id
      ? approvalHref(draft.approval_id)
      : draft.state === 'held_review' && draft.dispatch_id
        ? reviewItemHref(`held:${draft.dispatch_id}`)
        : APPROVALS_HREF;
    return { kind: 'review_draft', href };
  }

  if (active.has('linkedin-outreach')) {
    const [task] = (
      await tx.execute<{ task_id: string | null }>(sql`
        select t.payload->>'taskId' as task_id from event t
           where t.person_id = any(${arr}::uuid[])
             -- A task the tool added, or one a campaign launch step queued through \`task.queue@1\`
             -- (the tool outbox emits no task_added for it); completion is the tool's event either way.
             and t.type in ('linkedin_outreach.task_added', 'campaign_launch.task_queued')
             and (t.payload->>'dueAt' is null or (t.payload->>'dueAt')::timestamptz <= now())
             and not exists (
               select 1 from event c
                where c.type = 'linkedin_outreach.task_completed' and c.payload->>'taskId' = t.payload->>'taskId'
             )
           limit 1`)
    ).rows;
    if (task) return { kind: 'complete_task', href: task.task_id ? reviewItemHref(`task:${task.task_id}`) : TASKS_HREF };
  }

  if (stage === 'replied' && active.has('booking')) {
    // Stage `replied` already means no live booking (a live one makes the stage `booked`).
    // The assistant sends the booking link (`booking.link`); the link opens the person's row.
    return { kind: 'send_booking_link', href: personHref(personId) };
  }

  if (stage === 'booked' && active.has('payments')) {
    const [openUnpaid] = (
      await tx.execute<{ id: string }>(sql`
        select d.id::text as id from deal d join pipeline_stage st on st.id = d.stage_id
           where d.person_id = any(${arr}::uuid[]) and d.closed_at is null and st.kind = 'open'
             and not exists (
               select 1 from event p where p.type = 'payments.paid' and p.payload->>'dealId' = d.id::text
             )
           order by d.created_at desc limit 1`)
    ).rows;
    // The assistant creates the payment link (`payments.create_link`); the link opens the deal.
    if (openUnpaid) return { kind: 'create_payment_link', href: `/deals?deal=${encodeURIComponent(openUnpaid.id)}` };
  }

  if (stage === 'ready') return { kind: 'start_outreach', href: personHref(personId) };
  if (stage === 'found') {
    return { kind: 'find_email', href: active.has('enrichment') ? personHref(personId) : '/settings/tools/enrichment' };
  }
  return { kind: 'none', reason: idleReason(stage) };
}

/** Ids of the workspace's active tools. */
export async function activeToolIds(tx: Tx): Promise<Set<string>> {
  const t = schema.toolInstall;
  const rows = await tx.select({ toolId: t.toolId }).from(t).where(sql`${t.state} = 'active'`);
  return new Set(rows.map((r) => r.toolId));
}
