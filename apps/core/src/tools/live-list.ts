// The newest list of modules. The image brings a list; one that downloads its modules also says where the
// newest list is (live.json beside it). Core looks there about once a day, believes only what one of
// LIST_KEYS signed, and keeps it on the data volume. A list only offers: it brings no code by itself.
import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { redact } from '../credentials/redact.js';
import { BUNDLED_REGISTRY_URL, releaseSettings, type Env } from '../env.js';
import { readJson, writeJson } from '../updates/files.js';
import { MAX_INDEX_BYTES, MAX_SIGNATURE_BYTES, fetchBytes, fetchSignedList, type FetchOptions } from './fetch.js';
import { LIST_KEYS } from './list-keys.js';
import { isBundledRegistry, loadRegistryIndex, readRegistryIndex, type LoadedRegistry, type RegistryEnv, type RegistryIndex } from './registry-index.js';
import { verifyIndexSignature } from './signature.js';

/** What a look at the newest list needs; a `ToolRuntime` has it. */
export interface ListRuntime {
  env: Pick<Env, 'ZTR_DATA_DIR' | 'ZTR_REGISTRY_URL'>;
  /** Tests only: a resolver, a shorter limit and an agent for a local server. */
  fetch?: Pick<FetchOptions, 'lookup' | 'timeoutMs' | 'agent'>;
  /** Tests only: other keys, and another place for the list of the image. No setting reaches it. */
  list?: { keys?: readonly string[]; bundledUrl?: string };
}

/** Read at the time of the call, like `updateRuntimeFromEnv`. */
export function listRuntimeFromEnv(src: NodeJS.ProcessEnv = process.env): ListRuntime {
  return { env: { ZTR_DATA_DIR: releaseSettings(src).dataDir, ZTR_REGISTRY_URL: src.ZTR_REGISTRY_URL || BUNDLED_REGISTRY_URL } };
}

/** The list in use: of the image, or a newer one core found. */
export interface CurrentList extends LoadedRegistry {
  source: 'image' | 'live';
}

interface NumberedList {
  bytes: Buffer;
  index: RegistryIndex;
  /** 0 for a list without one: such a list never came out of a release. */
  serial: number;
}

const folder = (rt: ListRuntime): string => resolve(rt.env.ZTR_DATA_DIR, 'tool-list');
/** The signature on the first line, then the exact bytes it is for: one file, so the two always belong together. */
const keptPath = (rt: ListRuntime): string => join(folder(rt), 'signed-list');
const lookedPath = (rt: ListRuntime): string => join(folder(rt), 'looked.json');

const keysOf = (rt: ListRuntime): readonly string[] => rt.list?.keys ?? LIST_KEYS;

const LiveFile = z.object({ address: z.url({ protocol: /^https$/ }) });

/**
 * Where the newest list is; null for a build that never looks: modules inside the image, or a
 * ZTR_REGISTRY_URL of its own.
 */
async function liveAddress(rt: ListRuntime): Promise<string | null> {
  const bundled = rt.list?.bundledUrl ?? BUNDLED_REGISTRY_URL;
  if (!isBundledRegistry(rt.env.ZTR_REGISTRY_URL, bundled)) return null;
  try {
    const bytes = await fetchBytes(new URL('live.json', bundled).href, { maxBytes: 4096 });
    return LiveFile.parse(JSON.parse(bytes.toString('utf8'))).address;
  } catch {
    return null;
  }
}

/** The list in `bytes` if one of the keys signed exactly these bytes. Throws what is wrong with it, for the log. */
function readSigned(rt: ListRuntime, bytes: Buffer, signature: string, address: string): NumberedList {
  // First: nothing in a list is read before somebody vouches for it.
  if (!verifyIndexSignature(bytes, signature, keysOf(rt))) throw new Error('none of the keys of ProjectZTR signed it');
  const index = readRegistryIndex(bytes, address);
  if (index.serial === undefined) throw new Error('it has no number');
  // A list may name any address, a file of this server too. Packages are where the list is.
  const { origin } = new URL(address);
  if (index.tools.some((t) => t.versions.some((v) => new URL(v.url).origin !== origin))) throw new Error('it names packages on another server');
  return { bytes, index, serial: index.serial };
}

/** The list an earlier look kept; null when there is none, or none that can be believed. */
async function keptList(rt: ListRuntime, address: string): Promise<NumberedList | null> {
  try {
    const file = await fetchBytes(pathToFileURL(keptPath(rt)).href, { maxBytes: MAX_INDEX_BYTES + MAX_SIGNATURE_BYTES });
    const end = file.indexOf('\n');
    return readSigned(rt, file.subarray(end + 1), file.toString('utf8', 0, Math.max(0, end)), address);
  } catch {
    return null;
  }
}

/** Written beside and renamed, so a stop in between leaves the file from before. */
async function keep(rt: ListRuntime, bytes: Buffer, signature: string): Promise<void> {
  const path = keptPath(rt);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(tmp, 'wx', 0o600);
    try {
      await file.writeFile(Buffer.concat([Buffer.from(`${signature.replace(/\s+/g, '')}\n`), bytes]));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function imageList(rt: ListRuntime): Promise<NumberedList> {
  const url = rt.env.ZTR_REGISTRY_URL;
  const bytes = await fetchBytes(url, { maxBytes: MAX_INDEX_BYTES });
  const index = readRegistryIndex(bytes, url);
  return { bytes, index, serial: index.serial ?? 0 };
}

/** When core last asked for the newest list (ISO), whatever came back; null when it never did. */
export async function lastLook(rt: ListRuntime): Promise<string | null> {
  return (await readJson(lookedPath(rt), z.object({ at: z.iso.datetime() })))?.at ?? null;
}

async function look(rt: ListRuntime, now: Date): Promise<void> {
  const address = await liveAddress(rt);
  // Without a key no answer could be believed, so there is nothing to ask for.
  if (address === null || keysOf(rt).length === 0) return;
  await writeJson(lookedPath(rt), { at: now.toISOString() }, { makeDir: true }).catch(() => undefined);
  try {
    const { bytes, signature } = await fetchSignedList(address, rt.fetch);
    const found = readSigned(rt, bytes, signature, address);
    const [image, kept] = [await imageList(rt), await keptList(rt, address)];
    const here = kept !== null && kept.serial > image.serial ? kept : image;
    if (found.serial === here.serial && found.bytes.equals(here.bytes)) return;
    if (found.serial === here.serial) throw new Error(`it has the number of the list here (${here.serial}) and other content`);
    // An old list keeps its valid signature for ever: only its number tells that somebody put it back.
    if (found.serial < here.serial) throw new Error(`it is older (${found.serial}) than the list here (${here.serial})`);
    await keep(rt, bytes, signature);
  } catch (err) {
    const why = String(redact((err as Error).message ?? 'unknown error')).replace(/\s+/g, ' ');
    console.error(`[tools] the newest list of modules was not taken, the one here stays: ${why}`);
  }
}

const looking = new Map<string, Promise<void>>();

/**
 * Looks for a newer list of modules and keeps it. It never throws: a failure is no news, one line in the log,
 * and the next look tries again. A call while another one runs waits for that one.
 */
export function refreshLiveList(rt: ListRuntime, now: Date): Promise<void> {
  const key = keptPath(rt);
  const running = looking.get(key) ?? look(rt, now).finally(() => looking.delete(key));
  looking.set(key, running);
  return running;
}

/** The list this server was built or configured with (`ZTR_REGISTRY_URL`). */
export async function imageIndex(rt: ListRuntime & { env: RegistryEnv }): Promise<CurrentList> {
  const { bundledUrl } = rt.list ?? {};
  return { ...(await loadRegistryIndex(rt.env, { ...rt.fetch, ...(bundledUrl !== undefined ? { bundledRegistryUrl: bundledUrl } : {}) })), source: 'image' };
}

/** The kept list while it is newer than the image's, else the image's. It asks nobody for a newer one. */
export async function currentIndex(rt: ListRuntime & { env: RegistryEnv }): Promise<CurrentList> {
  const image = await imageIndex(rt);
  // An owner who checks the image's list with keys of their own hears first that it does not fit them.
  if (!image.trusted) return image;
  const address = await liveAddress(rt);
  const kept = address === null ? null : await keptList(rt, address);
  if (kept === null || kept.serial <= (image.index.serial ?? 0)) return image;
  return { index: kept.index, trusted: true, source: 'live' };
}

/** From when a list is (null when it does not say), and whether that is more than six months ago. */
export function listAge(generatedAt: string, now: Date): { date: string | null; old: boolean } {
  const at = Date.parse(generatedAt);
  if (Number.isNaN(at)) return { date: null, old: false };
  const limit = new Date(now);
  limit.setUTCMonth(limit.getUTCMonth() - 6);
  return { date: new Date(at).toISOString(), old: at < limit.getTime() };
}
