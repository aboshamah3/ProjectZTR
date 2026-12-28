#!/usr/bin/env node
// `pnpm tools:pin <index.json file or address>`: checks a release of the tools (registry/release.mjs)
// and makes it the fixed list of this repository: registry/pinned/index.json, index.json.sig and
// release.json, all exactly as released. An image built with ZTR_TOOLS=download carries this list, and
// core installs only what it names.
//
// First the signature beside the index, against the keys in apps/core/src/tools/list-keys.ts, also for a
// local folder. The list must be newer than the fixed one here (or the same) and keep all its versions. Then
// every package is read and its size and SHA-256 are compared: from its address, or from the folder of the
// index when that is a file and the package belongs to this release. Nothing is written unless every check
// passes.
//
// release.json has no signature, and `pnpm tools:checkout` runs the code of the commit it names. So that commit must
// be on the main branch of the tools repository or in one of its tags. A release read from a folder is a
// practice run or was made here, and its repository may not be there yet: then nobody is asked.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isAddress, readLocation } from '../registry/fetch.mjs';
import {
  MAX_INDEX_BYTES, MAX_PACKAGE_BYTES, assertKept, assertSigned, checkReleased, coreRegistry, packageName, parseIndex, parseRelease, root, runMain, sha256, toolsAddress,
  versionsOf,
} from '../registry/list.mjs';

/**
 * Is `commit` on the default branch of the repository at `address`, or in one of its tags? GitHub also hands out the
 * commits of forks under the address of the repository itself; a clone has the branches and tags only.
 * The same question as tools/.github/own-commit.sh, which is not here without tools/.
 */
export function isOwnCommit(address, commit) {
  const work = mkdtempSync(join(tmpdir(), 'ztr-own-commit-'));
  const git = (...args) => spawnSync('git', args, { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  try {
    const clone = git('clone', '--quiet', '--bare', '--', address, work);
    if (clone.status !== 0) throw new Error(`cannot read ${address}: ${(clone.stderr || clone.error?.message || '').trim().split('\n').pop()}`);
    if (git('-C', work, 'merge-base', '--is-ancestor', commit, 'HEAD').status === 0) return true;
    const tags = git('-C', work, 'tag', '--contains', commit);
    return tags.status === 0 && tags.stdout.trim() !== '';
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * `keys`: the public keys the signature may fit; without it, those of this ZTR. `unfit` in the answer: the tools
 * without a version for this core. One that is new in this release is refused; one that did not change may be so.
 */
export async function pin(location, { repo = root, fetchImpl = fetch, keys, ownCommit = isOwnCommit } = {}) {
  const beside = (name) => (isAddress(location) ? new URL(name, location).href : join(dirname(location), name));
  const indexBytes = await readLocation(location, MAX_INDEX_BYTES, fetchImpl);
  const signature = await readLocation(beside('index.json.sig'), 4096, fetchImpl).catch((err) => {
    throw new Error(`the list is not signed: ${err.message}`);
  });
  await assertSigned(indexBytes, signature, location, keys);

  const releaseBytes = await readLocation(beside('release.json'), 64 * 1024, fetchImpl);
  const { commit, address } = parseRelease(releaseBytes, indexBytes);
  const index = await parseIndex(indexBytes, location);
  const ofThisRelease = (v) => v.url.startsWith(`${address}/`);
  await checkReleased(index, toolsAddress(repo), (t) => t.versions.some(ofThisRelease));
  if (index.serial === undefined) throw new Error(`${location} has no number (serial), so nobody could tell it from an older list. Make it with pnpm tools:release`);

  const dir = join(repo, 'registry/pinned');
  const current = join(dir, 'index.json');
  if (existsSync(current)) {
    const bytes = await readFile(current);
    const fixed = await parseIndex(bytes, current);
    const number = fixed.serial ?? 0;
    if (index.serial < number) throw new Error(`${location} is older than the fixed list here: its number is ${index.serial}, and ${number} is here`);
    if (index.serial === number && !bytes.equals(indexBytes)) throw new Error(`${location} is another list with the number ${number} of the fixed list here`);
    assertKept(fixed, index);
  }

  if (isAddress(location)) {
    // From the address that was typed: the one in release.json has no signature either.
    const repository = /^(https:\/\/.+)\/releases\/(?:download\/[^/]+|latest\/download)\/[^/]+$/.exec(location)?.[1];
    if (repository === undefined) throw new Error(`cannot tell the repository of the tools from ${location}, so nobody knows whose commit ${commit} is. Download the release and name its folder`);
    if (!String(address).toLowerCase().startsWith(`${repository}/releases/download/`.toLowerCase())) throw new Error(`release.json is of another repository: ${address}`);
    if (!(await ownCommit(repository, commit))) throw new Error(`release.json names the commit ${commit}, which is not on the main branch of ${repository} and in none of its tags`);
  }

  const versions = versionsOf(index);
  for (const v of versions) {
    const name = packageName(v.id, v.version);
    const bytes = await readLocation(!isAddress(location) && ofThisRelease(v) ? beside(name) : v.url, MAX_PACKAGE_BYTES, fetchImpl);
    if (bytes.length !== v.size) throw new Error(`${name}: ${bytes.length} bytes, but the index says ${v.size}`);
    if (sha256(bytes) !== v.sha256) throw new Error(`${name}: its SHA-256 is not the one in the index`);
  }

  await mkdir(dir, { recursive: true });
  for (const [name, bytes] of [['index.json', indexBytes], ['index.json.sig', signature], ['release.json', releaseBytes]]) {
    await writeFile(join(dir, `${name}.new`), bytes);
    await rename(join(dir, `${name}.new`), join(dir, name));
  }
  const { newestForCore } = await coreRegistry();
  const unfit = index.tools.filter((t) => t.versions.length > 0 && newestForCore(t.versions) === null).map((t) => t.id);
  return { commit, count: versions.length, unfit };
}

/** What to print after `pin`. */
export function report({ commit, count, unfit }) {
  const pinned = `registry/pinned: ${count} packages checked, tools repository at ${commit}. Commit all three files.\n`;
  if (unfit.length === 0) return pinned;
  return `${pinned}No version of these tools fits the core of this checkout, so nobody can install them with it: ${unfit.join(', ')}. Each needs a new version in the tools repository.\n`;
}

await runMain(import.meta.url, async (argv) => {
  if (argv.length !== 1 || argv[0].startsWith('-')) throw new Error('usage: pnpm tools:pin <index.json file or address of a release>');
  process.stdout.write(report(await pin(argv[0])));
  if (!isAddress(argv[0])) process.stdout.write('Read from a folder: whether that commit is in the tools repository was not checked.\n');
  if (existsSync(join(root, 'tools'))) process.stdout.write('The tools are here too. To keep them inside an image that is built here, build it with ZTR_TOOLS=bundled.\n');
});
