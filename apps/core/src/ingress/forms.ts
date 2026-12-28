// Enquiry forms: storage helpers and the public submission flow. A submission creates or matches
// the person, keeps the raw submission as a first-party source record, records a
// `requested_reply` consent grant (no IP address in the evidence), opens a conversation with the
// message and emits `enquiry.received`.
import { and, eq, isNull } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { canonicalEmail } from '../people/canonical.js';
import { resolveEntityId, upsertPerson } from '../people/people.js';
import { recordPermission } from '../permission/ledger.js';

export type Form = typeof schema.form.$inferSelect;
export type FormField = schema.FormField;
export const FORM_FIELDS = schema.FORM_FIELDS;

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export async function formBySlug(tx: Tx, slug: string): Promise<Form | null> {
  if (!SLUG_RE.test(slug)) return null;
  const [row] = await tx.select().from(schema.form).where(eq(schema.form.slug, slug)).limit(1);
  return row ?? null;
}

export type EnquiryValues = Partial<Record<FormField, string>>;

const MAX: Record<FormField, number> = { name: 200, email: 320, phone: 50, company: 200, message: 10_000 };

/** Picks the form's own fields from a submitted body, trimmed and length-checked. */
export function readEnquiry(f: Pick<Form, 'fields'>, body: Record<string, unknown>): EnquiryValues {
  const out: EnquiryValues = {};
  for (const field of f.fields) {
    const raw = body[field];
    if (typeof raw !== 'string') continue;
    const v = raw.trim();
    if (!v) continue;
    if (v.length > MAX[field]) {
      throw new ZtrError('invalid_input', `${field} is too long`, { fields: [field] });
    }
    out[field] = v;
  }
  return out;
}

export interface EnquiryResult {
  personId: string;
  contactPointId: string;
  conversationId: string;
  messageId: string;
  sourceRecordId: string;
}

export async function submitEnquiry(
  tx: Tx,
  workspaceId: string,
  f: Form,
  values: EnquiryValues,
  now: Date,
): Promise<EnquiryResult> {
  const canonical = values.email ? canonicalEmail(values.email) : null;
  if (!canonical) throw new ZtrError('invalid_input', 'Please enter a valid email address.', { fields: ['email'] });

  const [src] = await tx
    .insert(schema.sourceRecord)
    .values({
      workspaceId,
      source: 'form',
      rights: 'first_party',
      raw: { formId: f.id, slug: f.slug, values, submittedAt: now.toISOString() },
    })
    .returning({ id: schema.sourceRecord.id });
  const sourceRecordId = src!.id;

  const cp = schema.contactPoint;
  // Anyone may type a known address into a public form. A submission whose email already
  // belongs to a person never changes that person (no new name, phone or company): what was typed stays
  // on the submission (`source_record.raw`) and the conversation waits for a person's review.
  const [known] = await tx
    .select({ personId: cp.personId })
    .from(cp)
    .where(and(eq(cp.kind, 'email'), isNull(cp.platform), eq(cp.valueCanonical, canonical)))
    .limit(1);
  const personId = known
    ? await resolveEntityId(tx, 'person', known.personId)
    : (
        await upsertPerson(tx, {
          emails: [values.email!],
          ...(values.phone ? { phones: [values.phone] } : {}),
          ...(values.name ? { fields: { name: values.name } } : {}),
          ...(values.company ? { organization: { name: values.company } } : {}),
          source: { sourceRecordId, method: 'form' },
        })
      ).personId;

  const [point] = await tx
    .select({ id: cp.id })
    .from(cp)
    .where(and(eq(cp.kind, 'email'), isNull(cp.platform), eq(cp.valueCanonical, canonical)))
    .limit(1);
  const contactPointId = point!.id;

  await recordPermission(tx, {
    personId,
    contactPointId,
    channel: 'email',
    purpose: 'requested_reply',
    kind: 'grant',
    lawfulBasis: 'consent',
    surface: `form:${f.slug}`,
    noticeVersion: f.noticeVersion,
    // IP-less evidence: what was shown and when, never the client address.
    evidence: {
      method: 'web_form',
      formId: f.id,
      formSlug: f.slug,
      consentText: f.consentText,
      noticeVersion: f.noticeVersion,
      sourceRecordId,
      submittedAt: now.toISOString(),
    },
    occurredAt: now,
  });

  const subject = `Enquiry: ${f.title}`.slice(0, 300);
  const [conv] = await tx
    .insert(schema.conversation)
    .values({ workspaceId, personId, subject, lastMessageAt: now, status: 'open', needsReview: true })
    .returning({ id: schema.conversation.id });
  const conversationId = conv!.id;
  await tx.insert(schema.participant).values({ workspaceId, conversationId, contactPointId, role: 'from' });
  const [msg] = await tx
    .insert(schema.message)
    .values({
      workspaceId,
      conversationId,
      direction: 'in',
      subject,
      bodyText: values.message ?? '',
      receivedAt: now,
    })
    .returning({ id: schema.message.id });
  const messageId = msg!.id;

  // Ids only: never addresses or message text.
  await emitEvent(tx, workspaceId, {
    type: 'enquiry.received',
    actor: `form:${f.id}`,
    entityType: 'person',
    entityId: personId,
    payload: { formId: f.id, slug: f.slug, personId, contactPointId, conversationId, messageId, sourceRecordId },
  });

  return { personId, contactPointId, conversationId, messageId, sourceRecordId };
}
