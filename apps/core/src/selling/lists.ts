import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';

const Op = z.enum(['eq', 'neq', 'in', 'gt', 'lt', 'exists']);
type Op = z.infer<typeof Op>;
const Field = z.enum(['country', 'organization.domain', 'stage', 'source', 'verification_state', 'created_at', 'has_reply', 'search']);
type Field = z.infer<typeof Field>;

const TEXT_OPS: Op[] = ['eq', 'neq', 'in', 'exists'];
/** The fixed field table: allowed operators and value kind per field. */
const FIELD_RULES: Record<Field, { ops: Op[]; kind: 'text' | 'boolean' | 'timestamp' }> = {
  country: { ops: TEXT_OPS, kind: 'text' },
  'organization.domain': { ops: TEXT_OPS, kind: 'text' },
  stage: { ops: TEXT_OPS, kind: 'text' },
  source: { ops: TEXT_OPS, kind: 'text' },
  verification_state: { ops: TEXT_OPS, kind: 'text' },
  created_at: { ops: ['eq', 'gt', 'lt'], kind: 'timestamp' },
  has_reply: { ops: ['eq', 'neq', 'exists'], kind: 'boolean' },
  // The People list's search box (`people.list` q): name or email, substring or trigram.
  search: { ops: ['eq'], kind: 'text' },
};

const isoDate = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'must be a date string');

const Cond = z
  .object({
    field: Field,
    op: Op,
    value: z.union([z.string().max(500), z.boolean(), z.array(z.string().max(500)).min(1).max(1000)]).optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    const rule = FIELD_RULES[c.field];
    const bad = (message: string) => ctx.addIssue({ code: 'custom', message, path: ['value'] });
    if (!rule.ops.includes(c.op)) {
      ctx.addIssue({ code: 'custom', message: `operator "${c.op}" is not valid for "${c.field}"`, path: ['op'] });
      return;
    }
    if (c.op === 'exists') {
      if (c.value !== undefined && typeof c.value !== 'boolean') bad('exists takes an optional boolean');
      return;
    }
    if (c.op === 'in') {
      if (!Array.isArray(c.value) || rule.kind !== 'text') bad('in takes a list of strings');
      return;
    }
    if (rule.kind === 'boolean') {
      if (typeof c.value !== 'boolean') bad('value must be a boolean');
    } else if (typeof c.value !== 'string') {
      bad('value must be a string');
    } else if (rule.kind === 'timestamp' && !isoDate.safeParse(c.value).success) {
      bad('value must be a date string');
    }
  });

export const ContactListFilter = z
  .object({ all: z.array(Cond).max(50).optional(), any: z.array(Cond).max(50).optional() })
  .strict();
export type ContactListFilter = z.infer<typeof ContactListFilter>;
type Cond = z.infer<typeof Cond>;

/** `<column> <op> <bind>`; the column is from the fixed table, every value is a bind parameter. */
function scalar(col: SQL, kind: 'text' | 'timestamp', c: Cond, positive: boolean): SQL {
  const cast = kind === 'timestamp' ? sql`::timestamptz` : sql`::text`;
  switch (c.op) {
    case 'eq':
      return sql`${col} = ${c.value as string}${cast}`;
    case 'neq':
      return positive ? sql`${col} <> ${c.value as string}${cast}` : sql`${col} = ${c.value as string}${cast}`;
    case 'in':
      return sql`${col} in (${sql.join((c.value as string[]).map((v) => sql`${v}::text`), sql`, `)})`;
    case 'gt':
      return sql`${col} > ${c.value as string}${cast}`;
    case 'lt':
      return sql`${col} < ${c.value as string}${cast}`;
    case 'exists':
      return sql`${col} is not null`;
  }
}

/** A condition over rows related to the person (`from ... where join`): `exists`, or `not exists` for negations. */
function related(from: SQL, col: SQL, c: Cond): SQL {
  const negate = c.op === 'neq' || (c.op === 'exists' && c.value === false);
  const inner = c.op === 'neq' ? scalar(col, 'text', { ...c, op: 'eq' }, false) : scalar(col, 'text', c, true);
  return negate ? sql`not exists (select 1 ${from} and ${inner})` : sql`exists (select 1 ${from} and ${inner})`;
}

function compileCond(c: Cond): SQL {
  switch (c.field) {
    case 'country':
      return c.op === 'exists' && c.value === false ? sql`p.country is null` : scalar(sql`p.country`, 'text', c, true);
    case 'created_at':
      return scalar(sql`p.created_at`, 'timestamp', c, true);
    case 'organization.domain':
      return related(
        sql`from affiliation a join organization_record o on o.id = a.organization_id where a.person_id = p.id and a.ended_at is null`,
        sql`o.domain`,
        c,
      );
    case 'stage':
      return related(
        sql`from deal op join pipeline_stage st on st.id = op.stage_id where op.person_id = p.id`,
        sql`st.name`,
        c,
      );
    case 'source':
      return related(
        sql`from field_assertion fa join source_record sr on sr.id = fa.source_record_id where fa.entity_type = 'person' and fa.entity_id = p.id`,
        sql`sr.source`,
        c,
      );
    case 'verification_state':
      return related(sql`from contact_point cp where cp.person_id = p.id`, sql`cp.verification_state`, c);
    case 'search': {
      const q = String(c.value ?? '').trim().toLowerCase();
      const like = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      return sql`p.id in (
        select pn.id from person pn where pn.display_name ilike ${like} or ${q} <% pn.display_name
        union
        select cp.person_id from contact_point cp
         where cp.kind = 'email' and (cp.value_canonical like ${like} or ${q} <% cp.value_canonical)
        union
        select a.person_id from affiliation a join organization_record o on o.id = a.organization_id
         where a.ended_at is null and (o.name ilike ${like} or o.domain ilike ${like})
      )`;
    }
    case 'has_reply': {
      const has = c.op === 'exists' ? c.value !== false : c.op === 'eq' ? c.value === true : c.value === false;
      const q = sql`exists (select 1 from message m join conversation cv on cv.id = m.conversation_id where cv.person_id = p.id and m.direction = 'in')`;
      return has ? q : sql`not ${q}`;
    }
  }
}

/** Parses untrusted JSON into a filter; throws `invalid_input` with Zod issues. */
export function parseFilter(raw: unknown): ContactListFilter {
  const r = ContactListFilter.safeParse(raw);
  if (!r.success) throw new ZtrError('invalid_input', 'invalid list filter', r.error.issues);
  return r.data;
}

/** Compiles a validated filter to a parameterized WHERE fragment over `person p`. */
export function compileFilter(filter: ContactListFilter): SQL {
  const parts: SQL[] = [
    sql`p.erased_at is null`,
    sql`not exists (select 1 from entity_redirect r where r.entity_type = 'person' and r.from_id = p.id and r.undone_at is null)`,
  ];
  if (filter.all?.length) parts.push(sql`(${sql.join(filter.all.map(compileCond), sql` and `)})`);
  if (filter.any?.length) parts.push(sql`(${sql.join(filter.any.map(compileCond), sql` or `)})`);
  return sql.join(parts, sql` and `);
}

export async function matchingPersonIds(tx: Tx, filter: ContactListFilter): Promise<string[]> {
  const res = await tx.execute<{ id: string }>(
    sql`select p.id from person p where ${compileFilter(filter)} order by p.created_at, p.id`,
  );
  return res.rows.map((r) => r.id);
}

export async function previewContactList(
  tx: Tx,
  filter: ContactListFilter,
  limit: number,
): Promise<{ count: number; sample: { id: string; displayName: string | null }[] }> {
  const where = compileFilter(filter);
  const c = await tx.execute<{ n: string }>(sql`select count(*)::text as n from person p where ${where}`);
  const s = await tx.execute<{ id: string; display_name: string | null }>(
    sql`select p.id, p.display_name from person p where ${where} order by p.created_at desc, p.id desc limit ${limit}`,
  );
  return { count: Number(c.rows[0]?.n ?? 0), sample: s.rows.map((r) => ({ id: r.id, displayName: r.display_name })) };
}

/** Most people a fixed list holds. */
export const MAX_FIXED_LIST = 5000;

/** Writes `personIds` as the list's next snapshot version (the list row is locked by the caller). */
async function writeSnapshot(tx: Tx, listId: string, current: number, personIds: string[]): Promise<{ version: number; count: number }> {
  const version = current + 1;
  await tx.insert(schema.contactListSnapshot).values({
    workspaceId: sql`current_setting('app.workspace_id')` as unknown as string,
    listId,
    version,
    personIds,
  });
  await tx.execute(sql`update contact_list set snapshot_version = ${version}, updated_at = now() where id = ${listId}::uuid`);
  return { version, count: personIds.length };
}

/** The ids of a fixed list's latest snapshot, in their stored order. */
async function latestSnapshotIds(tx: Tx, listId: string): Promise<string[]> {
  const res = await tx.execute<{ person_ids: string[] }>(
    sql`select person_ids from contact_list_snapshot where list_id = ${listId}::uuid order by version desc limit 1`,
  );
  return res.rows[0]?.person_ids ?? [];
}

/** Of `ids`, the people that still exist in this workspace (not erased, not merged away), in input order. */
export async function livePeople(tx: Tx, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const res = await tx.execute<{ id: string }>(sql`
    select p.id from person p
     where p.id = any(${`{${ids.join(',')}}`}::uuid[])
       and ${compileFilter({})}
  `);
  const live = new Set(res.rows.map((r) => r.id));
  return [...new Set(ids)].filter((id) => live.has(id));
}

async function lockList(tx: Tx, listId: string): Promise<{ filter: unknown; snapshot_version: number; kind: 'live' | 'fixed' }> {
  const res = await tx.execute<{ filter: unknown; snapshot_version: number; kind: 'live' | 'fixed' }>(
    sql`select filter, snapshot_version, kind from contact_list where id = ${listId}::uuid for update`,
  );
  const row = res.rows[0];
  if (!row) throw new ZtrError('not_found', `list "${listId}" not found`);
  return row;
}

/**
 * Freezes the list's current membership as the next snapshot version: a live list's filter
 * matches, a fixed list's latest members (people erased or merged away since are left out).
 */
export async function snapshotContactList(tx: Tx, listId: string): Promise<{ version: number; count: number }> {
  const row = await lockList(tx, listId);
  const ids =
    row.kind === 'fixed'
      ? await livePeople(tx, await latestSnapshotIds(tx, listId))
      : await matchingPersonIds(tx, parseFilter(row.filter));
  return writeSnapshot(tx, listId, row.snapshot_version, ids);
}

export const LIVE_LIST_MESSAGE = 'this list follows a filter; change the filter or make a fixed list';

/**
 * Changes a fixed list's members by hand and writes the result as the next snapshot version.
 * `add` appends people of this workspace not yet in it; `remove` takes them out. A live list is
 * `invalid_input`. Unknown, erased or merged-away ids are reported as `skipped`.
 */
export async function changeFixedList(
  tx: Tx,
  listId: string,
  personIds: string[],
  op: 'add' | 'remove',
): Promise<{ version: number; count: number; changed: number; skipped: string[] }> {
  const row = await lockList(tx, listId);
  if (row.kind !== 'fixed') throw new ZtrError('invalid_input', LIVE_LIST_MESSAGE, { fields: ['listId'] });
  const current = await livePeople(tx, await latestSnapshotIds(tx, listId));
  const wanted = [...new Set(personIds.map((id) => id.toLowerCase()))];
  let next: string[];
  let skipped: string[];
  if (op === 'add') {
    const valid = await livePeople(tx, wanted.filter(isUuidLike));
    const validSet = new Set(valid);
    skipped = wanted.filter((id) => !validSet.has(id));
    const have = new Set(current);
    next = [...current, ...valid.filter((id) => !have.has(id))];
    if (next.length > MAX_FIXED_LIST) {
      throw new ZtrError('invalid_input', `a fixed list holds at most ${MAX_FIXED_LIST} people`, { fields: ['personIds'] });
    }
  } else {
    const drop = new Set(wanted);
    next = current.filter((id) => !drop.has(id));
    const had = new Set(current);
    skipped = wanted.filter((id) => !had.has(id));
  }
  const r = await writeSnapshot(tx, listId, row.snapshot_version, next);
  return { ...r, changed: Math.abs(next.length - current.length), skipped };
}

/** Creates the first snapshot (version 1) of a new fixed list from `personIds`; returns the ids not saved. */
export async function seedFixedList(tx: Tx, listId: string, personIds: string[]): Promise<{ count: number; skipped: string[] }> {
  const wanted = [...new Set(personIds.map((id) => id.toLowerCase()))];
  const valid = await livePeople(tx, wanted.filter(isUuidLike));
  const validSet = new Set(valid);
  await writeSnapshot(tx, listId, 0, valid);
  return { count: valid.length, skipped: wanted.filter((id) => !validSet.has(id)) };
}

/** A fixed list's members for a preview: count and the newest-added sample. */
export async function previewFixedList(
  tx: Tx,
  listId: string,
  limit: number,
): Promise<{ count: number; sample: { id: string; displayName: string | null }[] }> {
  const ids = await livePeople(tx, await latestSnapshotIds(tx, listId));
  const pick = ids.slice(-limit).reverse();
  if (pick.length === 0) return { count: ids.length, sample: [] };
  const res = await tx.execute<{ id: string; display_name: string | null }>(
    sql`select p.id, p.display_name from person p where p.id = any(${`{${pick.join(',')}}`}::uuid[])`,
  );
  const names = new Map(res.rows.map((r) => [r.id, r.display_name]));
  return { count: ids.length, sample: pick.map((id) => ({ id, displayName: names.get(id) ?? null })) };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isUuidLike = (id: string) => UUID_RE.test(id);
