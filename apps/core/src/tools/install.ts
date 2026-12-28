// Installer plumbing: the tool runtime (owner database + registry env), registry lookup,
// fetch → verify → extract into ZTR_DATA_DIR/modules/<id>/<version> (install dir name kept from before the rename), and loading the entry.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ZtrError, InstalledManifestV1, ManifestV1, type ToolDef } from '@ztr/sdk';
import { createDb, createPools, type Db } from '@ztr/db';
import { redact } from '../credentials/redact.js';
import { loadEnv, type Env } from '../env.js';
import { fetchBytes, fetchPackage, MAX_PACKAGE_BYTES, type FetchFailure, type FetchOptions } from './fetch.js';
import { currentIndex, imageIndex, type CurrentList, type ListRuntime } from './live-list.js';
import { verifyAndExtract } from './package.js';
import { coreApiSatisfied } from './core-api.js';
import {
  assertInstallable,
  newestForCore,
  packageBesideIndex,
  type IndexTool,
  type IndexVersion,
  type LoadedRegistry,
  type RegistryEnv,
  type RegistryIndex,
} from './registry-index.js';

/** What the tool actions need beyond `ExecuteDeps`: the ztr_owner database and the registry env. */
export interface ToolRuntime {
  /** Connects as ztr_owner: tool migrations and schema drops run here. */
  ownerDb: Db;
  env: RegistryEnv & Pick<Env, 'ZTR_DATA_DIR'>;
  /** Tests only: a resolver, a shorter limit and an agent for a local server. */
  fetch?: Pick<FetchOptions, 'lookup' | 'timeoutMs' | 'agent'>;
  /** Tests only: throwaway keys and another place for the bundled list. */
  list?: ListRuntime['list'];
}

let defaultRuntime: ToolRuntime | undefined;

/**
 * The process runtime built from the environment on first use (the owner pool is lazy and
 * opens no connection until a tool action runs). Tests and the app may pass their own.
 */
export function toolRuntimeFromEnv(): ToolRuntime {
  if (!defaultRuntime) {
    const env = loadEnv();
    const pools = createPools(env);
    void pools.app.end();
    if (!pools.owner) throw new ZtrError('unavailable', 'DATABASE_URL_MIGRATE is required for tool installs');
    defaultRuntime = { ownerDb: createDb(pools.owner), env };
  }
  return defaultRuntime;
}

/**
 * Installed files live in `<ZTR_DATA_DIR>/modules/<id>/<version>`. The directory keeps its name from
 * before the package-format rename: the data volume holds it, and an older core (a rollback) finds
 * its files there.
 */
export const INSTALL_DIR_NAME = 'modules';

export function toolsRoot(rt: ToolRuntime): string {
  return resolve(rt.env.ZTR_DATA_DIR, INSTALL_DIR_NAME);
}

export function toolDir(rt: ToolRuntime, id: string, version: string): string {
  return join(toolsRoot(rt), id, version);
}

/**
 * The list this server was built or configured with (`ZTR_REGISTRY_URL`). It changes only when the owner
 * updates ZTR or its settings, so it is the one list whose code may arrive without a click.
 */
export async function loadImageIndex(rt: ToolRuntime): Promise<CurrentList> {
  return imageIndex(rt);
}

/**
 * The list a person sees and installs from: a newer one than the image's when core has found one
 * (live-list.ts). What it offers comes to this server only when they ask for it.
 */
export async function loadIndex(rt: ToolRuntime): Promise<CurrentList> {
  return currentIndex(rt);
}

/** The index entry and version to install; `version` defaults to the newest that fits this core. */
export function pickVersion(
  index: RegistryIndex,
  id: string,
  version?: string,
): { mod: IndexTool; v: IndexVersion } {
  const mod = index.tools.find((m) => m.id === id);
  if (!mod) throw new ZtrError('not_found', `tool "${id}" is not in the registry`);
  if (mod.status !== 'published' || mod.versions.length === 0) {
    throw new ZtrError('unavailable', `tool "${id}" is planned and has no published version yet`);
  }
  if (version === undefined) {
    const newest = newestForCore(mod.versions);
    if (!newest) {
      throw new ZtrError('tool_incompatible', `tool "${id}" has no version that works with this version of ProjectZTR; update ProjectZTR, then try again`);
    }
    return { mod, v: newest };
  }
  const v = mod.versions.find((x) => x.version === version);
  if (!v) throw new ZtrError('not_found', `tool "${id}" has no version ${version}`);
  if (!coreApiSatisfied(v.coreApi)) {
    throw new ZtrError(
      'tool_incompatible',
      `tool "${id}" ${version} does not work with this version of ProjectZTR; leave the version out to get the newest one that does`,
    );
  }
  return { mod, v };
}

async function exists(p: string): Promise<boolean> {
  return stat(p).then(
    () => true,
    () => false,
  );
}

/** The manifest at the root of a tool package and of its installed directory. */
export const MANIFEST_FILE = 'tool.json';
/**
 * Error message and paused reason of an installed tool this core cannot load as it is: one built
 * for another tool API (`coreApi`, e.g. `^1`).
 */
export const NEEDS_UPGRADE = 'needs an upgrade for this version of ProjectZTR';
/**
 * Paused reason of an installed tool without files on this server (a backup restored elsewhere holds
 * none). `tools.install` and `tools.upgrade` fetch them again. The web app and restore.sh look for it.
 */
export const FILES_MISSING = 'tool files are missing';

/** The error of a call that needs the files of an installed tool, when there are none. */
export function filesMissingError(): ZtrError {
  return new ZtrError('unavailable', `${FILES_MISSING}; upgrade the tool to fetch them again`, { reason: 'files_missing' });
}

/** True for `filesMissingError`. */
export function isFilesMissing(err: unknown): boolean {
  return err instanceof ZtrError && (err.details as { reason?: unknown } | undefined)?.reason === 'files_missing';
}

/**
 * Reads and validates `tool.json` from an extracted tool directory.
 *
 * A manifest written for another tool API (a `coreApi` range this core does not accept) is read
 * leniently: such a tool is paused and shows no panels anyway, so they are dropped. One that still does
 * not parse throws `tool_incompatible` / NEEDS_UPGRADE (the loader pauses it as "needs an upgrade" and
 * `tools.upgrade` replaces it); any other invalid manifest is `invalid_input`.
 */
export async function readInstalledManifest(dir: string): Promise<ManifestV1> {
  let raw: string;
  try {
    raw = await readFile(join(dir, MANIFEST_FILE), 'utf8');
  } catch {
    throw filesMissingError();
  }
  // Lenient on "exactly one recommended": files installed before that rule must still load and upgrade.
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    json = null;
  }
  const parsed = InstalledManifestV1.safeParse(json);
  if (parsed.success) return parsed.data;
  const obj = json !== null && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : null;
  if (obj && typeof obj.coreApi === 'string' && !coreApiSatisfied(obj.coreApi)) {
    const lenient = InstalledManifestV1.safeParse({ ...obj, ui: [] });
    if (lenient.success) return lenient.data;
    throw new ZtrError('tool_incompatible', NEEDS_UPGRADE, {
      ...(typeof obj.id === 'string' ? { toolId: obj.id } : {}),
      ...(typeof obj.version === 'string' ? { version: obj.version } : {}),
    });
  }
  throw new ZtrError('invalid_input', `installed ${MANIFEST_FILE} at ${dir} is not a valid manifest`);
}

export interface Fetched {
  manifest: ManifestV1;
  dir: string;
  sha256: string;
  /** True when this call created the folder (so a rollback must remove it). */
  extracted: boolean;
  /** With `keepReplaced`: where the folder this call replaced waits for `settleFetched` or `undoFetched`. */
  replaced: string | null;
}

/**
 * Inside an installed tool's folder: the SHA-256 of the package it was unpacked from. A folder
 * without it (from before this file, or left by a crash) or with another value is not reused.
 */
export const PACKAGE_MARKER = '.package-sha256';

const sha256Of = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

/**
 * A failed package read as one sentence for a person: what happened and what to do. It names only
 * the address from the index, never one a redirect gave, nor anything the other server wrote.
 */
function packageError(id: string, v: IndexVersion, err: unknown): ZtrError {
  const known = err instanceof ZtrError ? err : null;
  const { reason, status } = (known?.details ?? {}) as { reason?: FetchFailure; status?: number };
  const from = new URL(v.url);
  const details = { reason: reason ?? 'unknown', toolId: id, version: v.version };
  const make = (message: string, code = known?.code ?? 'unavailable') => new ZtrError(code, message, details);
  if (from.protocol === 'file:') {
    if (reason === 'too_large') return make(`tool "${id}" was not installed: its file is larger than a tool may be. Update ProjectZTR, then try again. Nothing was changed.`);
    return make(`tool "${id}" was not installed: its file is missing from this copy of ProjectZTR. Update or rebuild ProjectZTR, then try again. Nothing was changed.`, 'unavailable');
  }
  switch (reason) {
    case 'missing':
      return make(`tool "${id}" could not be downloaded: its file is no longer at ${from.host}. Update ProjectZTR, then try again. Nothing was changed.`);
    case 'timeout':
      return make(`tool "${id}" could not be downloaded: ${from.host} took too long to answer. Check the internet connection of this server, then try again. Nothing was changed.`);
    case 'status':
      return make(`tool "${id}" could not be downloaded: ${from.host} answered with an error (HTTP ${status}). Wait a few minutes, then try again. Nothing was changed.`);
    case 'redirect':
      return make(`tool "${id}" could not be downloaded: ${from.host} did not lead to a file. Update ProjectZTR, then try again. Nothing was changed.`);
    case 'address':
      return make(`tool "${id}" was not downloaded: its address leads to a place that is not a public https address. Update ProjectZTR, then try again. Nothing was changed.`);
    case 'too_large':
      return make(`tool "${id}" was not downloaded: its file is larger than a tool may be. Update ProjectZTR, then try again. Nothing was changed.`);
    default:
      return make(`tool "${id}" could not be downloaded: this server could not reach ${from.host}. Check its internet connection, then try again. Nothing was changed.`);
  }
}

/**
 * The bytes of one package, their SHA-256 equal to the index's: the file beside a local index when
 * it matches, else the index's address.
 */
async function readPackage(rt: ToolRuntime, id: string, v: IndexVersion): Promise<Buffer> {
  const beside = packageBesideIndex(rt.env.ZTR_REGISTRY_URL, id, v.version);
  if (beside !== null && beside !== v.url) {
    const buf = await fetchBytes(beside, { maxBytes: MAX_PACKAGE_BYTES }).catch(() => null);
    if (buf && sha256Of(buf) === v.sha256) return buf;
  }
  let buf: Buffer;
  try {
    buf = await fetchPackage(v, rt.fetch ?? {});
  } catch (err) {
    const plain = packageError(id, v, err);
    const why = String(redact((err as Error).message ?? 'unknown error')).replace(/\s+/g, ' ');
    console.error(`[tools] ${id}@${v.version}: package not read (${why})`);
    throw plain;
  }
  if (sha256Of(buf) !== v.sha256) {
    throw new ZtrError(
      'invalid_input',
      `tool "${id}" was not installed: its file does not match the checksum in the list of tools. Try again; if it happens again, update ProjectZTR. Nothing was changed.`,
      { reason: 'checksum', toolId: id, version: v.version },
    );
  }
  return buf;
}

/** The SHA-256 of the package a folder was unpacked from (`PACKAGE_MARKER`); '' when it does not say. */
export async function packageOf(dir: string): Promise<string> {
  return (await readFile(join(dir, PACKAGE_MARKER), 'utf8').catch(() => '')).trim();
}

/** The manifest of a folder unpacked from exactly the package `v` names; null when it is not (or cannot be read). */
async function unpackedFrom(dir: string, id: string, v: IndexVersion): Promise<ManifestV1 | null> {
  if ((await packageOf(dir)) !== v.sha256) return null;
  const manifest = await readInstalledManifest(dir).catch(() => null);
  return manifest?.id === id && manifest.version === v.version ? manifest : null;
}

/** What a module may do: the effects of its actions and the hosts its providers talk to (ManifestV1 has no permission list). */
export interface Authority {
  effects: string[];
  hosts: string[];
}

export function authorityOf(m: ManifestV1): Authority {
  return {
    effects: [...new Set(m.actions.flatMap((a) => a.effects))],
    hosts: [...new Set(m.providers.flatMap((p) => p.egress.map((h) => h.toLowerCase())))],
  };
}

/** What `next` may do that was not `allowed`; everything when nobody knows what was. */
export function newAuthority(allowed: Authority | null, next: ManifestV1): Authority {
  const { effects, hosts } = authorityOf(next);
  if (!allowed) return { effects, hosts };
  return { effects: effects.filter((e) => !allowed.effects.includes(e)), hosts: hosts.filter((h) => !allowed.hosts.includes(h)) };
}

const EFFECT_WORDS: Record<string, string> = {
  read: 'read your data',
  write: 'change your data',
  outbound: 'send messages',
  spend: 'spend money',
  discloses_pii: 'show personal data of your contacts',
  admin: 'change settings',
};

/** The same in the words a person reads, one phrase each. */
export function permissionWords(a: Authority): string[] {
  return [...a.effects.map((e) => EFFECT_WORDS[e] ?? e), ...a.hosts.map((h) => `connect to ${h === 'public:*' ? 'any public website' : h}`)];
}

/** True when `next` declares an effect or egress host `prev` did not. */
function addsAuthority(prev: ManifestV1, next: ManifestV1): boolean {
  return permissionWords(newAuthority(authorityOf(prev), next)).length > 0;
}

/**
 * Fetches and verifies `id@version` from a trusted index and unpacks it, or reuses the folder of
 * that version when it was unpacked from the same package (another workspace installed it). Any other
 * folder in its place, and with `fresh` every folder, is replaced: the new files are checked and
 * unpacked beside it first, then swapped in, so a failure leaves the old ones untouched. New files that
 * may do more than the old ones (or replace files this core cannot read) are swapped in only by the
 * upgrade itself (`fresh`), which asks a person to approve that, or when `unused` says no workspace runs them.
 * With `keepReplaced` the caller ends with `settleFetched` or `undoFetched`. A caller that no person asked
 * passes `list: loadImageIndex`; the default, `loadIndex`, may offer newer code.
 */
export async function fetchTool(
  rt: ToolRuntime,
  id: string,
  version?: string,
  opts: { fresh?: boolean; keepReplaced?: boolean; unused?: () => Promise<boolean>; list?: (rt: ToolRuntime) => Promise<LoadedRegistry> } = {},
): Promise<Fetched> {
  const loaded = await (opts.list ?? loadIndex)(rt);
  assertInstallable(loaded);
  const { v } = pickVersion(loaded.index, id, version);
  const dir = toolDir(rt, id, v.version);
  if (!opts.fresh) {
    const manifest = await unpackedFrom(dir, id, v);
    if (manifest) return { manifest, dir, sha256: v.sha256, extracted: false, replaced: null };
  }
  const buf = await readPackage(rt, id, v);
  const dataDir = resolve(rt.env.ZTR_DATA_DIR);
  await mkdir(dataDir, { recursive: true });
  const work = await mkdtemp(join(dataDir, '.tool-unpack-'));
  try {
    const manifest = await verifyAndExtract(buf, v.sha256, join(work, 'new'), { id, version: v.version });
    const unpacked = join(work, 'new', id, v.version);
    await writeFile(join(unpacked, PACKAGE_MARKER), `${v.sha256}\n`);
    if (!opts.fresh && (await exists(dir))) {
      const before = await readInstalledManifest(dir).catch(() => null);
      if ((before === null || addsAuthority(before, manifest)) && !(await opts.unused?.())) {
        throw new ZtrError('conflict', `the files of tool "${id}" ${v.version} on this server come from another build and may be in use; upgrade the tool in the workspace that has it`);
      }
    }
    // Outside the tools folder: the loader reads every folder name there as a version.
    const old = (await exists(dir)) ? join(dataDir, `${replacedPrefix(id, v.version)}${Date.now()}`) : null;
    await mkdir(join(toolsRoot(rt), id), { recursive: true });
    if (old) await rename(dir, old);
    try {
      await rename(unpacked, dir);
    } catch (err) {
      if (old) await rename(old, dir);
      throw err;
    }
    if (old && !opts.keepReplaced) await rm(old, { recursive: true, force: true });
    return { manifest, dir, sha256: v.sha256, extracted: old === null, replaced: opts.keepReplaced ? old : null };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** After a successful install or upgrade: drops the folder `fetchTool` replaced. */
export async function settleFetched(f: Fetched): Promise<void> {
  // The work is committed by now: a leftover folder is no reason to report a failure.
  if (f.replaced) await rm(f.replaced, { recursive: true, force: true }).catch(() => undefined);
}

/** After a failed one: puts the replaced folder back, or removes the folder `fetchTool` created. */
export async function undoFetched(rt: ToolRuntime, f: Fetched): Promise<void> {
  if (f.replaced) await swapFolder(rt, f.replaced, f.dir);
  else if (f.extracted) await removeToolFiles(rt, f.manifest.id, f.manifest.version);
}

/** Puts `from` in the place of `dir`. Moves only, then removes: a stop in between leaves no half folder there. */
async function swapFolder(rt: ToolRuntime, from: string, dir: string): Promise<void> {
  const gone = join(resolve(rt.env.ZTR_DATA_DIR), `.tool-unpack-${randomUUID()}`);
  if (await exists(dir)) await rename(dir, gone);
  await mkdir(dirname(dir), { recursive: true });
  await rename(from, dir);
  await rm(gone, { recursive: true, force: true }).catch(() => undefined);
}

const replacedPrefix = (id: string, version: string): string => `.tool-replaced-${id}-${version}-`;

/** The folders of `id@version` that a reinstall moved aside and did not live to settle, the newest last. */
async function replacedFolders(rt: ToolRuntime, id: string, version: string): Promise<string[]> {
  const dataDir = resolve(rt.env.ZTR_DATA_DIR);
  const prefix = replacedPrefix(id, version);
  const times = (await readdir(dataDir).catch(() => [] as string[]))
    .filter((n) => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length)))
    .map((n) => Number(n.slice(prefix.length)));
  return times.sort((a, b) => a - b).map((t) => join(dataDir, `${prefix}${t}`));
}

/**
 * After a reinstall that was cut off: puts the folder it moved aside back where none is, or where the new files
 * are (`sha256`: their package; null: those stay). Any other folder in that place is left alone. True when it did.
 */
export async function restoreReplaced(rt: ToolRuntime, id: string, version: string, sha256: string | null): Promise<boolean> {
  const old = (await replacedFolders(rt, id, version)).at(-1);
  if (!old) return false;
  const dir = toolDir(rt, id, version);
  if ((await exists(dir)) && (sha256 === null || (await packageOf(dir)) !== sha256)) return false;
  await swapFolder(rt, old, dir);
  return true;
}

/** Once the files in place are the saved ones: removes what reinstalls of `id@version` moved aside. */
export async function dropReplaced(rt: ToolRuntime, id: string, version: string): Promise<void> {
  for (const old of await replacedFolders(rt, id, version)) await rm(old, { recursive: true, force: true }).catch(() => undefined);
}

/** Removes `<root>/<id>/<version>` and then `<root>/<id>` when it is left empty. */
export async function removeToolFiles(rt: ToolRuntime, id: string, version?: string): Promise<void> {
  const idDir = join(toolsRoot(rt), id);
  if (version === undefined) {
    await rm(idDir, { recursive: true, force: true });
    return;
  }
  await rm(join(idDir, version), { recursive: true, force: true });
  const left = await readdir(idDir).catch(() => null);
  if (left && left.length === 0) await rmdir(idDir).catch(() => undefined);
}

/**
 * Loads the tool entry from an extracted directory: a dynamic import of `manifest.entry`
 * whose default export (or a `tool` export) is the
 * `ToolDef`. Each version has its own directory, so the import cache never hands back another
 * version's code. The loader
 * builds action and subscriber registration on top of this.
 */
export async function importToolEntry(dir: string, manifest: ManifestV1): Promise<ToolDef> {
  const root = resolve(dir);
  const entry = resolve(root, manifest.entry);
  if (!entry.startsWith(root + '/')) throw new ZtrError('invalid_input', 'tool entry points outside its directory');
  let mod: Record<string, unknown>;
  try {
    // The mtime in the URL keeps a reinstall of the same version (fresh files) out of the import cache.
    const mtime = await stat(entry).then((st) => st.mtimeMs, () => 0);
    mod = (await import(`${pathToFileURL(entry).href}?mtime=${mtime}`)) as Record<string, unknown>;
  } catch (err) {
    throw new ZtrError('invalid_input', `tool ${manifest.id} entry failed to load: ${(err as Error).message ?? ''}`);
  }
  const def = (mod.default ?? mod.tool) as Partial<ToolDef> | undefined;
  if (
    !def ||
    typeof def !== 'object' ||
    !Array.isArray(def.actions) ||
    typeof def.providers !== 'object' ||
    def.providers === null
  ) {
    throw new ZtrError('invalid_input', `tool ${manifest.id} entry does not export a ToolDef`);
  }
  for (const p of manifest.providers) {
    const impl = def.providers[p.id];
    if (p.mode !== 'sidecar' && (!impl || typeof impl.check !== 'function')) {
      throw new ZtrError('invalid_input', `tool ${manifest.id} entry has no provider "${p.id}" with check()`);
    }
  }
  return def as ToolDef;
}
