import { and, asc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { STAGES, ZtrError, defineAction, type ActionCtx, type ActionDef, type Stage } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { toolIdOfPrincipal } from '../registry/approval.js';
import { displayFields } from '../people/assertions.js';
import { findDuplicatePairs, findDuplicateCandidates } from '../people/dedupe.js';
import { mergePeople, undoMerge } from '../people/merge.js';
import { canonicalDomain, canonicalEmail, canonicalPhone } from '../people/canonical.js';
import { MAX_STAGE_IDS, stageOfPersonSql, stagesOf } from '../people/stage.js';
import { timelineAction } from '../people/timeline.js';
import { ENGAGEMENT_EVENT, EngagementInput, engagementEventPayload, engagementFields } from '../import/engagement.js';
import { LastInteraction, NextAction, activeToolIds, lastInteractionFor, nextActionFor } from '../people/next-action.js';
import { compileFilter, parseFilter } from '../selling/lists.js';
import type { ToolRuntime } from '../tools/install.js';
import {
  addContactPoint,
  assertPersonFields,
  canonicalPoints,
  ensureOrganization,
  isUuid,
  resolveEntityId,
  setRelationship,
  upsertPerson,
} from '../people/people.js';

const MAX_LIMIT = 200;

const FieldMap = z.record(z.string().min(1).max(100), z.unknown());

const Provenance = z.object({
  source: z.string().nullable(),
  sourceRecordId: z.string().nullable(),
  method: z.string(),
  observedAt: z.date(),
  confidence: z.number().nullable(),
  lockedByUser: z.boolean(),
});

const ContactPointView = z.object({
  id: z.string(),
  kind: z.enum(['email', 'phone', 'platform_id']),
  platform: z.string().nullable(),
  value: z.string(),
  verificationState: z.enum(['unverified', 'valid', 'invalid', 'risky', 'unknown']),
});

const StageEnum = z.enum(STAGES);

/** How the owner knows a person; it sets the motion (`setRelationship`). */
const RelationshipEnum = z.enum(['business_contact', 'knows_me']);
const ASK_RELATIONSHIP =
  'Ask the user which country the person is in (`fields.country`, a two-letter code such as US or DE) and how they know them (`relationship`); never guess either. `relationship` `business_contact` (a business contact) allows campaigns; `knows_me` (someone who knows the user) means the user writes to them by hand, not by campaign.';

export const PersonView = z.object({
  id: z.string(),
  kind: z.enum(['business_contact', 'unknown']),
  motion: z.enum(['b2b_prospecting', 'opt_in']),
  /** null: nobody has said. */
  relationship: RelationshipEnum.nullable(),
  displayName: z.string().nullable(),
  timezone: z.string().nullable(),
  country: z.string().nullable(),
  erasedAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  values: z.record(z.string(), z.unknown()),
  provenance: z.record(z.string(), Provenance),
  contactPoints: z.array(ContactPointView),
  organizations: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      domain: z.string().nullable(),
      title: z.string().nullable(),
      isPrimary: z.boolean(),
    }),
  ),
  /** How far the person has come (stage chip): found, ready, in_outreach, replied, booked, won. */
  stage: StageEnum,
});

/**
 * `people.get`: the person plus the last interaction (latest message either way, or a booking,
 * payment, call or LinkedIn task) and the one next action (`none` with the reason when the person
 * must not be contacted, is won, or has nothing to do).
 */
export const PersonGetOutput = PersonView.extend({
  lastInteraction: LastInteraction,
  nextAction: NextAction,
  /** The saved lists the person is in now (each list's current snapshot), by name. */
  lists: z.array(z.object({ id: z.string(), name: z.string() })),
});

/**
 * Where a saved contact came from: a tool's prospecting source (`prospecting.sources[].id`), the
 * run and the result row. Recorded as a `source_record` (`source: 'module'`) the person's or
 * organization's data is linked to, the way a CSV import's rows are.
 */
export const SourceRef = z.object({
  toolId: z.string().min(1).max(100),
  sourceId: z.string().min(1).max(100),
  runId: z.string().min(1).max(200),
  resultId: z.string().min(1).max(500),
  rights: z.enum(['user_attested', 'first_party', 'provider_licensed']),
});
export type SourceRef = z.infer<typeof SourceRef>;

/** One tool run: `people.list` / `organizations.list` keep what that run saved. */
const SourceRunFilter = z.object({ toolId: z.string().min(1).max(100), runId: z.string().min(1).max(200) });

const OrganizationInput = z.object({
  name: z.string().min(1).max(500).optional(),
  domain: z.string().min(1).max(253).optional(),
  source: SourceRef.optional(),
});

export const PersonCreateInput = z.object({
  emails: z.array(z.string().max(320)).max(50).optional(),
  phones: z.array(z.string().max(64)).max(50).optional(),
  defaultCountry: z.string().length(2).optional(),
  fields: FieldMap.optional(),
  organization: OrganizationInput.optional(),
  title: z.string().min(1).max(500).optional(),
  source: SourceRef.optional(),
  /** What the person did on a post the source found them through; kept as person fields and on the timeline. */
  engagement: EngagementInput.optional(),
  relationship: RelationshipEnum.optional(),
});
export const PersonCreateOutput = z.object({ personId: z.string(), created: z.boolean() });

export const PersonIdInput = z.object({ personId: z.string() });

/**
 * The status of a person's primary email, as the Contacts grid shows it: valid, risky, invalid,
 * unknown (not checked yet, or the check could not tell), none (no email).
 */
export const EMAIL_STATUSES = ['valid', 'risky', 'invalid', 'unknown', 'none'] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];
const emailStatusOf = (email: string | null, state: string | null): EmailStatus =>
  email === null ? 'none' : state === 'valid' || state === 'risky' || state === 'invalid' ? state : 'unknown';

export const PersonListInput = z.object({
  q: z.string().min(1).max(200).optional(),
  listId: z.uuid().optional(),
  /** Only these people (for example a campaign's recipients); at most 200. */
  personIds: z.array(z.uuid()).min(1).max(MAX_LIMIT).optional(),
  /**
   * A person stage (found, ready, in_outreach, replied, booked, won: the stage chip), else a
   * pipeline stage id or name (people with a deal in that stage).
   */
  stage: z.string().min(1).max(200).optional(),
  /** Only the people one tool run saved (`people.create` with `source`). */
  sourceRun: SourceRunFilter.optional(),
  /** The status of the primary email shown in the row; `none` = people without an email. */
  emailStatus: z.enum(EMAIL_STATUSES).optional(),
  /** People whose latest score (`score.updated`) is at least this. */
  minScore: z.number().min(0).max(100).optional(),
  cursor: z.string().max(500).optional(),
  limit: z.number().int().min(1).max(MAX_LIMIT).default(50),
});
const PersonListItem = z.object({
  id: z.string(),
  kind: z.enum(['business_contact', 'unknown']),
  displayName: z.string().nullable(),
  primaryEmail: z.string().nullable(),
  /** The person's first phone number (canonical form), if any. Additive: older readers ignore it. */
  primaryPhone: z.string().nullable().optional(),
  createdAt: z.date(),
  /** How the owner knows them, and their country; null when nobody said. Additive, like `primaryPhone`. */
  relationship: RelationshipEnum.nullable().optional(),
  country: z.string().nullable().optional(),
  /** Name of the current (primary first) organization the person works at. */
  company: z.string().nullable(),
  /** How far the person has come (stage chip): found, ready, in_outreach, replied, booked, won. */
  stage: StageEnum,
  /** Stage name of the person's most recently updated open deal. */
  dealStage: z.string().nullable(),
  /** Verification state of the primary email. */
  verificationState: z.string().nullable(),
  /** Same value as `verificationState`, under the name the people list view reads. */
  verification: z.string().nullable(),
  /** The primary email's status (the `emailStatus` filter's values). */
  emailStatus: z.enum(EMAIL_STATUSES),
  /** Time of the latest message in any of the person's conversations. */
  lastActivityAt: z.date().nullable(),
});
export const PersonListOutput = z.object({ people: z.array(PersonListItem), nextCursor: z.string().nullable() });

export const PersonStagesInput = z.object({ personIds: z.array(z.string().min(1).max(100)).min(1).max(MAX_STAGE_IDS) });
export const PersonStagesOutput = z.object({ stages: z.array(z.object({ personId: z.string(), stage: StageEnum })) });

export const PersonUpdateInput = z
  .object({
    personId: z.string(),
    fields: FieldMap.refine((f) => Object.keys(f).length > 0, 'fields must not be empty').optional(),
    relationship: RelationshipEnum.optional(),
  })
  .refine((v) => v.fields !== undefined || v.relationship !== undefined, { message: 'give fields or relationship', path: ['fields'] });
export const PersonUpdateOutput = z.object({ personId: z.string(), fields: z.array(z.string()) });

export const ContactPointAddInput = z.object({
  personId: z.string(),
  kind: z.enum(['email', 'phone']),
  value: z.string().min(1).max(320),
  defaultCountry: z.string().length(2).optional(),
});
export const ContactPointAddOutput = z.object({
  contactPointId: z.string(),
  personId: z.string(),
  valueCanonical: z.string(),
  created: z.boolean(),
});

const OrganizationView = z.object({
  id: z.string(),
  name: z.string(),
  domain: z.string().nullable(),
  country: z.string().nullable(),
  createdAt: z.date(),
});
export const OrganizationIdInput = z.object({ organizationId: z.string() });
/** People shown on a company page. */
const ORG_PEOPLE = 50;
export const OrganizationGetOutput = OrganizationView.extend({
  /** The first 50 people currently at the company (oldest affiliation first), each with its stage. */
  people: z.array(
    z.object({
      id: z.string(),
      personId: z.string(),
      displayName: z.string().nullable(),
      title: z.string().nullable(),
      isPrimary: z.boolean(),
      stage: StageEnum,
    }),
  ),
  /** Deals of the company or of its people, newest first (up to 50). */
  deals: z.array(z.object({ id: z.string(), title: z.string(), stageName: z.string() })),
});
const OrganizationListItem = OrganizationView.extend({
  /** People currently at the company. */
  peopleCount: z.number(),
  /** The furthest stage among them; null without people. */
  furthestStage: StageEnum.nullable(),
});
export const OrganizationListInput = z.object({
  q: z.string().min(1).max(200).optional(),
  domain: z.string().min(1).max(253).optional(),
  /** Only the organizations one tool run saved. */
  sourceRun: SourceRunFilter.optional(),
  cursor: z.string().max(500).optional(),
  limit: z.number().int().min(1).max(MAX_LIMIT).default(50),
});
export const OrganizationListOutput = z.object({ organizations: z.array(OrganizationListItem), nextCursor: z.string().nullable() });
export const OrganizationCreateInput = z
  .object({
    name: z.string().trim().min(1).max(500).optional(),
    domain: z.string().trim().min(1).max(253).optional(),
    /** A tool's prospecting source, run and result: `organizations.list` with `sourceRun` finds it again. */
    source: SourceRef.optional(),
  })
  .refine((v) => v.name !== undefined || v.domain !== undefined, { message: 'an organization needs a name or a domain', path: ['domain'] });
export const OrganizationCreateOutput = z.object({ organizationId: z.string(), created: z.boolean() });

export const DuplicatesListInput = z.object({
  personId: z.string().optional(),
  limit: z.number().int().min(1).max(MAX_LIMIT).default(50),
});
export const DuplicatesListOutput = z.object({
  candidates: z.array(
    z.object({ personId: z.string(), candidateId: z.string(), score: z.number(), reason: z.string() }),
  ),
});
export const PersonMergeInput = z.object({ fromId: z.string(), toId: z.string() });
const MergeCounts = z.object({
  contactPoints: z.number(),
  assertions: z.number(),
  affiliations: z.number(),
  conversations: z.number(),
  enrollments: z.number(),
  deals: z.number(),
});
export const PersonMergeOutput = z.object({
  redirectId: z.string(),
  fromId: z.string(),
  toId: z.string(),
  moved: MergeCounts,
  enrollmentsEnded: z.number(),
});
export const MergeUndoInput = z.object({ redirectId: z.string() });
export const MergeUndoOutput = z.object({ redirectId: z.string(), fromId: z.string(), toId: z.string() });

// ---- helpers ---------------------------------------------------------------------------

/** Opaque keyset cursor over (created_at desc, id desc); the timestamp keeps microseconds. */
function encodeCursor(ts: string, id: string): string {
  return Buffer.from(JSON.stringify([ts, id])).toString('base64url');
}
function decodeCursor(cursor: string): { ts: string; id: string } {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string' && isUuid(v[1]) && !Number.isNaN(Date.parse(v[0]))) {
      return { ts: v[0], id: v[1] };
    }
  } catch {
    // fall through
  }
  throw new ZtrError('invalid_input', 'invalid cursor');
}

const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const TS_UTC = (col: SQL) => sql<string>`to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

async function manualSource(ctx: ActionCtx, raw: unknown): Promise<string> {
  const [row] = await ctx.tx
    .insert(schema.sourceRecord)
    .values({
      workspaceId: ctx.workspaceId,
      source: 'manual',
      raw: raw ?? {},
      rights: 'first_party',
      attestedBy: ctx.principal.id,
    })
    .returning({ id: schema.sourceRecord.id });
  return row!.id;
}

/** A tool source's record. `raw` gets the saved entity ids afterwards (`linkSource`). */
async function toolSource(ctx: ActionCtx, src: SourceRef, raw: unknown): Promise<string> {
  const [row] = await ctx.tx
    .insert(schema.sourceRecord)
    .values({
      workspaceId: ctx.workspaceId,
      source: 'module',
      toolId: src.toolId,
      sourceId: src.sourceId,
      runId: src.runId,
      resultId: src.resultId,
      raw: { input: raw ?? {} },
      rights: src.rights,
      attestedBy: ctx.principal.id,
    })
    .returning({ id: schema.sourceRecord.id });
  return row!.id;
}

/**
 * Records on the source record which person / organization it was saved as. Field values point
 * at the record through their assertions (as CSV rows do); this also covers a contact saved with
 * only an email, phone or organization, which has no field assertion to carry the link.
 */
async function linkSource(tx: Tx, sourceRecordId: string, ids: { personId?: string; organizationId?: string }): Promise<void> {
  await tx
    .update(schema.sourceRecord)
    .set({ raw: sql`${schema.sourceRecord.raw} || ${JSON.stringify(ids)}::jsonb` })
    .where(eq(schema.sourceRecord.id, sourceRecordId));
}

const sameSource = (a: SourceRef, b: SourceRef) =>
  a.toolId === b.toolId && a.sourceId === b.sourceId && a.runId === b.runId && a.resultId === b.resultId && a.rights === b.rights;

/** Rows of one tool run (uses `source_record_ws_tool_run_idx`). */
const runRecords = (f: { toolId: string; runId: string }) =>
  sql`sr.workspace_id = current_setting('app.workspace_id') and sr.tool_id = ${f.toolId} and sr.run_id = ${f.runId} and sr.source = 'module'`;

/** A person needs something to be found by: an email, a phone, a name or an organization. */
function hasIdentity(input: z.output<typeof PersonCreateInput>): boolean {
  if ((input.emails ?? []).length > 0 || (input.phones ?? []).length > 0) return true;
  const name = input.fields?.name;
  if (typeof name === 'string' && name.trim().length > 0) return true;
  return Boolean(input.organization?.name?.trim() || input.organization?.domain?.trim());
}

async function personEvent(ctx: ActionCtx, type: string, personId: string, payload: Record<string, unknown> = {}) {
  // Payload carries ids and field names only: never contact values.
  await emitEvent(ctx.tx, ctx.workspaceId, {
    type,
    actor: ctx.principal.id,
    entityType: 'person',
    entityId: personId,
    payload: { personId, ...payload },
  });
}

/** Resolves merges and returns the live person id, or throws `not_found`. */
async function livePersonId(tx: Tx, id: string): Promise<string> {
  const notFound = () => new ZtrError('not_found', `person "${id}" not found`);
  if (!isUuid(id)) throw notFound();
  const resolved = await resolveEntityId(tx, 'person', id);
  const [row] = await tx.select({ id: schema.person.id }).from(schema.person).where(eq(schema.person.id, resolved)).limit(1);
  if (!row) throw notFound();
  return row.id;
}

async function loadPerson(tx: Tx, personId: string, now: Date): Promise<z.output<typeof PersonView>> {
  const p = schema.person;
  const [row] = await tx
    .select({
      id: p.id,
      kind: p.kind,
      motion: p.motion,
      relationship: p.relationship,
      displayName: p.displayName,
      timezone: p.timezone,
      country: p.country,
      erasedAt: p.erasedAt,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    })
    .from(p)
    .where(eq(p.id, personId))
    .limit(1);
  if (!row) throw new ZtrError('not_found', `person "${personId}" not found`);
  const fields = await displayFields(tx, 'person', personId, now);
  const values: Record<string, unknown> = {};
  const provenance: Record<string, z.output<typeof Provenance>> = {};
  for (const [field, f] of Object.entries(fields)) {
    values[field] = f.value;
    provenance[field] = {
      source: f.source,
      sourceRecordId: f.sourceRecordId,
      method: f.method,
      observedAt: f.observedAt,
      confidence: f.confidence,
      lockedByUser: f.lockedByUser,
    };
  }
  const cp = schema.contactPoint;
  const contactPoints = await tx
    .select({ id: cp.id, kind: cp.kind, platform: cp.platform, value: cp.valueCanonical, verificationState: cp.verificationState })
    .from(cp)
    .where(eq(cp.personId, personId))
    .orderBy(asc(cp.createdAt), asc(cp.id));
  const a = schema.affiliation;
  const o = schema.organizationRecord;
  const organizations = await tx
    .select({ id: o.id, name: o.name, domain: o.domain, title: a.title, isPrimary: a.isPrimary })
    .from(a)
    .innerJoin(o, eq(o.id, a.organizationId))
    .where(and(eq(a.personId, personId), isNull(a.endedAt)))
    .orderBy(sql`${a.isPrimary} desc`, asc(a.createdAt));
  const stage = (await stagesOf(tx, [personId])).get(personId) ?? 'found';
  return { ...row, values, provenance, contactPoints, organizations, stage };
}

function invalidPoints(input: { emails?: string[]; phones?: string[]; defaultCountry?: string }): string[] {
  const bad: string[] = [];
  (input.emails ?? []).forEach((e, i) => {
    if (canonicalEmail(e) === null) bad.push(`emails[${i}]`);
  });
  (input.phones ?? []).forEach((ph, i) => {
    if (canonicalPhone(ph, input.defaultCountry) === null) bad.push(`phones[${i}]`);
  });
  return bad;
}

// ---- actions ---------------------------------------------------------------------------

/** Current (not ended) affiliations of `orgId` to a person that still exists (not erased, not merged away). */
function orgPeople(a: SQL, orgId: string): SQL {
  return sql`${a}.organization_id = ${orgId}::uuid and ${a}.ended_at is null and p.erased_at is null
    and not exists (select 1 from entity_redirect r where r.entity_type = 'person' and r.from_id = p.id and r.undone_at is null)`;
}

/** Per organization: how many people are at it now and the furthest stage among them. */
async function orgPeopleStats(tx: Tx, orgIds: string[]): Promise<Map<string, { count: number; furthest: Stage | null }>> {
  const out = new Map<string, { count: number; furthest: Stage | null }>();
  if (orgIds.length === 0) return out;
  const res = await tx.execute<{ organization_id: string; person_id: string }>(sql`
    select distinct a.organization_id, a.person_id
      from affiliation a join person p on p.id = a.person_id
     where a.organization_id = any(${`{${orgIds.join(',')}}`}::uuid[]) and a.ended_at is null and p.erased_at is null
       and not exists (select 1 from entity_redirect r where r.entity_type = 'person' and r.from_id = p.id and r.undone_at is null)
  `);
  const people = [...new Set(res.rows.map((r) => r.person_id))];
  const stages = new Map<string, Stage>();
  for (let i = 0; i < people.length; i += MAX_STAGE_IDS) {
    for (const [id, st] of await stagesOf(tx, people.slice(i, i + MAX_STAGE_IDS))) stages.set(id, st);
  }
  for (const r of res.rows) {
    const cur = out.get(r.organization_id) ?? { count: 0, furthest: null };
    const st = stages.get(r.person_id) ?? 'found';
    cur.count += 1;
    if (cur.furthest === null || STAGES.indexOf(st) > STAGES.indexOf(cur.furthest)) cur.furthest = st;
    out.set(r.organization_id, cur);
  }
  return out;
}

/**
 * The `people.list` query: one page of people matching `input` (the filters combine), newest first.
 * Shared by `people.list` and `people.export`, so both apply the same filters and access rules.
 */
export async function listPeople(tx: Tx, input: z.output<typeof PersonListInput>): Promise<z.output<typeof PersonListOutput>> {
  const where: SQL[] = [
    sql`p.erased_at is null`,
    sql`not exists (select 1 from entity_redirect r where r.entity_type = 'person' and r.from_id = p.id and r.undone_at is null)`,
  ];
  if (input.q) {
    const q = input.q.trim().toLowerCase();
    const like = likePattern(q);
    // Indexed lookups (trigram on person.display_name and contact_point.value_canonical) and the
    // people at a company whose name or domain matches, unioned, instead of an OR that scans every person.
    where.push(sql`p.id in (
      select pn.id from person pn
       where pn.display_name ilike ${like} or ${q} <% pn.display_name
      union
      select c.person_id from contact_point c
       where c.kind = 'email' and (c.value_canonical like ${like} or ${q} <% c.value_canonical)
      union
      select a.person_id from affiliation a join organization_record o on o.id = a.organization_id
       where a.ended_at is null and (o.name ilike ${like} or o.domain ilike ${like})
    )`);
  }
  if (input.listId) {
    const l = schema.contactList;
    const [saved] = await tx.select({ kind: l.kind, filter: l.filter }).from(l).where(eq(l.id, input.listId)).limit(1);
    // A live list is whoever matches its filter now; a snapshot is only a copy of one moment.
    where.push(
      saved?.kind === 'live'
        ? compileFilter(parseFilter(saved.filter))
        : sql`exists (
      select 1 from contact_list s
      join contact_list_snapshot ss on ss.list_id = s.id and ss.version = s.snapshot_version
      where s.id = ${input.listId}::uuid and p.id = any(ss.person_ids)
    )`,
    );
  }
  if (input.personIds) {
    where.push(sql`p.id = any(${`{${input.personIds.join(',')}}`}::uuid[])`);
  }
  if (input.stage && (STAGES as readonly string[]).includes(input.stage)) {
    where.push(sql`${stageOfPersonSql()} = ${input.stage}`);
  } else if (input.stage) {
    const stageMatch = isUuid(input.stage)
      ? sql`st.id = ${input.stage}::uuid`
      : sql`lower(st.name) = lower(${input.stage})`;
    where.push(sql`exists (
      select 1 from deal o join pipeline_stage st on st.id = o.stage_id
      where o.person_id = p.id and ${stageMatch}
    )`);
  }
  if (input.sourceRun) {
    // Saved by that run: the person the record was saved as, or whose fields it carries.
    where.push(sql`p.id in (
      select (sr.raw->>'personId')::uuid from source_record sr
       where ${runRecords(input.sourceRun)} and sr.raw->>'personId' is not null
      union
      select fa.entity_id from source_record sr join field_assertion fa on fa.source_record_id = sr.id
       where ${runRecords(input.sourceRun)} and fa.entity_type = 'person'
    )`);
  }
  if (input.emailStatus) {
    // `pe` is the primary email the row shows (the lateral join below).
    const st = input.emailStatus;
    where.push(
      st === 'none'
        ? sql`pe.value_canonical is null`
        : st === 'unknown'
          ? sql`pe.value_canonical is not null and pe.verification_state not in ('valid', 'risky', 'invalid')`
          : sql`pe.verification_state = ${st}`,
    );
  }
  if (input.minScore !== undefined) {
    // The latest score a scoring tool reported (`score.updated`, older events carry `fit` only).
    where.push(sql`(
      select case when sc.v ~ '^-?[0-9]+(\\.[0-9]+)?$' then sc.v::numeric end
        from (
          select coalesce(e.payload->>'score', e.payload->>'fit') as v from event e
           where e.person_id = p.id and e.type = 'score.updated'
           order by e.occurred_at desc limit 1
        ) sc
    ) >= ${input.minScore}`);
  }
  if (input.cursor) {
    const c = decodeCursor(input.cursor);
    where.push(sql`(p.created_at, p.id) < (${c.ts}::timestamptz, ${c.id}::uuid)`);
  }
  const res = await tx.execute<{
    id: string;
    kind: 'business_contact' | 'unknown';
    display_name: string | null;
    primary_email: string | null;
    primary_phone: string | null;
    relationship: z.output<typeof RelationshipEnum> | null;
    country: string | null;
    verification_state: string | null;
    company: string | null;
    stage: string | null;
    last_activity_at: string | Date | null;
    created_at: string | Date;
    ts: string;
  }>(sql`
    select p.id, p.kind, p.display_name, p.relationship, p.country, p.created_at, ${TS_UTC(sql`p.created_at`)} as ts,
      pe.value_canonical as primary_email, pe.verification_state, pp.value_canonical as primary_phone,
      (select o.name from affiliation a join organization_record o on o.id = a.organization_id
        where a.person_id = p.id and a.ended_at is null
        order by a.is_primary desc, a.created_at, a.id limit 1) as company,
      (select st.name from deal op join pipeline_stage st on st.id = op.stage_id
        where op.person_id = p.id and op.closed_at is null and st.kind = 'open'
        order by op.updated_at desc, op.id limit 1) as stage,
      (select max(cv.last_message_at) from conversation cv where cv.person_id = p.id) as last_activity_at
    from person p
    left join lateral (
      select c.value_canonical, c.verification_state from contact_point c
      where c.person_id = p.id and c.kind = 'email' order by c.created_at, c.id limit 1
    ) pe on true
    left join lateral (
      select c.value_canonical from contact_point c
      where c.person_id = p.id and c.kind = 'phone' order by c.created_at, c.id limit 1
    ) pp on true
    where ${sql.join(where, sql` and `)}
    order by p.created_at desc, p.id desc
    limit ${input.limit + 1}
  `);
  const rows = res.rows.slice(0, input.limit);
  const last = rows.at(-1);
  const stageMap = await stagesOf(tx, rows.map((r) => r.id));
  return {
    people: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      displayName: r.display_name,
      primaryEmail: r.primary_email,
      primaryPhone: r.primary_phone,
      createdAt: new Date(r.created_at),
      relationship: r.relationship,
      country: r.country,
      company: r.company,
      stage: stageMap.get(r.id) ?? 'found',
      dealStage: r.stage,
      verificationState: r.primary_email === null ? null : r.verification_state,
      verification: r.primary_email === null ? null : r.verification_state,
      emailStatus: emailStatusOf(r.primary_email, r.verification_state),
      lastActivityAt: r.last_activity_at === null ? null : new Date(r.last_activity_at),
    })),
    nextCursor: res.rows.length > input.limit && last ? encodeCursor(last.ts, last.id) : null,
  };
}

/** `people.*` and `organizations.*` core actions. */
export function peopleActions(deps: { modules?: ToolRuntime } = {}): ActionDef<any, any>[] {
  const create = defineAction({
    id: 'people.create',
    version: 1,
    title: 'Create person',
    description:
      'Creates a person, or returns the existing one (`created: false`) when any email or phone matches after canonicalisation, else when `fields.linkedin_url` is the same LinkedIn profile (kept as a LinkedIn contact point). Needs an email, a phone, a name (`fields.name`) or an organization. Fields are recorded as manual assertions, or, with `source` (a tool\'s prospecting source, run and result), as saved from that source; `people.list` with `sourceRun` finds them again. A tool may name only itself as the source. `engagement` ({ kind comment|reaction, text, reactionType, postUrl }: what the person did on a post the source found them through) is kept as the fields post_engagement, post_comment, post_reaction and post_url and adds one "Engaged with a post" timeline entry per kind and post. ' +
      ASK_RELATIONSHIP +
      ' Without `relationship` nothing about how the person may be contacted changes.',
    input: PersonCreateInput,
    output: PersonCreateOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      const callerTool = toolIdOfPrincipal(ctx.principal);
      if (callerTool !== null) {
        for (const src of [input.source, input.organization?.source]) {
          if (src && src.toolId !== callerTool) {
            throw new ZtrError('forbidden', `tool "${callerTool}" may not save contacts as coming from tool "${src.toolId}"`);
          }
        }
      }
      const bad = invalidPoints(input);
      if (bad.length > 0) throw new ZtrError('invalid_input', 'unparseable contact points', { fields: bad });
      if (!hasIdentity(input)) {
        throw new ZtrError('invalid_input', 'a person needs an email, a phone, a name or an organization', {
          fields: ['emails', 'phones', 'fields.name', 'organization'],
        });
      }
      const sourceRecordId = input.source ? await toolSource(ctx, input.source, input) : await manualSource(ctx, input);
      const fields = { ...(input.fields ?? {}), ...(input.engagement ? engagementFields(input.engagement) : {}) };
      const linkedinUrl = typeof fields.linkedin_url === 'string' ? fields.linkedin_url : undefined;
      const res = await upsertPerson(ctx.tx, {
        ...(input.emails ? { emails: input.emails } : {}),
        ...(input.phones ? { phones: input.phones } : {}),
        ...(input.defaultCountry ? { defaultCountry: input.defaultCountry } : {}),
        ...(Object.keys(fields).length > 0 ? { fields } : {}),
        ...(linkedinUrl ? { linkedinUrl } : {}),
        ...(input.organization ? { organization: input.organization } : {}),
        ...(input.title ? { title: input.title } : {}),
        source: { sourceRecordId, method: input.source ? 'tool_save' : 'manual' },
      });
      if (input.relationship) await setRelationship(ctx.tx, res.personId, input.relationship);
      // Organization: its own source when it names one, else the person's.
      const orgSource = input.organization?.source ?? input.source;
      const organizationId = input.organization && orgSource ? await ensureOrganization(ctx.tx, input.organization) : null;
      if (input.source) {
        const sharesRecord = organizationId !== null && sameSource(orgSource!, input.source);
        await linkSource(ctx.tx, sourceRecordId, { personId: res.personId, ...(sharesRecord ? { organizationId } : {}) });
      }
      if (organizationId !== null && orgSource && !(input.source && sameSource(orgSource, input.source))) {
        await linkSource(ctx.tx, await toolSource(ctx, orgSource, input.organization), { organizationId });
      }
      await personEvent(ctx, res.created ? 'person.created' : 'person.updated', res.personId);
      if (input.engagement) {
        const payload = await engagementEventPayload(ctx.tx, res.personId, input.engagement);
        if (payload) await personEvent(ctx, ENGAGEMENT_EVENT, res.personId, payload);
      }
      return res;
    },
  });

  const get = defineAction({
    id: 'people.get',
    version: 1,
    title: 'Get person',
    description:
      'Returns a person with display values, per-field provenance (source, method, observedAt), contact points, organizations, the saved lists they are in (`lists`), stage, `lastInteraction` ({ at, direction in/out/none, summary, href } or null) and `nextAction` (one of reply, review_draft, complete_task, send_booking_link, create_payment_link, start_outreach, find_email with an href, or none with a reason; a person who must not be contacted always gets none with "Do not contact: <reason>"). Merged ids resolve to the surviving person.',
    input: PersonIdInput,
    output: PersonGetOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    mcp: 'pinned',
    async handler(ctx, input) {
      const id = await livePersonId(ctx.tx, input.personId);
      const person = await loadPerson(ctx.tx, id, ctx.now());
      const lastInteraction = await lastInteractionFor(ctx.tx, id);
      const nextAction = await nextActionFor(ctx.tx, id, person.stage, await activeToolIds(ctx.tx));
      const lists = await ctx.tx.execute<{ id: string; name: string }>(sql`
        select s.id, s.name from contact_list s
          join contact_list_snapshot ss on ss.list_id = s.id and ss.version = s.snapshot_version
         where ${id}::uuid = any(ss.person_ids)
         order by s.name, s.id
      `);
      return { ...person, lastInteraction, nextAction, lists: lists.rows };
    },
  });

  const list = defineAction({
    id: 'people.list',
    version: 1,
    title: 'List people',
    description:
      'Lists people newest first. `q` matches name or email (trigram) or the name or domain of the person\'s company, `listId` keeps the people of a saved list (a live list: who match its filter now; a fixed list: its saved members), `personIds` keeps only those people, `stage` is a person stage (found, ready, in_outreach, replied, booked, won) or else a pipeline stage id or name, `sourceRun` keeps the people one tool run saved, `emailStatus` (valid, risky, invalid, unknown = not checked, none = no email) filters on the primary email shown in the row, `minScore` keeps people whose latest score is at least that. Filters combine. Each item carries `stage` (found, ready, in_outreach, replied, booked, won), `emailStatus` and `dealStage` (the open deal\'s stage name). Cursor-paginated, at most 200 per page.',
    input: PersonListInput,
    output: PersonListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    mcp: 'pinned',
    handler: (ctx, input) => listPeople(ctx.tx, input),
  });

  const stagesAction = defineAction({
    id: 'people.stages',
    version: 1,
    title: 'Person stages',
    description:
      'How far each person has come, furthest wins: won (deal in a won stage) > booked > replied > in_outreach > ready > found. Up to 500 ids; unknown ids are left out.',
    input: PersonStagesInput,
    output: PersonStagesOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const map = await stagesOf(ctx.tx, input.personIds);
      return { stages: [...map].map(([personId, stage]) => ({ personId, stage })) };
    },
  });

  const update = defineAction({
    id: 'people.update',
    version: 1,
    title: 'Update person',
    description:
      'Human edit of person fields, the relationship, or both. Each field value is recorded as a locked assertion, so later imports or enrichment do not override it. ' +
      ASK_RELATIONSHIP,
    input: PersonUpdateInput,
    output: PersonUpdateOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      const personId = await livePersonId(ctx.tx, input.personId);
      const values = input.fields ?? {};
      const fields = Object.keys(values).filter((k) => values[k] !== undefined);
      if (input.fields) {
        const sourceRecordId = await manualSource(ctx, { fields: input.fields });
        await assertPersonFields(ctx.tx, personId, input.fields, { sourceRecordId, method: 'human_edit' }, {
          confidence: 1,
          lockedByUser: true,
        });
      }
      if (input.relationship) {
        await setRelationship(ctx.tx, personId, input.relationship);
        fields.push('relationship');
      }
      await personEvent(ctx, 'person.updated', personId, { fields });
      return { personId, fields };
    },
  });

  const addPoint = defineAction({
    id: 'people.contact_points.add',
    version: 1,
    title: 'Add contact point',
    description:
      'Adds an email or phone to a person after canonicalisation. Returns the existing point when the person already has it; `conflict` when another person owns it.',
    input: ContactPointAddInput,
    output: ContactPointAddOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      const personId = await livePersonId(ctx.tx, input.personId);
      const [point] = canonicalPoints(
        input.kind === 'email'
          ? { emails: [input.value] }
          : { phones: [input.value], ...(input.defaultCountry ? { defaultCountry: input.defaultCountry } : {}) },
      );
      if (!point) throw new ZtrError('invalid_input', `value is not a valid ${input.kind}`, { fields: ['value'] });
      const res = await addContactPoint(ctx.tx, personId, point);
      const owner = await resolveEntityId(ctx.tx, 'person', res.personId);
      if (owner !== personId) {
        throw new ZtrError('conflict', `this ${input.kind} belongs to another person`, { personId: owner });
      }
      if (res.created) await personEvent(ctx, 'person.contact_point_added', personId, { contactPointId: res.contactPointId, kind: input.kind });
      return { contactPointId: res.contactPointId, personId, valueCanonical: point.canonical, created: res.created };
    },
  });

  const orgColumns = {
    id: schema.organizationRecord.id,
    name: schema.organizationRecord.name,
    domain: schema.organizationRecord.domain,
    country: schema.organizationRecord.country,
    createdAt: schema.organizationRecord.createdAt,
  };

  const orgGet = defineAction({
    id: 'organizations.get',
    version: 1,
    title: 'Get organization',
    description:
      'Returns one organization, the first 50 people currently at it (name, title, stage) and the deals of the company or its people (up to 50).',
    input: OrganizationIdInput,
    output: OrganizationGetOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const notFound = () => new ZtrError('not_found', `organization "${input.organizationId}" not found`);
      if (!isUuid(input.organizationId)) throw notFound();
      const id = await resolveEntityId(ctx.tx, 'organization', input.organizationId);
      const o = schema.organizationRecord;
      const [row] = await ctx.tx.select(orgColumns).from(o).where(eq(o.id, id)).limit(1);
      if (!row) throw notFound();
      const res = await ctx.tx.execute<{ person_id: string; display_name: string | null; title: string | null; is_primary: boolean }>(sql`
        select * from (
          select distinct on (a.person_id) a.person_id, p.display_name, a.title, a.is_primary, a.created_at, a.id
            from affiliation a join person p on p.id = a.person_id
           where ${orgPeople(sql`a`, row.id)}
           order by a.person_id, a.is_primary desc, a.created_at, a.id
        ) x
        order by x.created_at, x.id
        limit ${ORG_PEOPLE}
      `);
      const rows = res.rows;
      const stages = await stagesOf(ctx.tx, rows.map((r) => r.person_id));
      const deals = await ctx.tx.execute<{ id: string; title: string; stage_name: string }>(sql`
        select d.id, d.title, st.name as stage_name
          from deal d join pipeline_stage st on st.id = d.stage_id
         where d.organization_id = ${row.id}::uuid
            or d.person_id in (select a.person_id from affiliation a where a.organization_id = ${row.id}::uuid and a.ended_at is null)
         order by d.created_at desc, d.id desc
         limit ${ORG_PEOPLE}
      `);
      return {
        ...row,
        people: rows.map((r) => ({
          id: r.person_id,
          personId: r.person_id,
          displayName: r.display_name,
          title: r.title,
          isPrimary: r.is_primary,
          stage: stages.get(r.person_id) ?? 'found',
        })),
        deals: deals.rows.map((d) => ({ id: d.id, title: d.title, stageName: d.stage_name })),
      };
    },
  });

  const orgCreate = defineAction({
    id: 'organizations.create',
    version: 1,
    title: 'Create organization',
    description:
      'Creates an organization (a company) without any person, or returns the existing one (`created: false`) with the same domain, else the same name. With `source` (a tool\'s prospecting source, run and result) it is recorded as saved from that source; `organizations.list` with `sourceRun` finds it again. A tool may name only itself as the source.',
    input: OrganizationCreateInput,
    output: OrganizationCreateOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      const callerTool = toolIdOfPrincipal(ctx.principal);
      if (callerTool !== null && input.source && input.source.toolId !== callerTool) {
        throw new ZtrError('forbidden', `tool "${callerTool}" may not save companies as coming from tool "${input.source.toolId}"`);
      }
      const o = schema.organizationRecord;
      const domain = input.domain ? canonicalDomain(input.domain) : null;
      if (input.domain && !domain && !input.name) throw new ZtrError('invalid_input', 'unparseable domain', { fields: ['domain'] });
      const [before] = domain
        ? await ctx.tx.select({ id: o.id }).from(o).where(eq(o.domain, domain)).limit(1)
        : await ctx.tx.select({ id: o.id }).from(o).where(sql`lower(${o.name}) = lower(${input.name!})`).limit(1);
      const organizationId = await ensureOrganization(ctx.tx, {
        ...(input.name ? { name: input.name } : {}),
        ...(domain ? { domain } : {}),
      });
      if (organizationId === null) throw new ZtrError('invalid_input', 'an organization needs a name or a domain', { fields: ['name', 'domain'] });
      if (input.source) await linkSource(ctx.tx, await toolSource(ctx, input.source, input), { organizationId });
      const created = before === undefined;
      if (created) {
        await emitEvent(ctx.tx, ctx.workspaceId, {
          type: 'organization.created',
          actor: ctx.principal.id,
          entityType: 'organization',
          entityId: organizationId,
          payload: { organizationId },
        });
      }
      return { organizationId, created };
    },
  });

  const orgList = defineAction({
    id: 'organizations.list',
    version: 1,
    title: 'List organizations',
    description:
      'Lists organizations newest first; `q` matches the name (trigram), `domain` is exact, `sourceRun` keeps the organizations one tool run saved. Cursor-paginated, at most 200 per page.',
    input: OrganizationListInput,
    output: OrganizationListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const where: SQL[] = [sql`true`];
      if (input.q) {
        const q = input.q.trim().toLowerCase();
        where.push(sql`(o.name ilike ${likePattern(q)} or ${q} <% o.name)`);
      }
      if (input.domain) where.push(sql`o.domain = lower(${input.domain.trim()})`);
      if (input.sourceRun) {
        where.push(sql`o.id in (
          select (sr.raw->>'organizationId')::uuid from source_record sr
           where ${runRecords(input.sourceRun)} and sr.raw->>'organizationId' is not null
        )`);
      }
      if (input.cursor) {
        const c = decodeCursor(input.cursor);
        where.push(sql`(o.created_at, o.id) < (${c.ts}::timestamptz, ${c.id}::uuid)`);
      }
      const res = await ctx.tx.execute<{
        id: string;
        name: string;
        domain: string | null;
        country: string | null;
        created_at: string | Date;
        ts: string;
      }>(sql`
        select o.id, o.name, o.domain, o.country, o.created_at, ${TS_UTC(sql`o.created_at`)} as ts
        from organization_record o
        where ${sql.join(where, sql` and `)}
        order by o.created_at desc, o.id desc
        limit ${input.limit + 1}
      `);
      const rows = res.rows.slice(0, input.limit);
      const last = rows.at(-1);
      const counts = await orgPeopleStats(ctx.tx, rows.map((r) => r.id));
      return {
        organizations: rows.map((r) => ({
          id: r.id,
          name: r.name,
          domain: r.domain,
          country: r.country,
          createdAt: new Date(r.created_at),
          peopleCount: counts.get(r.id)?.count ?? 0,
          furthestStage: counts.get(r.id)?.furthest ?? null,
        })),
        nextCursor: res.rows.length > input.limit && last ? encodeCursor(last.ts, last.id) : null,
      };
    },
  });

  const duplicates = defineAction({
    id: 'people.duplicates.list',
    version: 1,
    title: 'List duplicate candidates',
    description:
      'Dedupe queue: people who share an organization domain and have a similar display name (similarity 0.6 or more), each with a score and reason. Pass `personId` for one person, or omit it for the whole queue.',
    input: DuplicatesListInput,
    output: DuplicatesListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      if (input.personId) {
        const id = await livePersonId(ctx.tx, input.personId);
        const found = await findDuplicateCandidates(ctx.tx, id, input.limit);
        return { candidates: found.map((c) => ({ personId: id, candidateId: c.personId, score: c.score, reason: c.reason })) };
      }
      const pairs = await findDuplicatePairs(ctx.tx, input.limit);
      return { candidates: pairs.map((p) => ({ personId: p.subjectId, candidateId: p.personId, score: p.score, reason: p.reason })) };
    },
  });

  const merge = defineAction({
    id: 'people.merge',
    version: 1,
    title: 'Merge people',
    description:
      'Merges `fromId` into the survivor `toId`: contact points, assertions, affiliations, conversations, enrollments and deals move over and a redirect is recorded. Permission history is read through the redirect. Reversible with people.merge.undo.',
    input: PersonMergeInput,
    output: PersonMergeOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      const res = await mergePeople(ctx.tx, { fromId: input.fromId, toId: input.toId, mergedBy: ctx.principal.id });
      return res;
    },
  });

  const mergeUndo = defineAction({
    id: 'people.merge.undo',
    version: 1,
    title: 'Undo person merge',
    description:
      'Restores both people, their contact points and the other moved records, and marks the redirect as undone. A kept person whose `relationship` is `knows_me` keeps it.',
    input: MergeUndoInput,
    output: MergeUndoOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      return undoMerge(ctx.tx, input.redirectId, ctx.principal.id);
    },
  });

  return [create, get, list, stagesAction, update, addPoint, orgGet, orgList, orgCreate, duplicates, merge, mergeUndo, timelineAction(deps)];
}
