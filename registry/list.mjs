// What release.mjs, image.mjs and scripts/tools-pin.mjs share: the tools address, the choice between
// packages in the image and downloads, and the checks of a released index. Node built-ins only at the
// top level: `image.mjs check` runs in the image build before anything is installed.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Core's own limits (apps/core/src/tools): a larger file could be released but never installed. */
export const MAX_INDEX_BYTES = 5 * 1024 * 1024;
export const MAX_PACKAGE_BYTES = 50 * 1024 * 1024;

const COMMIT = /^[0-9a-f]{40}$/;
const TOOL_ID = /^[a-z0-9][a-z0-9-]*$/;
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const packageName = (id, version) => `${id}-${version}.tgz`;

/** Runs `main` when `scriptUrl` is the started script; an error becomes one line and exit code 1. */
export async function runMain(scriptUrl, main) {
  if (!process.argv[1] || realpathSync(process.argv[1]) !== fileURLToPath(scriptUrl)) return;
  try {
    await main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`error: ${err.message}\n`);
    process.exitCode = 1;
  }
}

/**
 * ZTR_TOOLS_ADDRESS in deploy/.env.template: where the releases of the tools repository are, or null
 * while it is empty. `{account}` in it stands for the account in ZTR_IMAGE_ADDRESS (its last part), so
 * the account is written in one place only.
 */
export function toolsAddress(repo = root) {
  const file = join(repo, 'deploy/.env.template');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const value = (key) => (new RegExp(`^${key}=(.*)$`, 'm').exec(text)?.[1] ?? '').trim().replace(/\/+$/, '');
  const address = value('ZTR_TOOLS_ADDRESS');
  if (address === '') return null;
  const account = value('ZTR_IMAGE_ADDRESS').split('/').slice(1).pop() ?? '';
  if (address.includes('{account}') && account === '') {
    throw new Error('ZTR_TOOLS_ADDRESS needs the account from ZTR_IMAGE_ADDRESS, which is empty (deploy/.env.template)');
  }
  return address.replaceAll('{account}', account);
}

/** An https address without user, query or fragment, and without a slash at the end. */
export function httpsBase(value, name) {
  const u = URL.canParse(value) ? new URL(value) : null;
  if (u?.protocol !== 'https:' || u.username || u.password || u.search || u.hash) {
    throw new Error(`${name} must be a plain https:// address`);
  }
  return u.href.replace(/\/+$/, '');
}

/**
 * What the image holds: `bundled` (every package) or `download` (the fixed list only). ZTR_TOOLS
 * decides; without it, `bundled` while the tools address is empty.
 */
export function toolsMode(env = process.env, repo = root) {
  const asked = (env.ZTR_TOOLS ?? '').trim();
  if (!['', 'bundled', 'download'].includes(asked)) throw new Error('ZTR_TOOLS must be bundled or download (or empty)');
  const mode = asked || (toolsAddress(repo) === null ? 'bundled' : 'download');
  if (mode === 'download' && (env.ZTR_VOYCIV_UPSTREAM_HOST ?? '').trim() !== '') {
    throw new Error(
      'ZTR_VOYCIV_UPSTREAM_HOST does nothing when tools are downloaded: a released tool already has its address. Remove it, or build the tools yourself with ZTR_TOOLS=bundled.',
    );
  }
  return mode;
}

/** One of core's own files about tools. Core must be built. */
async function core(name) {
  const file = join(root, 'apps/core/dist/tools', name);
  if (!existsSync(file)) throw new Error('core is not built: run `pnpm exec turbo run build --filter=@ztr/core` first');
  return import(pathToFileURL(file).href);
}
/** The parts of core that read an index. */
export const coreRegistry = () => core('registry-index.js');

/** Rounded up, so that a file just over a limit does not look as if it were on it. */
export const megabytes = (bytes) => `${Math.ceil((bytes / 1024 / 1024) * 100) / 100} MB`;

/** Refuses a file core would not read: it could be released but never used. */
export function assertSize(name, bytes, max) {
  if (bytes > max) throw new Error(`${name} is ${megabytes(bytes)}; core takes at most ${megabytes(max)}`);
}

/**
 * Refuses a list without a signature that fits one of `keys` (default: the two of this ZTR,
 * apps/core/src/tools/list-keys.ts). Before this, nothing in the list may be believed.
 */
export async function assertSigned(bytes, signature, name, keys) {
  const trusted = keys ?? (await core('list-keys.js')).LIST_KEYS;
  if (trusted.length === 0) throw new Error('this ZTR has no keys yet, so it can trust no list: put the two public keys into apps/core/src/tools/list-keys.ts first');
  const { verifyIndexSignature } = await core('signature.js');
  if (!verifyIndexSignature(bytes, signature.toString('utf8'), trusted)) {
    throw new Error(`${name} is not signed with a key in apps/core/src/tools/list-keys.ts, or it was changed after it was signed`);
  }
}

/** The index in `bytes`, with the field names and types core accepts. */
export async function parseIndex(bytes, name) {
  assertSize(name, bytes.length, MAX_INDEX_BYTES);
  let json;
  try {
    json = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(`${name} is not JSON`);
  }
  const parsed = (await coreRegistry()).RegistryIndex.safeParse(json);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new Error(`${name} is not a tool index: ${issue.path.join('.')}: ${issue.message}`);
}

/** Every version an index lists, one entry each. */
export const versionsOf = (index) => index.tools.flatMap((t) => t.versions.map((v) => ({ id: t.id, ...v })));

/**
 * Refuses an index that names other bytes for a version `earlier` already lists. Core keeps the
 * installed folder of a version, so a published version must never change.
 */
export function assertUnchanged(earlier, next) {
  const before = new Map(versionsOf(earlier).map((v) => [packageName(v.id, v.version), v]));
  const changed = versionsOf(next).filter((v) => {
    const old = before.get(packageName(v.id, v.version));
    return old !== undefined && (old.sha256 !== v.sha256 || old.size !== v.size);
  });
  if (changed.length > 0) {
    const names = changed.map((v) => `${v.id} ${v.version}`).join(', ');
    throw new Error(`already released with other content: ${names}. Give each changed tool a new version number.`);
  }
}

/**
 * Refuses an index that does not keep every version `earlier` lists as it is there: the same bytes at the
 * same address. An older ZTR and a restored backup look for their version, and nobody may move it.
 */
export function assertKept(earlier, next) {
  assertUnchanged(earlier, next);
  const now = new Map(versionsOf(next).map((v) => [packageName(v.id, v.version), v]));
  const lost = [];
  const moved = [];
  for (const v of versionsOf(earlier)) {
    const same = now.get(packageName(v.id, v.version));
    if (same === undefined) lost.push(`${v.id} ${v.version}`);
    else if (same.url !== v.url) moved.push(`${v.id} ${v.version}`);
  }
  if (lost.length > 0) throw new Error(`released before, but not in this list: ${lost.join(', ')}. A released version stays in every later list.`);
  if (moved.length > 0) throw new Error(`already released at another address: ${moved.join(', ')}. A released version keeps its first address.`);
}

/**
 * The list of a new release: `packed`, and every version of the lists before it (signed ones only, see
 * `readEarlier` in release.mjs: all that is in them gets a new signature), with the address,
 * checksum and size it had first. A tool that is no longer in tools/ stays too. The number of the list is
 * one more than the highest before it; a list without one counts as 0.
 */
export async function withEarlier(packed, previous) {
  const { joinEntries } = await coreRegistry();
  const number = (list) => list.serial ?? 0;
  const oldestFirst = [...previous].sort((a, b) => number(a) - number(b) || a.generatedAt.localeCompare(b.generatedAt));
  const entries = new Map();
  for (const t of [...oldestFirst, packed].flatMap((list) => list.tools)) {
    // One without a version was only planned then. What is planned now comes from planned.json.
    if (t.versions.length > 0) entries.set(t.id, [...(entries.get(t.id) ?? []), t]);
  }
  const { registryVersion, generatedAt } = packed;
  return { registryVersion, serial: Math.max(0, ...previous.map(number)) + 1, generatedAt, tools: [...entries.values()].map(joinEntries) };
}

/**
 * Checks every entry of a released index: address, version, size, and that this core can install it.
 * A tool that is no longer made may be for older cores only, so that last check is for the tools
 * `madeNow(tool)` names, and for the list as a whole.
 */
export async function checkReleased(index, address = null, madeNow = () => false) {
  const { newestForCore } = await coreRegistry();
  const seen = new Set();
  for (const t of index.tools) {
    const bad = (why) => {
      throw new Error(`${t.id}: ${why}`);
    };
    if (!TOOL_ID.test(t.id)) bad('not a tool id');
    if (seen.has(t.id)) bad('listed twice');
    seen.add(t.id);
    if ((t.status === 'published') !== t.versions.length > 0) bad(`status ${t.status} with ${t.versions.length} versions`);
    for (const v of t.versions) {
      const name = packageName(t.id, v.version);
      if (!VERSION.test(v.version)) bad(`"${v.version}" is not a version number`);
      if (seen.has(name)) bad(`${v.version} is listed twice`);
      seen.add(name);
      if (httpsBase(v.url, `${t.id}: the address of ${v.version}`) !== v.url || !v.url.endsWith(`/${name}`)) {
        bad(`the address of ${v.version} must end in /${name}`);
      }
      if (address !== null && !v.url.startsWith(`${address}/`)) bad(`${v.version} is not under the tools address ${address}`);
      if (v.size < 1 || v.size > MAX_PACKAGE_BYTES) bad(`${v.version} has the size ${v.size}; core accepts 1 to ${MAX_PACKAGE_BYTES} bytes`);
    }
    if (t.versions.length > 0 && madeNow(t) && newestForCore(t.versions) === null) bad('no version fits this version of core');
  }
  const published = index.tools.filter((t) => t.status === 'published');
  if (published.length === 0) throw new Error('the index lists no published tool');
  if (published.every((t) => newestForCore(t.versions) === null)) throw new Error('the index is for another ZTR: of no tool a version fits this version of core');
}

/** `release.json`: the commit of the tools repository, the address, and the checksum of the index it belongs to. */
export function parseRelease(bytes, indexBytes) {
  let r;
  try {
    r = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('release.json is not JSON');
  }
  if (!COMMIT.test(r?.commit ?? '')) throw new Error('release.json names no commit (40 hexadecimal digits)');
  if (r.indexSha256 !== sha256(indexBytes)) throw new Error('release.json belongs to another index.json');
  return r;
}
export const isCommit = (v) => COMMIT.test(v);
