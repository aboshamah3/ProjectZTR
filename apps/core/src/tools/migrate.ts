// Tool migrations: run as ztr_owner inside schema `tool_<id>` and checked against the same
// conformance rules core's own tables pass. The applied migration number is kept in
// the schema's comment, so no bookkeeping table sits inside `tool_*` (where conformance would
// reject it) and none is added to `public`.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import type { Tx } from '@ztr/db';

const MIGRATION_FILE = /^(\d{4})_[A-Za-z0-9_.-]+\.sql$/;
const COMMENT_PREFIX = 'ztr:schema_version=';

/** `tool_<id with "-" replaced by "_">`; ids are `[a-z][a-z0-9-]{1,40}` (ManifestV1). */
export function toolSchemaName(toolId: string): string {
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(toolId)) throw new ZtrError('invalid_input', `invalid tool id "${toolId}"`);
  return `tool_${toolId.replaceAll('-', '_')}`;
}

export interface ToolMigration {
  number: number;
  name: string;
  path: string;
}

/** Migrations shipped in `<dir>/migrations`, in number order (none when the folder is absent). */
export async function listToolMigrations(dir: string): Promise<ToolMigration[]> {
  const folder = join(dir, 'migrations');
  const names = await readdir(folder).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [] as string[];
    throw err;
  });
  const out: ToolMigration[] = [];
  for (const name of names) {
    const m = MIGRATION_FILE.exec(name);
    if (!m) continue;
    out.push({ number: Number.parseInt(m[1]!, 10), name, path: join(folder, name) });
  }
  out.sort((a, b) => a.number - b.number);
  for (let i = 1; i < out.length; i++) {
    if (out[i]!.number === out[i - 1]!.number) {
      throw new ZtrError('invalid_input', `two tool migrations share number ${out[i]!.number}`);
    }
  }
  return out;
}

/** The applied migration number of `schemaName`, or `null` when the schema does not exist. */
export async function readSchemaVersion(tx: Tx, schemaName: string): Promise<number | null> {
  const res = await tx.execute<{ comment: string | null }>(
    sql`select obj_description(oid, 'pg_namespace') as comment from pg_namespace where nspname = ${schemaName}`,
  );
  const row = res.rows[0];
  if (!row) return null;
  const c = row.comment ?? '';
  return c.startsWith(COMMENT_PREFIX) ? Number.parseInt(c.slice(COMMENT_PREFIX.length), 10) || 0 : 0;
}

/**
 * Creates the schema if needed and runs every migration numbered above the applied version,
 * on `ownerTx` (a ztr_owner transaction the caller commits or rolls back). Returns the new
 * schema version. Statements are sent unparameterised (simple protocol), one file at a time.
 */
export async function runToolMigrations(ownerTx: Tx, schemaName: string, dir: string): Promise<number> {
  const ident = sql.identifier(schemaName);
  await ownerTx.execute(sql`create schema if not exists ${ident}`);
  await ownerTx.execute(sql`grant usage on schema ${ident} to ztr_app`);
  const applied = (await readSchemaVersion(ownerTx, schemaName)) ?? 0;
  let version = applied;
  for (const m of await listToolMigrations(dir)) {
    if (m.number <= applied) continue;
    const body = await readFile(m.path, 'utf8');
    // `set_config(..., true)` is transaction-local, like SET LOCAL, and takes no bind parameters.
    await ownerTx.execute(sql.raw(`select set_config('search_path', '${schemaName}', true)`));
    try {
      await ownerTx.execute(sql.raw(body));
    } catch (err) {
      throw new ZtrError('invalid_input', `tool migration ${m.name} failed: ${(err as Error).message}`);
    }
    version = m.number;
  }
  await ownerTx.execute(sql.raw(`select set_config('search_path', '"$user", public', true)`));
  await ownerTx.execute(sql`grant select, insert, update, delete on all tables in schema ${ident} to ztr_app`);
  await ownerTx.execute(sql`grant usage, select on all sequences in schema ${ident} to ztr_app`);
  await ownerTx.execute(sql.raw(`comment on schema "${schemaName}" is '${COMMENT_PREFIX}${version}'`));
  return version;
}

type ConformanceRow = {
  name: string;
  has_workspace_id: boolean;
  relrowsecurity: boolean;
  relforcerowsecurity: boolean;
  app_policies: number;
  unique_without_workspace: string[];
};

/**
 * The rules of core's tables for every table in `schemaName`: a `workspace_id` column, RLS enabled and
 * forced, exactly one policy for ztr_app, and no unique index without `workspace_id`.
 * Returns the violations (empty when the schema conforms).
 */
export async function schemaConformance(tx: Tx, schemaName: string): Promise<string[]> {
  const res = await tx.execute<ConformanceRow>(sql`
    select
      rel.relname as name,
      exists (
        select 1 from pg_attribute a
        where a.attrelid = rel.oid and a.attname = 'workspace_id' and not a.attisdropped and a.attnotnull
      ) as has_workspace_id,
      rel.relrowsecurity,
      rel.relforcerowsecurity,
      (
        select count(*)::int from pg_policies p
        where p.schemaname = ns.nspname and p.tablename = rel.relname and 'ztr_app' = any (p.roles)
      ) as app_policies,
      coalesce((
        select array_agg(ic.relname::text order by ic.relname)
        from pg_index i
        join pg_class ic on ic.oid = i.indexrelid
        where i.indrelid = rel.oid
          and i.indisunique
          and not i.indisprimary
          and not exists (
            select 1 from pg_attribute a
            where a.attrelid = rel.oid and a.attname = 'workspace_id'
              and a.attnum = any (i.indkey::int2[])
          )
      ), '{}') as unique_without_workspace
    from pg_class rel
    join pg_namespace ns on ns.oid = rel.relnamespace
    where rel.relkind in ('r', 'p') and ns.nspname = ${schemaName}
    order by rel.relname
  `);
  return res.rows.flatMap((r) => {
    const id = `${schemaName}.${r.name}`;
    const out: string[] = [];
    if (!r.has_workspace_id) out.push(`${id}: no workspace_id text not null column`);
    if (!r.relrowsecurity) out.push(`${id}: RLS not enabled`);
    if (!r.relforcerowsecurity) out.push(`${id}: RLS not forced`);
    if (r.app_policies !== 1) out.push(`${id}: ${r.app_policies} policies for ztr_app (expected 1)`);
    for (const idx of r.unique_without_workspace) out.push(`${id}: unique index ${idx} lacks workspace_id`);
    return out;
  });
}

/** Throws `invalid_input` listing the violations when `schemaName` does not conform. */
export async function assertSchemaConforms(tx: Tx, schemaName: string): Promise<void> {
  const violations = await schemaConformance(tx, schemaName);
  if (violations.length > 0) {
    throw new ZtrError('invalid_input', `tool schema ${schemaName} fails the conformance rules`, { violations });
  }
}

/** Tables in the tool schema (for a workspace-scoped purge). */
export async function schemaTables(tx: Tx, schemaName: string): Promise<string[]> {
  const res = await tx.execute<{ name: string }>(
    sql`select tablename as name from pg_tables where schemaname = ${schemaName} order by tablename`,
  );
  return res.rows.map((r) => r.name);
}
