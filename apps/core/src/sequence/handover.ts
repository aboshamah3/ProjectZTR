// What core remembers about people it handed to a sequencing tool when the tool's answer never came, or the
// approval did not commit: one row per person and launch in `tool_kv`, under the launch's sender tool.
//
// The marks are committed on a connection of their own right before the tool is called, and deleted in the
// approval's own transaction once that approval succeeds. So a mark that is there means: the tool may have this
// person, and core has no other record of it. While `stoppedAt` is missing the tool may still write to them; with
// it, the tool no longer does. A mark names people by id only: no address and no text.
import { sql, type SQL } from 'drizzle-orm';
import { HTTP_STATUS, ZtrError, type ErrorCode } from '@ztr/sdk';
import { withWorkspace, type Db, type Tx } from '@ztr/db';

const PREFIX = 'handover:';
/** Marks written or changed by one statement; a launch has up to 50,000 people. */
const BATCH = 2_000;

export interface HandoverMark {
  launchId: string;
  personId: string;
  /** The person's `externalRef` at the tool (`launchEnrolmentIdFor`). */
  enrolmentId: string;
  /** The address the tool got. */
  contactPointId: string;
  /** The launch's approved content hash. */
  contentHash: string;
  /** When the person was about to be handed over first (ISO time). */
  at: string;
  /** Since when the tool no longer writes to them (ISO time). */
  stoppedAt?: string;
}

export const handoverKey = (personId: string, launchId: string): string => `${PREFIX}${personId}:${launchId}`;

/** True when `key` is a mark, of anybody. */
export const isMark = (key: SQL): SQL =>
  sql`(${key} between ${PREFIX}::text || '00000000-' and ${PREFIX}::text || 'ffffffff-ffff-ffff-ffff-ffffffffffff:ffffffff-ffff-ffff-ffff-ffffffffffff' and starts_with(${key}, ${PREFIX}::text))`;

/**
 * True when `key` (a `tool_kv.key`) is a mark of `personId`. Bounds of the same length and shape instead of a
 * prefix match, so that the table's primary key serves it in any collation.
 */
export const isMarkOf = (key: SQL, personId: SQL): SQL =>
  sql`(${key} between ${PREFIX}::text || ${personId} || ':00000000-0000-0000-0000-000000000000' and ${PREFIX}::text || ${personId} || ':ffffffff-ffff-ffff-ffff-ffffffffffff' and starts_with(${key}, ${PREFIX}::text || ${personId} || ':'))`;

/**
 * The marks of a launch, by person. One lookup in the primary key per recipient: `offset 0` keeps the planner from
 * joining the whole table, which takes minutes for a launch of 50,000.
 */
export async function launchMarks(tx: Tx, launchId: string): Promise<Map<string, HandoverMark>> {
  const res = await tx.execute<{ value: HandoverMark }>(sql`
    select k.value from campaign_launch l
      cross join lateral jsonb_array_elements(l.senders) s
      join campaign_launch_recipient r on r.launch_id = l.id
      cross join lateral (
        select value from tool_kv where tool_id = s->>'toolId' and key = ${PREFIX}::text || r.person_id || ':' || r.launch_id offset 0
      ) k
     where l.id = ${launchId}::uuid and s->>'via' = 'tool'`);
  return new Map(res.rows.map((r) => [r.value.personId, r.value]));
}

/** True while the tool may still write to somebody of `marks`. */
export const anyOpen = (marks: ReadonlyMap<string, HandoverMark>): boolean => [...marks.values()].some((m) => m.stoppedAt === undefined);

/**
 * Writes the marks that are not there yet, all in one committed transaction of their own, and returns the people
 * they are for. A mark of an earlier attempt stays as it is.
 */
export async function writeMarks(db: Db, workspaceId: string, toolId: string, marks: readonly HandoverMark[]): Promise<string[]> {
  if (marks.length === 0) return [];
  return withWorkspace(db, workspaceId, async (tx) => {
    const written: string[] = [];
    for (let i = 0; i < marks.length; i += BATCH) {
      const rows = marks.slice(i, i + BATCH).map((value) => ({ key: handoverKey(value.personId, value.launchId), value }));
      const res = await tx.execute<{ person_id: string }>(sql`
        insert into tool_kv (workspace_id, tool_id, key, value)
        select ${workspaceId}, ${toolId}, x.key, x.value from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as x(key text, value jsonb)
        on conflict (workspace_id, tool_id, key) do nothing
        returning value->>'personId' as person_id`);
      written.push(...res.rows.map((r) => r.person_id));
    }
    return written;
  });
}

const keysOf = (launchId: string, personIds: readonly string[]): SQL =>
  sql`(select jsonb_array_elements_text(${JSON.stringify(personIds.map((id) => handoverKey(id, launchId)))}::jsonb))`;

/** Deletes the marks of these people: core knows now what became of them. */
export async function deleteMarks(tx: Tx, toolId: string, launchId: string, personIds: readonly string[]): Promise<void> {
  for (let i = 0; i < personIds.length; i += BATCH) {
    await tx.execute(sql`delete from tool_kv where tool_id = ${toolId} and key in ${keysOf(launchId, personIds.slice(i, i + BATCH))}`);
  }
}

/** Records that the tool no longer writes to these people. They may have got the first message, so the marks stay. */
export async function stopMarks(tx: Tx, toolId: string, launchId: string, personIds: readonly string[], at: Date): Promise<void> {
  for (let i = 0; i < personIds.length; i += BATCH) {
    await tx.execute(sql`
      update tool_kv set value = value || jsonb_build_object('stoppedAt', ${at.toISOString()}::text), updated_at = now()
       where tool_id = ${toolId} and key in ${keysOf(launchId, personIds.slice(i, i + BATCH))} and not (value ? 'stoppedAt')`);
  }
}

/** Erasure: deletes every tool's marks of these people; returns how many. */
export async function forgetMarks(tx: Tx, personIds: readonly string[]): Promise<number> {
  const res = await tx.execute(sql`
    delete from tool_kv k using jsonb_array_elements_text(${JSON.stringify(personIds)}::jsonb) p(id) where ${isMarkOf(sql`k.key`, sql`p.id`)}`);
  return res.rowCount ?? 0;
}

/** `details.reason` of the error of a hand-over nobody can be sure about. */
export const MAYBE_HANDED_OVER = 'maybe_handed_over';

/** Without `details.handedOver`, a provider that answers with one of these refused before it took anybody. */
const REFUSED: ReadonlySet<string> = new Set(['invalid_input', 'invalid_credentials', 'forbidden', 'quota_exhausted', 'not_found']);

type Failure = { code?: unknown; message?: unknown; details?: unknown } | null | undefined;
// By shape: a tool bundles its own copy of the SDK.
const detailsOf = (err: unknown): Record<string, unknown> => {
  const d = (err as Failure)?.details;
  return d !== null && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, unknown>) : {};
};

/** True when a failed `start` certainly took nobody. */
export function nobodyTaken(err: unknown): boolean {
  const { handedOver } = detailsOf(err);
  if (typeof handedOver === 'boolean') return !handedOver;
  return REFUSED.has(String((err as Failure)?.code));
}

/**
 * The error of a hand-over that failed when the tool may have the people already. It keeps the code; an error
 * without one (a crash, the database) becomes `outcome_unknown`.
 */
export function maybeHandedOver(err: unknown, toolName: string): ZtrError {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
  const known = typeof code === 'string' && Object.hasOwn(HTTP_STATUS, code);
  const plain = `${toolName} may already have these people and may be writing to them. Approve this launch again without changing it, or cancel it.`;
  return new ZtrError(known ? (code as ErrorCode) : 'outcome_unknown', plain, {
    ...detailsOf(err),
    reason: MAYBE_HANDED_OVER,
    plain,
    handedOver: true,
    // Only a coded error says something for a person; a database error would show its query.
    ...(known && typeof message === 'string' ? { cause: message.slice(0, 200) } : {}),
  });
}
