// People, contact points and organizations: matching by canonical contact point, with every
// field value written as an assertion.
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { schema, type Tx } from '@ztr/db';
import { displayValues, recordAssertion } from './assertions.js';
import { canonicalDomain, canonicalEmail, canonicalLinkedinUrl, canonicalPhone } from './canonical.js';

/** `contact_point.platform` of a LinkedIn profile (kind `platform_id`), as the `linkedin` channel reads it. */
export const LINKEDIN_PLATFORM = 'linkedin';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: string): boolean => UUID.test(v);

const wsId = () => sql<string>`current_setting('app.workspace_id')`;

/** Person columns that mirror the display value of a field (kept for listing and search). */
const MIRRORED: Record<string, 'displayName' | 'timezone' | 'country'> = {
  name: 'displayName',
  timezone: 'timezone',
  country: 'country',
};

export interface UpsertPersonInput {
  emails?: string[];
  phones?: string[];
  /** Region for phone numbers written without a country code. */
  defaultCountry?: string;
  fields?: Record<string, unknown>;
  organization?: { name?: string; domain?: string };
  title?: string;
  /**
   * A LinkedIn profile URL to match and keep as a `platform_id` contact point (platform
   * `linkedin`, value `canonicalLinkedinUrl`). Ignored when it is not a person profile URL.
   */
  linkedinUrl?: string;
  source: { sourceRecordId: string; method: string };
  confidence?: number;
  lockedByUser?: boolean;
}

/**
 * Follows `entity_redirect` (active rows only) from `id` to the surviving entity. Returns `id`
 * itself when there is no redirect. Stops after 16 hops to survive accidental cycles.
 */
export async function resolveEntityId(tx: Tx, entityType: string, id: string): Promise<string> {
  if (!isUuid(id)) return id;
  let current = id;
  const seen = new Set<string>([current]);
  for (let i = 0; i < 16; i++) {
    const t = schema.entityRedirect;
    const [row] = await tx
      .select({ toId: t.toId })
      .from(t)
      .where(and(eq(t.entityType, entityType), eq(t.fromId, current), isNull(t.undoneAt)))
      .orderBy(sql`${t.mergedAt} desc`)
      .limit(1);
    if (!row || seen.has(row.toId)) return current;
    current = row.toId;
    seen.add(current);
  }
  return current;
}

export type CanonicalPoint = { kind: 'email' | 'phone'; raw: string; canonical: string };

export function canonicalPoints(input: Pick<UpsertPersonInput, 'emails' | 'phones' | 'defaultCountry'>): CanonicalPoint[] {
  const out: CanonicalPoint[] = [];
  const seen = new Set<string>();
  const push = (kind: 'email' | 'phone', raw: string, canonical: string | null) => {
    if (!canonical || seen.has(`${kind}:${canonical}`)) return;
    seen.add(`${kind}:${canonical}`);
    out.push({ kind, raw, canonical });
  };
  for (const e of input.emails ?? []) push('email', e, canonicalEmail(e));
  for (const p of input.phones ?? []) push('phone', p, canonicalPhone(p, input.defaultCountry));
  return out;
}

/** Inserts a contact point unless its canonical value exists; returns the owning person. */
export async function addContactPoint(
  tx: Tx,
  personId: string,
  p: CanonicalPoint,
): Promise<{ contactPointId: string; personId: string; created: boolean }> {
  const t = schema.contactPoint;
  const [inserted] = await tx
    .insert(t)
    .values({ workspaceId: wsId(), personId, kind: p.kind, platform: null, valueRaw: p.raw.trim(), valueCanonical: p.canonical })
    .onConflictDoNothing()
    .returning({ id: t.id });
  if (inserted) return { contactPointId: inserted.id, personId, created: true };
  const [existing] = await tx
    .select({ id: t.id, personId: t.personId })
    .from(t)
    .where(and(eq(t.kind, p.kind), isNull(t.platform), eq(t.valueCanonical, p.canonical)))
    .limit(1);
  return { contactPointId: existing!.id, personId: existing!.personId, created: false };
}

/** Finds or creates the organization: by canonical domain first, else by case-insensitive name. */
export async function ensureOrganization(tx: Tx, org: { name?: string; domain?: string }): Promise<string | null> {
  const domain = org.domain ? canonicalDomain(org.domain) : null;
  const name = org.name?.trim() || null;
  const t = schema.organizationRecord;
  if (domain) {
    const res = await tx.execute<{ id: string }>(sql`
      insert into organization_record (workspace_id, name, domain)
      values (current_setting('app.workspace_id'), ${name ?? domain}, ${domain})
      on conflict (workspace_id, domain) where domain is not null do update set domain = excluded.domain
      returning id`);
    return res.rows[0]!.id;
  }
  if (!name) return null;
  const [found] = await tx
    .select({ id: t.id })
    .from(t)
    .where(sql`lower(${t.name}) = lower(${name})`)
    .orderBy(t.createdAt)
    .limit(1);
  if (found) return found.id;
  const [row] = await tx.insert(t).values({ workspaceId: wsId(), name }).returning({ id: t.id });
  return row!.id;
}

async function ensureAffiliation(tx: Tx, personId: string, organizationId: string, title: string | null): Promise<void> {
  const t = schema.affiliation;
  const rows = await tx
    .select({ id: t.id, organizationId: t.organizationId, isPrimary: t.isPrimary, endedAt: t.endedAt })
    .from(t)
    .where(eq(t.personId, personId));
  const current = rows.find((r) => r.organizationId === organizationId && r.endedAt === null);
  if (current) {
    if (title) await tx.update(t).set({ title }).where(eq(t.id, current.id));
    return;
  }
  const hasPrimary = rows.some((r) => r.isPrimary && r.endedAt === null);
  await tx.insert(t).values({ workspaceId: wsId(), personId, organizationId, title, isPrimary: !hasPrimary });
}

/** Copies the display values of mirrored fields onto the `person` row. */
export async function syncPersonColumns(tx: Tx, personId: string): Promise<void> {
  const values = await displayValues(tx, 'person', personId);
  const set: Partial<Record<'displayName' | 'timezone' | 'country', string | null>> = {};
  for (const [field, column] of Object.entries(MIRRORED)) {
    const v = values[field];
    set[column] = v === undefined || v === null ? null : String(v);
  }
  await tx.update(schema.person).set(set).where(eq(schema.person.id, personId));
}

export type Relationship = 'business_contact' | 'knows_me';

/**
 * Stores how the owner knows the person and sets the motion that goes with it: a business contact
 * may get campaigns, `knows_me` is written to by hand. It records
 * no permission: the gate still applies its rules.
 */
export async function setRelationship(tx: Tx, personId: string, relationship: Relationship): Promise<void> {
  await tx
    .update(schema.person)
    .set({ relationship, motion: relationship === 'business_contact' ? 'b2b_prospecting' : 'opt_in' })
    .where(eq(schema.person.id, personId));
}

/** Writes `fields` (and `title`) as assertions on the person and refreshes mirrored columns. */
export async function assertPersonFields(
  tx: Tx,
  personId: string,
  fields: Record<string, unknown>,
  source: { sourceRecordId: string | null; method: string },
  opts: { confidence?: number; lockedByUser?: boolean } = {},
): Promise<void> {
  for (const [field, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    await recordAssertion(tx, {
      entityType: 'person',
      entityId: personId,
      field,
      value,
      sourceRecordId: source.sourceRecordId,
      method: source.method,
      ...(opts.confidence !== undefined ? { confidence: opts.confidence } : {}),
      ...(opts.lockedByUser ? { lockedByUser: true } : {}),
    });
  }
  await syncPersonColumns(tx, personId);
}

/**
 * Matches an existing person by any canonical contact point (following merges), then by the
 * LinkedIn profile (`linkedinUrl`), else creates one. Unparseable emails/phones are skipped. Never creates a second person for an address
 * variant. When several people match, the first matching contact point in input order wins and
 * points owned by another person stay where they are (merging is a separate, explicit step).
 */
export async function upsertPerson(tx: Tx, input: UpsertPersonInput): Promise<{ personId: string; created: boolean }> {
  const points = canonicalPoints(input);
  let personId: string | null = null;

  if (points.length > 0) {
    const t = schema.contactPoint;
    const matches = await tx
      .select({ kind: t.kind, canonical: t.valueCanonical, personId: t.personId })
      .from(t)
      .where(
        and(
          isNull(t.platform),
          inArray(t.kind, ['email', 'phone']),
          inArray(
            t.valueCanonical,
            points.map((p) => p.canonical),
          ),
        ),
      );
    for (const p of points) {
      const m = matches.find((r) => r.kind === p.kind && r.canonical === p.canonical);
      if (m) {
        personId = await resolveEntityId(tx, 'person', m.personId);
        break;
      }
    }
  }

  // LinkedIn profile: matched after emails and phones, kept as a platform id.
  const linkedin = input.linkedinUrl ? canonicalLinkedinUrl(input.linkedinUrl) : null;
  if (personId === null && linkedin !== null) {
    const t = schema.contactPoint;
    const [m] = await tx
      .select({ personId: t.personId })
      .from(t)
      .where(and(eq(t.kind, 'platform_id'), eq(t.platform, LINKEDIN_PLATFORM), eq(t.valueCanonical, linkedin)))
      .limit(1);
    if (m) personId = await resolveEntityId(tx, 'person', m.personId);
  }

  const created = personId === null;
  if (personId === null) {
    const business = Boolean(input.organization?.name || input.organization?.domain || input.title);
    const [row] = await tx
      .insert(schema.person)
      .values({ workspaceId: wsId(), kind: business ? 'business_contact' : 'unknown' })
      .returning({ id: schema.person.id });
    personId = row!.id;
  } else if (input.organization?.name || input.organization?.domain || input.title) {
    await tx
      .update(schema.person)
      .set({ kind: 'business_contact' })
      .where(and(eq(schema.person.id, personId), eq(schema.person.kind, 'unknown')));
  }

  for (const p of points) await addContactPoint(tx, personId, p);
  if (linkedin !== null) {
    // A profile another person already holds stays where it is (merging is a separate step).
    await tx
      .insert(schema.contactPoint)
      .values({
        workspaceId: wsId(),
        personId,
        kind: 'platform_id',
        platform: LINKEDIN_PLATFORM,
        valueRaw: input.linkedinUrl!.trim(),
        valueCanonical: linkedin,
      })
      .onConflictDoNothing();
  }

  if (input.organization) {
    const orgId = await ensureOrganization(tx, input.organization);
    if (orgId) await ensureAffiliation(tx, personId, orgId, input.title?.trim() || null);
  }

  const fields: Record<string, unknown> = { ...(input.fields ?? {}) };
  if (input.title?.trim()) fields.title = input.title.trim();
  await assertPersonFields(tx, personId, fields, input.source, {
    ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
    ...(input.lockedByUser ? { lockedByUser: true } : {}),
  });
  return { personId, created };
}
