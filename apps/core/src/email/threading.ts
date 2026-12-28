// Threading of inbound mail.
//
// - `certain`: `In-Reply-To` or any `References` id equals a stored `message.rfc_message_id`
//   (for a delivery report, the Message-ID of the original quoted inside the report counts as a
//   reference).
// - `uncertain`: no header match, but the sender's canonical address belongs to a person with an
//   outbound message in the last 30 days. The caller flags the conversation for review and
//   pauses outreach; it never treats this as a reply.
// - `none`: anything else. Unrelated mail is never copied into the database.
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import type { ParsedMail } from 'mailparser';
import { schema, type Tx } from '@ztr/db';
import { canonicalEmail } from '../people/canonical.js';
import { resolveEntityId } from '../people/people.js';
import { personAliases } from '../permission/ledger.js';
import { reportedMessageIds } from './classify-rules.js';

export type ThreadMatch =
  | { kind: 'certain'; conversationId: string; matchedMessageId: string }
  | { kind: 'uncertain'; personId: string; conversationId: string }
  | { kind: 'none' };

export const UNCERTAIN_WINDOW_MS = 30 * 24 * 3600 * 1000;

const ID_RE = /<[^<>\s]+>/g;

/** Message-ids the mail refers to: In-Reply-To, References, and ids quoted in a delivery report. */
export function referencedIds(mail: ParsedMail): string[] {
  const ids = new Set<string>();
  const add = (v: string | string[] | undefined) => {
    for (const s of Array.isArray(v) ? v : v ? [v] : []) {
      const found = s.match(ID_RE);
      if (found) found.forEach((id) => ids.add(id));
      else if (s.trim()) ids.add(`<${s.trim().replace(/^<|>$/g, '')}>`);
    }
  };
  add(mail.inReplyTo);
  add(mail.references);
  for (const id of reportedMessageIds(mail)) ids.add(id);
  return [...ids];
}

export const senderCanonical = (mail: ParsedMail): string | null => {
  const a = mail.from?.value?.[0]?.address;
  return a ? canonicalEmail(a) : null;
};

export async function matchThread(tx: Tx, mail: ParsedMail, opts: { now?: Date } = {}): Promise<ThreadMatch> {
  const ids = referencedIds(mail);
  if (ids.length > 0) {
    const m = schema.message;
    const [hit] = await tx
      .select({ id: m.id, conversationId: m.conversationId })
      .from(m)
      .where(inArray(m.rfcMessageId, ids))
      .orderBy(desc(m.createdAt))
      .limit(1);
    if (hit) return { kind: 'certain', conversationId: hit.conversationId, matchedMessageId: hit.id };
  }

  const canonical = senderCanonical(mail);
  if (!canonical) return { kind: 'none' };
  const cp = schema.contactPoint;
  const points = await tx
    .select({ personId: cp.personId })
    .from(cp)
    .where(and(eq(cp.kind, 'email'), eq(cp.valueCanonical, canonical)));
  if (points.length === 0) return { kind: 'none' };

  const since = new Date((opts.now ?? new Date()).getTime() - UNCERTAIN_WINDOW_MS);
  const c = schema.conversation;
  const msg = schema.message;
  for (const { personId: raw } of points) {
    const personId = await resolveEntityId(tx, 'person', raw);
    const ids2 = await personAliases(tx, personId);
    const [recent] = await tx
      .select({ id: msg.id })
      .from(msg)
      .innerJoin(c, eq(c.id, msg.conversationId))
      .where(and(inArray(c.personId, ids2), eq(msg.direction, 'out'), gte(msg.createdAt, since)))
      .limit(1);
    if (!recent) continue;
    const [latest] = await tx
      .select({ id: c.id })
      .from(c)
      .where(inArray(c.personId, ids2))
      .orderBy(sql`${c.lastMessageAt} desc nulls last`, desc(c.createdAt))
      .limit(1);
    if (latest) return { kind: 'uncertain', personId, conversationId: latest.id };
  }
  return { kind: 'none' };
}
