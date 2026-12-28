// Writing by hand: the user copies the message and sends it from their own mail program.
// ZTR sends nothing, so there is no dispatch, no mailbox cap and no permission record. What happened is
// kept as events only: `people/timeline.ts` gives them titles, `people/stage.ts` reads them.
import { and, asc, desc, eq, inArray, isNull, lte, notExists, sql } from 'drizzle-orm';
import { ZtrError, type ActionCtx, type Principal } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { loadStepVars, stopOutreachFor } from '../campaigns/enrollment.js';
import { wroteFromHere } from '../campaigns/reached.js';
import { fillTemplates, type TemplateVar } from '../campaigns/render.js';
import { contentHash } from '../dispatch/create.js';
import { GATE_REASONS } from '../gate/reasons.js';
import { displayFields } from '../people/assertions.js';
import { doNotContactReason } from '../people/next-action.js';
import { resolveEntityId } from '../people/people.js';

export type HandOutcome = 'sent' | 'replied' | 'no_reply';

/** The event each outcome is kept as. */
export const HAND_EVENTS: Readonly<Record<HandOutcome, string>> = {
  sent: 'outreach.hand_sent',
  replied: 'outreach.hand_replied',
  no_reply: 'outreach.hand_no_reply',
};
const HAND_TYPES = Object.values(HAND_EVENTS);

/** Days after a hand-sent message before it is fair to ask whether the person answered. */
export const HAND_WAIT_DAYS = 3;

export type HandMessage = { allowed: true; text: string; subject?: string } | { allowed: false; plain: string };

const no = (plain: string): HandMessage => ({ allowed: false, plain });

const MISSING_PLAIN: Record<TemplateVar, string> = {
  first_name: "This message uses the person's first name, which is not in Contacts yet. Add it there, then ask again.",
  company: "This message uses the name of the person's company, which is not in Contacts yet. Add it there, then ask again.",
  sender_name: 'This message uses your name, which is not known here yet. Take it out of the message, then ask again.',
};

/** The person row behind `id`, merges followed. */
async function livePerson(tx: Tx, id: string): Promise<{ id: string; erasedAt: Date | null }> {
  const resolved = await resolveEntityId(tx, 'person', id);
  const [row] = await tx.select({ id: schema.person.id, erasedAt: schema.person.erasedAt }).from(schema.person).where(eq(schema.person.id, resolved)).limit(1);
  if (!row) throw new ZtrError('not_found', `person "${id}" not found`);
  return row;
}

async function assertCampaign(tx: Tx, id: string): Promise<void> {
  const [row] = await tx.select({ id: schema.campaign.id }).from(schema.campaign).where(eq(schema.campaign.id, id)).limit(1);
  if (!row) throw new ZtrError('not_found', `campaign "${id}" not found`);
}

/** The first email of `campaignId`, or of the newest draft or live campaign that has one. */
async function firstEmail(tx: Tx, campaignId: string | undefined): Promise<{ campaignId: string; subjectTemplate: string | null; bodyTemplate: string | null } | null> {
  const c = schema.campaign;
  const s = schema.campaignStep;
  // The live steps; a campaign that was never activated has version 0 and its drafted steps at 1.
  const emailOfCampaign = and(eq(s.campaignId, c.id), eq(s.campaignVersion, sql`greatest(${c.version}, 1)`), eq(s.kind, 'email'));
  const [row] = await tx
    .select({ campaignId: c.id, subjectTemplate: s.subjectTemplate, bodyTemplate: s.bodyTemplate })
    .from(c)
    .innerJoin(s, emailOfCampaign)
    .where(campaignId ? eq(c.id, campaignId) : inArray(c.status, ['draft', 'active']))
    .orderBy(desc(c.createdAt), desc(c.id), asc(s.position))
    .limit(1);
  return row ?? null;
}

/** The name of whoever writes: the signed-in user, or the workspace owner for a key without one. */
async function writerName(tx: Tx, principal: Principal): Promise<string | null> {
  const u = schema.user;
  const m = schema.member;
  const [row] = principal.userId
    ? await tx.select({ name: u.name }).from(u).where(eq(u.id, principal.userId)).limit(1)
    : await tx
        .select({ name: u.name })
        .from(u)
        .innerJoin(m, eq(m.userId, u.id))
        .where(and(eq(m.organizationId, principal.workspaceId), eq(m.role, 'owner')))
        .orderBy(asc(m.createdAt))
        .limit(1);
  return row?.name.trim() || null;
}

/**
 * The first email of a campaign, filled in for one person. Do-not-contact always blocks it; the rules of
 * a country do not, because the user writes one message themselves. A value that is missing gives no
 * text and says which one, so nobody sends a message with a gap in it. No text either when this app sent the
 * message itself, may have, or is about to: the person would get it twice. What was sent by hand does not
 * count, so a second message after no answer stays possible.
 */
export async function handMessage(
  ctx: Pick<ActionCtx, 'tx' | 'principal'>,
  input: { personId: string; campaignId?: string | undefined },
): Promise<HandMessage> {
  const { tx } = ctx;
  const person = await livePerson(tx, input.personId);
  if (input.campaignId) await assertCampaign(tx, input.campaignId);
  if (person.id !== input.personId.toLowerCase()) {
    return no('This contact was merged into another one. Look the person up in Contacts and use the contact that was kept.');
  }
  if (person.erasedAt) return no(GATE_REASONS.erased.plain);
  if ((await doNotContactReason(tx, person.id)) !== null) {
    return no('This person is on your do-not-contact list, so leave them out and write to someone else.');
  }

  const step = await firstEmail(tx, input.campaignId);
  if (!step) {
    return no(
      input.campaignId
        ? 'This campaign has no email in it yet. Write its first email, then ask again.'
        : 'There is no campaign with a first email yet. Write one first, then ask again.',
    );
  }
  const vars = await loadStepVars(tx, person.id, null);
  const name = await writerName(tx, ctx.principal);
  if (name) vars.sender_name = name;
  const out = fillTemplates(step, vars);
  if (out.missing.length > 0) return no(MISSING_PLAIN[out.missing[0]!]);
  const wrote = await wroteFromHere(tx, step.campaignId, person.id, contentHash({ subject: out.subject, text: out.text }));
  if (wrote === 'sent') return no('This person already got this message from here, or may have got it, so do not send it again. Write them a different message instead.');
  if (wrote === 'queued') return no('This message is already on its way to this person from here, so do not send it yourself too.');
  return { allowed: true, text: out.text, ...(out.subject.trim() ? { subject: out.subject } : {}) };
}

/**
 * Adds "written to by hand" (or its outcome) to a person's history. The same call again adds nothing,
 * unless another outcome was recorded in between: sent, no answer, sent is a second message. `replied`
 * stops every campaign that still writes to the person, as a reply in the inbox does.
 */
export async function recordHandSent(
  ctx: Pick<ActionCtx, 'tx' | 'emit' | 'principal' | 'workspaceId'>,
  input: { personId: string; campaignId?: string | undefined; outcome?: HandOutcome | undefined },
): Promise<{ recorded: boolean }> {
  const { tx } = ctx;
  const person = await livePerson(tx, input.personId);
  if (person.erasedAt) throw new ZtrError('conflict', GATE_REASONS.erased.plain, { reason: 'erased' });
  if (input.campaignId) await assertCampaign(tx, input.campaignId);
  const outcome = input.outcome ?? 'sent';
  const campaignId = input.campaignId?.toLowerCase() ?? null;

  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`hand-person:${person.id}`}, 0))`);
  // Before the check below: said again, it also stops a campaign that started in between.
  if (outcome === 'replied') {
    await stopOutreachFor(tx, person.id, 'reply', { actor: ctx.principal.id, workspaceId: ctx.workspaceId, evidence: { event: HAND_EVENTS.replied } });
  }
  const e = schema.event;
  const rows = await tx
    .select({ type: e.type, campaignId: sql<string | null>`${e.payload}->>'campaignId'` })
    .from(e)
    .where(and(eq(e.personId, person.id), inArray(e.type, HAND_TYPES)))
    .orderBy(desc(e.occurredAt), desc(e.id));
  for (const r of rows) {
    if (r.type !== HAND_EVENTS[outcome]) break;
    if (r.campaignId === campaignId) return { recorded: false };
  }
  await ctx.emit(HAND_EVENTS[outcome], { personId: person.id, ...(campaignId ? { campaignId } : {}) });
  return { recorded: true };
}

export interface AwaitingAnswer {
  personId: string;
  /** From Contacts, so text from outside; null when unknown. */
  firstName: string | null;
  campaignId: string | null;
  sentAt: Date;
}

/**
 * People whose latest hand entry is a message sent at least `days` days ago, with no outcome and no
 * reply in the inbox since: for the question "Did Anna answer?". The longest wait comes first. Erased
 * and merged-away people are left out.
 */
export async function peopleAwaitingAnswer(tx: Tx, o: { now: Date; days?: number; limit?: number }): Promise<AwaitingAnswer[]> {
  const e = schema.event;
  const p = schema.person;
  const cv = schema.conversation;
  const m = schema.message;
  const r = schema.entityRedirect;
  const before = new Date(o.now.getTime() - (o.days ?? HAND_WAIT_DAYS) * 86_400_000);
  const latest = tx
    .selectDistinctOn([e.personId], {
      personId: e.personId,
      type: e.type,
      campaignId: sql<string | null>`${e.payload}->>'campaignId'`.as('campaign_id'),
      sentAt: e.occurredAt,
    })
    .from(e)
    .where(inArray(e.type, HAND_TYPES))
    .orderBy(e.personId, desc(e.occurredAt), desc(e.id))
    .as('latest');
  const rows = await tx
    .select({ personId: p.id, campaignId: latest.campaignId, sentAt: latest.sentAt })
    .from(latest)
    .innerJoin(p, eq(p.id, latest.personId))
    .where(
      and(
        eq(latest.type, HAND_EVENTS.sent),
        lte(latest.sentAt, before),
        isNull(p.erasedAt),
        notExists(tx.select({ one: sql`1` }).from(r).where(and(eq(r.entityType, 'person'), eq(r.fromId, p.id), isNull(r.undoneAt)))),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(m)
            .innerJoin(cv, eq(cv.id, m.conversationId))
            .where(and(eq(cv.personId, p.id), eq(m.direction, 'in'), sql`coalesce(${m.receivedAt}, ${m.createdAt}) >= ${latest.sentAt}`)),
        ),
      ),
    )
    .orderBy(asc(latest.sentAt), asc(p.id))
    .limit(o.limit ?? 20);
  const out: AwaitingAnswer[] = [];
  for (const row of rows) {
    const first = (await displayFields(tx, 'person', row.personId)).first_name?.value;
    out.push({ ...row, firstName: typeof first === 'string' && first.trim() ? first.trim() : null });
  }
  return out;
}
