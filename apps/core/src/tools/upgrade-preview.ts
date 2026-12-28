// What an update of an installed module would bring, for the person who is asked about it. It only reads: the new
// package stays in memory, and nothing is written to the disk or the database.
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { ZtrError, moduleOf, type ManifestV1 } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { assertNotBuiltin } from './builtin.js';
import { MAX_PACKAGE_BYTES, fetchBytes, fetchPackage } from './fetch.js';
import { FILES_MISSING, authorityOf, isFilesMissing, loadIndex, newAuthority, permissionWords, pickVersion, readInstalledManifest, toolDir, type Authority, type ToolRuntime } from './install.js';
import { InstallSettings, UPDATE_STOPPED, lockModule } from './lifecycle.js';
import { readPackageManifest } from './package.js';
import { assertInstallable, compareVersions, packageBesideIndex, type IndexVersion } from './registry-index.js';

/** What the person reads: the module, both versions and what the new one may do that the old one may not. */
export interface ToolUpdate {
  id: string;
  /** "Booking"; of a tool that is part of a module "VoyCiv, part of Cold Email". */
  name: string;
  from: string;
  /** The same as `from` when only its files are fetched again. */
  to: string;
  /** Null: the new package could not be read, so nobody knows yet. */
  adds: Authority | null;
}

/** What the yes is for. When one of these changed, the person said yes to something else. */
export interface UpdateBasis {
  from: string | null;
  /** SHA-256 of the package the list has for the version asked about; null when it no longer offers it. */
  package: string | null;
}

/**
 * The update that `tools.upgrade` with this input would make, or null when it would change nothing. Throws what
 * `upgradeTool` throws for a module or version that is not there. It decides as `upgradeTool` does (lifecycle.ts)
 * and holds the same locks (of the whole module, because the update installs what is missing of it), so the answer stays true until the transaction ends.
 */
export async function previewUpdate(tx: Tx, rt: ToolRuntime, input: { id: string; version?: string | undefined }): Promise<{ update: ToolUpdate; basis: UpdateBasis } | null> {
  assertNotBuiltin(input.id);
  await lockModule(tx, input.id);
  const row = await installed(tx, input.id);
  if (!row) throw new ZtrError('not_found', `tool "${input.id}" is not installed`);
  const loaded = await loadIndex(rt);
  assertInstallable(loaded);
  const { mod, v } = pickVersion(loaded.index, input.id, input.version);
  const order = compareVersions(v.version, row.version);
  // An older version: `upgradeTool` refuses it.
  if (order < 0) return null;

  const dir = toolDir(rt, row.toolId, row.version);
  const old = await readInstalledManifest(dir).catch((err: unknown) => {
    if (isFilesMissing(err) || (err instanceof ZtrError && err.code === 'tool_incompatible')) return null;
    throw err;
  });
  const settings = InstallSettings.parse(row.settings ?? {});
  const lost = settings.loadFailed?.includes(FILES_MISSING) ?? false;
  const broken = old === null || lost || settings.loadFailed === UPDATE_STOPPED || settings.incompatible;
  if (order === 0 && !broken) return null;

  const next = await packageManifest(rt, input.id, v);
  // Files that were lost may do again what the same package was allowed to. Without anything to compare with,
  // everything counts as new, as the update itself sees it.
  const before = old !== null && !lost ? old : row.checksum === v.sha256 ? next : null;
  // While earlier new permissions still wait, they count as new here too.
  const allowed = settings.reapproval ? (settings.allowed ?? null) : before && authorityOf(before);
  const whole = moduleOf(input.id);
  const wholeName = whole === input.id ? undefined : (loaded.index.tools.find((t) => t.id === whole)?.name ?? whole);
  return {
    update: { id: input.id, name: wholeName === undefined ? mod.name : `${mod.name}, part of ${wholeName}`, from: row.version, to: v.version, adds: next && newAuthority(allowed, next) },
    basis: { from: row.version, package: v.sha256 },
  };
}

/** The basis of a waiting request as it is now, under the lock the update takes next. */
export async function updateBasis(tx: Tx, rt: ToolRuntime, input: { id: string; version: string }): Promise<UpdateBasis> {
  await lockModule(tx, input.id);
  const row = await installed(tx, input.id);
  const { index } = await loadIndex(rt);
  const listed = index.tools.find((t) => t.id === input.id)?.versions.find((v) => v.version === input.version);
  return { from: row?.version ?? null, package: listed?.sha256 ?? null };
}

async function installed(tx: Tx, id: string): Promise<typeof schema.toolInstall.$inferSelect | undefined> {
  const t = schema.toolInstall;
  const [row] = await tx.select().from(t).where(eq(t.toolId, id)).limit(1);
  return row;
}

/** The manifest inside the package that the list names, read in memory; null when it cannot be read or is another one. */
async function packageManifest(rt: ToolRuntime, id: string, v: IndexVersion): Promise<ManifestV1 | null> {
  const intact = (buf: Buffer): boolean => createHash('sha256').update(buf).digest('hex') === v.sha256;
  try {
    // The places `fetchTool` looks in, in the same order.
    const beside = packageBesideIndex(rt.env.ZTR_REGISTRY_URL, id, v.version);
    let buf = beside === null ? null : await fetchBytes(beside, { maxBytes: MAX_PACKAGE_BYTES }).catch(() => null);
    if (!buf || !intact(buf)) buf = await fetchPackage(v, rt.fetch ?? {});
    if (!intact(buf)) return null;
    const m = await readPackageManifest(buf);
    return m.id === id && m.version === v.version ? m : null;
  } catch {
    return null;
  }
}

/** All of it in one text: a chat client shows a person nothing else before their yes. */
export function updateTitle(u: ToolUpdate): string {
  const name = moduleOf(u.id) === u.id ? `the module ${u.name}` : `${u.name},`;
  const what = u.from === u.to ? `Fetch the files of ${name} ${u.to} again` : `Update ${name} from ${u.from} to ${u.to}`;
  if (u.adds === null) {
    return `${what}. Its permissions are not known yet, because its package could not be read. If it asks for new ones, it stays paused until they are allowed.`;
  }
  const asks = permissionWords(u.adds);
  return `${what}. It asks for ${asks.length === 0 ? 'no new permissions' : `new permissions: ${asks.join(', ')}`}.`;
}
