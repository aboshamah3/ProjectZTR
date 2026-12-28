#!/usr/bin/env node
// `pnpm tools:release`: writes one release of the tools into a new folder, ready to be signed and
// uploaded: every package that is new, `index.json` with the address of each package, and `release.json`
// (the commit of the tools repository, the address, the checksum of the index). Uploads nothing.
//
// The index numbers the releases (`serial`) and names every version there ever was, each where it was
// released first: an older ZTR and a restored backup still find theirs. A package that did not change
// stays at its first address and is not in the new folder.
//
//   pnpm tools:release --base <https address of this release> --out <new folder>
//                      (--previous <index.json file or address> ... | --first)
//                      [--commit <40 digits> --date <ISO date>]
//
// --previous  an index released before (repeat it for more), with its signature beside it: index.json.sig.
//             A version it lists must have the same bytes, and stays in the new index. The one with the
//             highest number must be signed with a key in apps/core/src/tools/list-keys.ts. An older one that
//             is not, because its key was replaced since, may only list what that one lists too.
// --first     there is no earlier release.
//             The fixed list of this ZTR (registry/pinned/) is always one of the earlier ones: whoever may edit the
//             releases can hide the newest, and then its number would be given out again, without its versions.
// --commit, --date  only when tools/ is not a repository of its own; otherwise its last commit is used,
//             and it must have no uncommitted change. The date goes into the index, so the same input
//             gives the same bytes.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { finishIndex, packAll } from './build.mjs';
import { isAddress, readLocation } from './fetch.mjs';
import {
  MAX_INDEX_BYTES, MAX_PACKAGE_BYTES, assertKept, assertSigned, assertSize, assertUnchanged, checkReleased, coreRegistry, httpsBase, isCommit, megabytes, parseIndex,
  root, runMain, sha256, versionsOf, withEarlier,
} from './list.mjs';

/** The last commit of the repository at `toolsRoot` and its date; null when the folder is not one itself. */
export function toolsCommit(toolsRoot) {
  const git = (...args) => execFileSync('git', ['-C', toolsRoot, ...args], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  try {
    if (realpathSync(git('rev-parse', '--show-toplevel')) !== realpathSync(toolsRoot)) return null;
  } catch {
    return null;
  }
  if (git('status', '--porcelain') !== '') throw new Error('the tools repository has uncommitted changes; a release must match a commit');
  return { commit: git('rev-parse', 'HEAD'), date: git('show', '-s', '--format=%cI', 'HEAD') };
}

/**
 * The earlier lists at `locations` that a new one may be joined with. Whoever may edit the releases of the
 * tools repository can change a list there or add one, and what is joined gets our signature again. So the
 * list with the highest number must have a signature that fits one of `keys` (default: those of this ZTR).
 * One without may only name what that list names too, and is left out: it has nothing to add.
 */
export async function readEarlier(locations, { keys, fetchImpl } = {}) {
  const lists = [];
  for (const at of locations) {
    const bytes = await readLocation(at, MAX_INDEX_BYTES, fetchImpl);
    const beside = isAddress(at) ? new URL('index.json.sig', at).href : join(dirname(at), 'index.json.sig');
    let problem = null;
    try {
      await assertSigned(bytes, await readLocation(beside, 4096, fetchImpl), at, keys);
    } catch (err) {
      problem = err.message;
    }
    const list = await parseIndex(bytes, at);
    lists.push({ at, problem, list, number: list.serial ?? 0 });
  }
  const highest = lists.filter((l) => l.number === Math.max(...lists.map((o) => o.number)));
  const newest = highest.find((l) => l.problem === null);
  if (highest.length > 0 && !newest) throw new Error(`The earlier list with the highest number must be signed. ${highest[0].problem}`);
  for (const { problem, list } of lists.filter((l) => l.problem !== null)) {
    try {
      assertKept(list, newest.list);
    } catch (err) {
      throw new Error(`${problem}. Without a signature it may only name what ${newest.at} names too: ${err.message}`);
    }
  }
  return lists.filter((l) => l.problem === null).map((l) => l.list);
}

/**
 * Writes the release into `out`, which must not exist. Nothing is left there when a check fails.
 * `previous` is what `readEarlier` returned: signatures are not looked at here.
 */
export async function release({ toolsRoot = join(root, 'tools'), out, base, previous, commit, date, env = process.env }) {
  if ((env.ZTR_VOYCIV_UPSTREAM_HOST ?? '').trim() !== '') {
    throw new Error('ZTR_VOYCIV_UPSTREAM_HOST is set: a release holds the default address only. Unset it and build the tools again.');
  }
  const address = httpsBase(base, '--base');
  const at = new Date(date);
  if (!isCommit(commit)) throw new Error('--commit must be a full commit id (40 hexadecimal digits)');
  if (Number.isNaN(at.getTime())) throw new Error('--date is not a date');
  if (existsSync(out)) throw new Error(`${out} already exists; name a new folder`);

  await mkdir(dirname(out), { recursive: true });
  const tmp = await mkdtemp(join(dirname(out), `.${basename(out)}-`));
  try {
    await packAll(toolsRoot, tmp, async (built, dir) => {
      const committed = JSON.parse(await readFile(join(dir, 'tool.json'), 'utf8'));
      if (!isDeepStrictEqual(built, committed)) throw new Error(`${built.id} was built with other values than its tool.json; build the tools again`);
    });
    const packages = await readdir(tmp);
    for (const name of packages) assertSize(name, (await stat(join(tmp, name))).size, MAX_PACKAGE_BYTES);
    const { buildRegistryIndex } = await coreRegistry();
    const packed = await buildRegistryIndex(tmp, { baseUrl: address, now: at });
    // Before the lists are joined: the new one takes the checksum of an old version from the old list.
    for (const earlier of previous) assertUnchanged(earlier, packed);
    const bytes = await finishIndex(await withEarlier(packed, previous));
    const index = await parseIndex(bytes, 'index.json');
    const made = new Set(packed.tools.map((t) => t.id));
    await checkReleased(index, null, (t) => made.has(t.id));
    for (const earlier of previous) assertKept(earlier, index);
    const here = new Set(versionsOf(index).map((v) => v.url));
    for (const name of packages) if (!here.has(`${address}/${name}`)) await rm(join(tmp, name));
    await writeFile(join(tmp, 'index.json'), bytes);
    await writeFile(join(tmp, 'release.json'), `${JSON.stringify({ commit, address, indexSha256: sha256(bytes) }, null, 2)}\n`);
    await chmod(tmp, 0o755);
    await rename(tmp, out);
    return index;
  } catch (err) {
    await rm(tmp, { recursive: true, force: true });
    throw err;
  }
}

/**
 * `keys`: the public keys the signature of an earlier list may fit; without it, those of this ZTR.
 * `pinned`: the fixed list, or null to leave it out (a practice release with a key of its own).
 */
export async function main(argv, { toolsRoot = join(root, 'tools'), env = process.env, keys, fetchImpl, pinned = join(root, 'registry/pinned/index.json') } = {}) {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      base: { type: 'string' },
      out: { type: 'string' },
      previous: { type: 'string', multiple: true, default: [] },
      first: { type: 'boolean', default: false },
      commit: { type: 'string' },
      date: { type: 'string' },
    },
  });
  if (!v.base || !v.out) throw new Error('--base <https address> and --out <new folder> are needed');
  if (v.first === v.previous.length > 0) throw new Error('name the last released index with --previous, or pass --first when there is none');
  const fixed = pinned !== null && existsSync(pinned) ? [pinned] : [];
  if (v.first && fixed.length > 0) throw new Error(`there was a release before: ${pinned} is its list. Name the last released index with --previous instead of --first`);
  const own = toolsCommit(toolsRoot);
  if (own && (v.commit || v.date)) throw new Error('tools/ is a repository of its own: its last commit is used, so leave out --commit and --date');
  if (!own && !(v.commit && v.date)) throw new Error('tools/ is not a repository of its own: pass --commit and --date of the tools repository');
  const { commit, date } = own ?? v;
  const previous = await readEarlier([...v.previous, ...fixed], { keys, fetchImpl });
  const out = resolve(v.out);
  const index = await release({ toolsRoot, out, base: v.base, previous, commit, date, env });
  const count = index.tools.filter((t) => t.status === 'published').length;
  const { size } = await stat(join(out, 'index.json'));
  process.stdout.write(
    `${out}: list number ${index.serial}, ${count} tools in ${versionsOf(index).length} versions, from commit ${commit}\n` +
      `index.json is ${megabytes(size)} of at most ${megabytes(MAX_INDEX_BYTES)}\n` +
      `Sign index.json into index.json.sig, upload every file to ${v.base}, then in the main repository: pnpm tools:pin ${v.base}/index.json\n`,
  );
}

await runMain(import.meta.url, main);
