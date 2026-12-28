// The `importRun` job: streams a stored CSV, upserts people in batches of 500 per
// transaction, grants the attested permission to each new email contact point and never to a
// suppressed one.
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { canonicalDomain, canonicalEmail, canonicalPhone } from '../people/canonical.js';
import { canonicalPoints, ensureOrganization, upsertPerson, type CanonicalPoint, type UpsertPersonInput } from '../people/people.js';
import { fingerprint, workspaceKey } from '../crypto/keys.js';
import { streamCsv, type Delimiter } from './csv.js';
import type { PersonField } from './mapping.js';

export const IMPORT_BATCH_SIZE = 500;
/** Row errors and suppressed rows kept on the job (counts are always complete). */
export const MAX_REPORTED = 100;

export interface ImportAttestation {
  rights: 'user_attested';
  statement: string;
  lawfulBasis: 'consent' | 'legitimate_interest';
}

/** What `import.csv.start` stores in `source_record.raw` for the job to read back. */
export interface CsvSourceRaw {
  kind: 'csv_import';
  /** The file, until the import finishes; then removed (only the hash, size and row count stay). */
  contentBase64: string;
  /** Rows read, set when the bytes are cleared. */
  rowCount?: number;
  sha256: string;
  bytes: number;
  delimiter: Delimiter;
  hasHeader: boolean;
  columns: string[];
  mapping: Record<string, PersonField | null>;
  attestation: ImportAttestation;
  motion: 'b2b_prospecting' | 'opt_in';
}

export interface RowError {
  line: number;
  message: string;
}

export interface ImportErrors {
  rows: RowError[];
  errorCount: number;
  /** Rows whose email is on the suppression list: imported, never granted permission. */
  suppressed: { line: number; personId: string }[];
  suppressedCount: number;
}

export interface ImportRunPayload {
  workspaceId: string;
  importJobId: string;
}

interface PreparedRow {
  line: number;
  input: Omit<UpsertPersonInput, 'source'>;
  emails: string[];
}

const SYSTEM_ACTOR = 'system:import';

/** One bind parameter holding a whole array (a bare array in `sql` expands to a list). */
const arr = (values: unknown[]) => sql.param(values);

function cell(cells: string[], i: number): string {
  return (cells[i] ?? '').trim();
}

/** Turns one CSV record into an upsert, or a row error message. */
export function prepareRow(
  cells: string[],
  columns: string[],
  mapping: Record<string, PersonField | null>,
): { ok: true; input: Omit<UpsertPersonInput, 'source'>; emails: string[] } | { ok: false; message: string } {
  if (cells.length < columns.length && !(cells.length === 1 && cells[0] === '')) {
    const missing = columns.slice(cells.length).some((c) => mapping[c]);
    if (missing) return { ok: false, message: `expected ${columns.length} columns, found ${cells.length}` };
  }
  if (cells.length > columns.length && cells.slice(columns.length).some((c) => c.trim() !== '')) {
    return { ok: false, message: `expected ${columns.length} columns, found ${cells.length}` };
  }
  const emails: string[] = [];
  const rawEmails: string[] = [];
  const phones: string[] = [];
  const fields: Record<string, string> = {};
  let first = '';
  let last = '';
  let company = '';
  let domain = '';
  let title = '';
  let country = '';
  for (let i = 0; i < columns.length; i++) {
    const field = mapping[columns[i]!];
    if (!field) continue;
    const v = cell(cells, i);
    if (v === '') continue;
    switch (field) {
      case 'email':
        for (const part of v.split(/[;,\s]+/).filter(Boolean)) {
          const c = canonicalEmail(part);
          if (!c) return { ok: false, message: `invalid email in column "${columns[i]}"` };
          emails.push(c);
          rawEmails.push(part);
        }
        break;
      case 'phone':
        phones.push(v);
        break;
      case 'first_name':
        first = v;
        break;
      case 'last_name':
        last = v;
        break;
      case 'company':
        company = v;
        break;
      case 'domain':
        domain = v;
        break;
      case 'title':
        title = v;
        break;
      case 'country':
        country = v;
        fields.country = v;
        break;
      default:
        fields[field] = v;
    }
  }
  const defaultCountry = /^[a-z]{2}$/i.test(country) ? country.toUpperCase() : undefined;
  for (const p of phones) {
    if (canonicalPhone(p, defaultCountry) === null) return { ok: false, message: 'invalid phone number' };
  }
  if (emails.length === 0 && phones.length === 0) return { ok: false, message: 'row has no email or phone' };
  if (first) fields.first_name = first;
  if (last) fields.last_name = last;
  if (!fields.name && (first || last)) fields.name = [first, last].filter(Boolean).join(' ');

  const input: Omit<UpsertPersonInput, 'source'> = { fields };
  if (rawEmails.length > 0) input.emails = rawEmails;
  if (phones.length > 0) input.phones = phones;
  if (defaultCountry) input.defaultCountry = defaultCountry;
  if (company || domain) input.organization = { ...(company ? { name: company } : {}), ...(domain ? { domain } : {}) };
  if (title) input.title = title;
  if (fields.linkedin_url) input.linkedinUrl = fields.linkedin_url;
  return { ok: true, input, emails: [...new Set(emails)] };
}

interface JobContext {
  importJobId: string;
  sourceRecordId: string;
  raw: CsvSourceRaw;
  workspaceId: string;
}

interface Totals {
  total: number;
  created: number;
  updated: number;
  skipped: number;
  errors: ImportErrors;
}

function addError(t: Totals, e: RowError) {
  t.errors.errorCount++;
  t.skipped++;
  if (t.errors.rows.length < MAX_REPORTED) t.errors.rows.push(e);
}

type OrgCache = Map<string, string>;

function orgKey(org: { name?: string; domain?: string }): string | null {
  const domain = org.domain ? canonicalDomain(org.domain) : null;
  if (domain) return `d:${domain}`;
  const name = org.name?.trim();
  return name ? `n:${name.toLowerCase()}` : null;
}

/**
 * Set-based equivalent of `upsertPerson` for rows none of whose contact points exist yet (in the
 * database or earlier in the file): the same person, contact point, organization, affiliation
 * and assertion rows, written with a few multi-row statements instead of ~13 per row.
 */
async function insertNewPeople(
  tx: Tx,
  job: JobContext,
  rows: { row: PreparedRow; points: CanonicalPoint[]; personId: string }[],
  orgs: OrgCache,
  pendingOrgs: OrgCache,
): Promise<void> {
  if (rows.length === 0) return;
  const ws = job.workspaceId;
  const personRows = rows.map(({ row, personId }) => {
    const f = row.input.fields ?? {};
    const org = row.input.organization;
    const business = Boolean(org?.name || org?.domain || row.input.title);
    const str = (v: unknown) => (v === undefined || v === null ? null : String(v));
    return {
      id: personId,
      workspaceId: ws,
      kind: business ? ('business_contact' as const) : ('unknown' as const),
      motion: job.raw.motion,
      displayName: str(f.name),
      timezone: str(f.timezone),
      country: str(f.country),
    };
  });
  // `unnest` inserts: a handful of array parameters per statement, whatever the batch size.
  await tx.execute(sql`
    insert into person (id, workspace_id, kind, motion, display_name, timezone, country)
    select u.id, ${ws}, u.kind, ${job.raw.motion}, u.display_name, u.timezone, u.country
    from unnest(${arr(personRows.map((r) => r.id))}::uuid[], ${arr(personRows.map((r) => r.kind))}::text[],
      ${arr(personRows.map((r) => r.displayName))}::text[], ${arr(personRows.map((r) => r.timezone))}::text[],
      ${arr(personRows.map((r) => r.country))}::text[]) as u(id, kind, display_name, timezone, country)`);

  const pointRows = rows.flatMap(({ points, personId }) =>
    points.map((p) => ({ workspaceId: ws, personId, kind: p.kind, platform: null, valueRaw: p.raw.trim(), valueCanonical: p.canonical })),
  );
  if (pointRows.length > 0) {
    await tx.execute(sql`
      insert into contact_point (workspace_id, person_id, kind, platform, value_raw, value_canonical)
      select ${ws}, u.person_id, u.kind, null, u.value_raw, u.value_canonical
      from unnest(${arr(pointRows.map((r) => r.personId))}::uuid[], ${arr(pointRows.map((r) => r.kind))}::text[],
        ${arr(pointRows.map((r) => r.valueRaw))}::text[], ${arr(pointRows.map((r) => r.valueCanonical))}::text[])
        as u(person_id, kind, value_raw, value_canonical)
      on conflict do nothing`);
  }

  const affRows: { personId: string; organizationId: string; title: string | null }[] = [];
  for (const { row, personId } of rows) {
    const org = row.input.organization;
    if (!org) continue;
    const k = orgKey(org);
    if (!k) continue;
    let orgId = orgs.get(k) ?? pendingOrgs.get(k);
    if (!orgId) {
      const id = await ensureOrganization(tx, org);
      if (!id) continue;
      orgId = id;
      pendingOrgs.set(k, id);
    }
    affRows.push({ personId, organizationId: orgId, title: row.input.title?.trim() || null });
  }
  if (affRows.length > 0) {
    await tx.execute(sql`
      insert into affiliation (workspace_id, person_id, organization_id, title, is_primary)
      select ${ws}, u.person_id, u.organization_id, u.title, true
      from unnest(${arr(affRows.map((r) => r.personId))}::uuid[], ${arr(affRows.map((r) => r.organizationId))}::uuid[],
        ${arr(affRows.map((r) => r.title))}::text[]) as u(person_id, organization_id, title)`);
  }

  const aIds: string[] = [];
  const aFields: string[] = [];
  const aValues: string[] = [];
  for (const { row, personId } of rows) {
    const fields: Record<string, unknown> = { ...(row.input.fields ?? {}) };
    if (row.input.title?.trim()) fields.title = row.input.title.trim();
    for (const [field, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      aIds.push(personId);
      aFields.push(field);
      aValues.push(JSON.stringify(value ?? null));
    }
  }
  if (aIds.length > 0) {
    await tx.execute(sql`
      insert into field_assertion (workspace_id, entity_type, entity_id, field, value, source_record_id, method)
      select ${ws}, 'person', u.entity_id, u.field, u.value::jsonb, ${job.sourceRecordId}::uuid, 'csv_import'
      from unnest(${arr(aIds)}::uuid[], ${arr(aFields)}::text[], ${arr(aValues)}::text[]) as u(entity_id, field, value)`);
  }
}

/**
 * Upserts one batch in file order, then grants the attested permission to its new,
 * unsuppressed emails. Rows whose contact points are all new and that have no LinkedIn address take
 * the set-based path; the rest (and every row when `savepoints` is set) go through `upsertPerson`.
 */
async function upsertRows(
  tx: Tx,
  job: JobContext,
  rows: PreparedRow[],
  t: Totals,
  orgs: OrgCache,
  pendingOrgs: OrgCache,
  savepoints: boolean,
): Promise<void> {
  const cp = schema.contactPoint;
  const rowPoints = rows.map((r) => canonicalPoints(r.input));
  const allEmails = [...new Set(rows.flatMap((r) => r.emails))];
  const allPhones = [...new Set(rowPoints.flat().filter((p) => p.kind === 'phone').map((p) => p.canonical))];
  const existing = new Set<string>();
  for (const [kind, values] of [['email', allEmails], ['phone', allPhones]] as const) {
    if (values.length === 0) continue;
    const found = await tx
      .select({ v: cp.valueCanonical })
      .from(cp)
      .where(and(eq(cp.kind, kind), isNull(cp.platform), inArray(cp.valueCanonical, values)));
    for (const f of found) existing.add(`${kind}:${f.v}`);
  }
  const key = workspaceKey('suppression', job.workspaceId);
  const fpByEmail = new Map(allEmails.map((e) => [e, fingerprint(key, 'email', e)]));
  const suppressed = new Set<string>();
  if (allEmails.length > 0) {
    const s = schema.suppression;
    const res = await tx
      .select({ fp: s.fingerprint })
      .from(s)
      .where(and(eq(s.channel, 'email'), inArray(s.fingerprint, [...fpByEmail.values()])));
    const hit = new Set(res.map((r) => Buffer.from(r.fp).toString('hex')));
    for (const [e, fp] of fpByEmail) if (hit.has(fp.toString('hex'))) suppressed.add(e);
  }

  // Classify in file order: a row is "fresh" when none of its points exists or appeared earlier.
  // A row with a LinkedIn address never is: `upsertPerson` matches the profile and keeps it.
  const seen = new Set<string>();
  const plan = rows.map((row, i) => {
    const points = rowPoints[i]!;
    const keys = points.map((p) => `${p.kind}:${p.canonical}`);
    const fresh = !savepoints && row.input.linkedinUrl === undefined && points.length > 0 && keys.every((k) => !existing.has(k) && !seen.has(k));
    const newEmails = row.emails.filter((e) => !existing.has(`email:${e}`) && !seen.has(`email:${e}`));
    for (const k of keys) seen.add(k);
    return { row, points, fresh, newEmails, personId: fresh ? randomUUID() : null as string | null, failed: false, created: fresh };
  });

  await insertNewPeople(
    tx,
    job,
    plan.filter((p) => p.fresh).map((p) => ({ row: p.row, points: p.points, personId: p.personId! })),
    orgs,
    pendingOrgs,
  );

  const createdIds: string[] = [];
  for (const p of plan) {
    if (p.fresh) continue;
    const input: UpsertPersonInput = { ...p.row.input, source: { sourceRecordId: job.sourceRecordId, method: 'csv_import' } };
    let res: { personId: string; created: boolean };
    if (savepoints) {
      try {
        res = await tx.transaction((sp) => upsertPerson(sp, input));
      } catch {
        // Database messages can quote row values: report a fixed message, never the error text.
        addError(t, { line: p.row.line, message: 'row could not be saved' });
        p.failed = true;
        continue;
      }
    } else {
      res = await upsertPerson(tx, input);
    }
    p.personId = res.personId;
    p.created = res.created;
    if (res.created) createdIds.push(res.personId);
  }

  const grants: { email: string; line: number }[] = [];
  for (const p of plan) {
    if (p.failed) continue;
    if (p.created) t.created++;
    else t.updated++;
    for (const e of p.newEmails) if (!suppressed.has(e)) grants.push({ email: e, line: p.row.line });
    if (p.row.emails.some((e) => suppressed.has(e))) {
      t.errors.suppressedCount++;
      if (t.errors.suppressed.length < MAX_REPORTED) t.errors.suppressed.push({ line: p.row.line, personId: p.personId! });
    }
  }

  if (createdIds.length > 0 && job.raw.motion !== 'opt_in') {
    await tx.update(schema.person).set({ motion: job.raw.motion }).where(inArray(schema.person.id, createdIds));
  }

  if (grants.length > 0) {
    const points = await tx
      .select({ id: cp.id, personId: cp.personId, v: cp.valueCanonical })
      .from(cp)
      .where(and(eq(cp.kind, 'email'), isNull(cp.platform), inArray(cp.valueCanonical, grants.map((g) => g.email))));
    const byEmail = new Map(points.map((p) => [p.v, p]));
    const a = job.raw.attestation;
    const pIds: string[] = [];
    const cpIds: string[] = [];
    const evidence: string[] = [];
    for (const g of grants) {
      const p = byEmail.get(g.email);
      if (!p) continue;
      pIds.push(p.personId);
      cpIds.push(p.id);
      evidence.push(
        JSON.stringify({
          rights: a.rights,
          sourceRecordId: job.sourceRecordId,
          importJobId: job.importJobId,
          line: g.line,
          sha256: job.raw.sha256,
        }),
      );
    }
    if (pIds.length > 0) {
      await tx.execute(sql`
        insert into permission_event
          (workspace_id, person_id, contact_point_id, channel, purpose, kind, lawful_basis, surface, evidence)
        select ${job.workspaceId}, u.person_id, u.contact_point_id, 'email', 'marketing', 'grant',
          ${a.lawfulBasis}, 'csv_import', u.evidence::jsonb
        from unnest(${arr(pIds)}::uuid[], ${arr(cpIds)}::uuid[], ${arr(evidence)}::text[]) as u(person_id, contact_point_id, evidence)`);
    }
  }
}

async function processBatch(db: Db, job: JobContext, rows: PreparedRow[], t: Totals, orgs: OrgCache): Promise<void> {
  const snapshot = (): Totals => ({ ...t, errors: { ...t.errors, rows: [...t.errors.rows], suppressed: [...t.errors.suppressed] } });
  const before = snapshot();
  const commit = async (tx: Tx) => {
    await tx
      .update(schema.importJob)
      .set({ total: t.total, created: t.created, updated: t.updated, skipped: t.skipped, errors: t.errors })
      .where(eq(schema.importJob.id, job.importJobId));
  };
  // Organizations created in this batch join the job-wide cache only once the batch commits.
  let pending: OrgCache = new Map();
  try {
    await withWorkspace(db, job.workspaceId, async (tx) => {
      await upsertRows(tx, job, rows, t, orgs, pending, false);
      await commit(tx);
    });
  } catch {
    // Fall back to one savepoint per row so a single bad row cannot sink its batch.
    Object.assign(t, before);
    pending = new Map();
    await withWorkspace(db, job.workspaceId, async (tx) => {
      await upsertRows(tx, job, rows, t, orgs, pending, true);
      await commit(tx);
    });
  }
  for (const [k, v] of pending) orgs.set(k, v);
}

/**
 * A finished import keeps no copy of the file: every imported row is in the CRM already, and a
 * stored copy would outlive an erasure of one of its people. The hash, size and row count stay.
 */
async function clearFileBytes(tx: Tx, sourceRecordId: string, rowCount: number): Promise<void> {
  await tx
    .update(schema.sourceRecord)
    .set({ raw: sql`(${schema.sourceRecord.raw} - 'contentBase64') || jsonb_build_object('rowCount', ${rowCount}::int)` })
    .where(eq(schema.sourceRecord.id, sourceRecordId));
}

/**
 * Runs import job `importJobId`. A job that already finished is left alone; a job that was
 * interrupted is re-run from the start (upserts make that safe; counters restart).
 */
export async function runImport(db: Db, payload: ImportRunPayload): Promise<void> {
  const { workspaceId, importJobId } = payload;
  const loaded = await withWorkspace(db, workspaceId, async (tx) => {
    const [row] = await tx
      .select({ status: schema.importJob.status, sourceRecordId: schema.importJob.sourceRecordId })
      .from(schema.importJob)
      .where(eq(schema.importJob.id, importJobId))
      .limit(1);
    if (!row || !row.sourceRecordId || (row.status !== 'queued' && row.status !== 'running')) return null;
    const [src] = await tx
      .select({ raw: schema.sourceRecord.raw })
      .from(schema.sourceRecord)
      .where(eq(schema.sourceRecord.id, row.sourceRecordId))
      .limit(1);
    if (!src) return null;
    await tx
      .update(schema.importJob)
      .set({ status: 'running', total: 0, created: 0, updated: 0, skipped: 0, errors: null })
      .where(eq(schema.importJob.id, importJobId));
    return { sourceRecordId: row.sourceRecordId, raw: src.raw as CsvSourceRaw };
  });
  if (!loaded) return;
  const job: JobContext = { importJobId, workspaceId, ...loaded };
  const t: Totals = { total: 0, created: 0, updated: 0, skipped: 0, errors: { rows: [], errorCount: 0, suppressed: [], suppressedCount: 0 } };

  try {
    const buf = Buffer.from(job.raw.contentBase64, 'base64');
    const orgs: OrgCache = new Map();
    let batch: PreparedRow[] = [];
    for await (const row of streamCsv(buf, { delimiter: job.raw.delimiter, hasHeader: job.raw.hasHeader })) {
      t.total++;
      const p = prepareRow(row.cells, job.raw.columns, job.raw.mapping);
      if (!p.ok) addError(t, { line: row.line, message: p.message });
      else batch.push({ line: row.line, input: p.input, emails: p.emails });
      if (batch.length >= IMPORT_BATCH_SIZE) {
        await processBatch(db, job, batch, t, orgs);
        batch = [];
      }
    }
    await processBatch(db, job, batch, t, orgs);
  } catch (err) {
    // Never the error text: database messages can quote row values.
    const message = err instanceof Error && err.name === 'CsvError' ? err.message.slice(0, 300) : 'import failed';
    console.error(`[import] job ${importJobId} failed: ${err instanceof Error ? err.name : 'error'}`);
    await withWorkspace(db, workspaceId, async (tx) => {
      await clearFileBytes(tx, job.sourceRecordId, t.total);
      await tx
        .update(schema.importJob)
        .set({ status: 'failed', total: t.total, created: t.created, updated: t.updated, skipped: t.skipped, errors: { ...t.errors, fatal: message } })
        .where(eq(schema.importJob.id, importJobId));
      await emitEvent(tx, workspaceId, {
        type: 'import.failed',
        actor: SYSTEM_ACTOR,
        entityType: 'import_job',
        entityId: importJobId,
        payload: { importJobId },
      });
    });
    return;
  }

  await withWorkspace(db, workspaceId, async (tx) => {
    await clearFileBytes(tx, job.sourceRecordId, t.total);
    await tx
      .update(schema.importJob)
      .set({ status: 'succeeded', updatedAt: sql`now()` })
      .where(eq(schema.importJob.id, importJobId));
    await emitEvent(tx, workspaceId, {
      type: 'import.completed',
      actor: SYSTEM_ACTOR,
      entityType: 'import_job',
      entityId: importJobId,
      payload: {
        importJobId,
        sourceRecordId: job.sourceRecordId,
        total: t.total,
        created: t.created,
        updated: t.updated,
        skipped: t.skipped,
        suppressed: t.errors.suppressedCount,
      },
    });
  });
}
