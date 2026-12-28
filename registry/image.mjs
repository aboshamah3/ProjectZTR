#!/usr/bin/env node
// The image build's choice of tools (deploy/Dockerfile, build option ZTR_TOOLS):
//   node registry/image.mjs check   prints `bundled` or `download`, or says why the build cannot work
//   node registry/image.mjs place   download: makes the fixed list (registry/pinned/) the index core
//                                   reads (registry/index.json) and removes every package. Beside it,
//                                   registry/live.json says where the list of the newest release is
// The list in the image needs no signature: core trusts the index it ships with, and compares each
// downloaded package with the SHA-256 in it.
import { existsSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isPublishable, writeIndex } from './build.mjs';
import { checkReleased, httpsBase, parseIndex, parseRelease, root, runMain, toolsAddress, toolsMode } from './list.mjs';

export async function check(env = process.env, repo = root) {
  const mode = toolsMode(env, repo);
  if (mode === 'download') {
    if (!existsSync(join(repo, 'registry/pinned/index.json'))) {
      throw new Error('there is no fixed list of tools yet (registry/pinned/). Make one with `pnpm tools:pin <index of a tools release>`, or build with ZTR_TOOLS=bundled.');
    }
    return mode;
  }
  const tools = join(repo, 'tools');
  for (const name of existsSync(tools) ? await readdir(tools) : []) {
    if (await isPublishable(tools, name)) return mode;
  }
  throw new Error('there are no tools in tools/ to put into the image. Check out the tools repository there, or build with ZTR_TOOLS=download.');
}

/**
 * Where the list of the newest release is: GitHub keeps one address for that beside the ones of each release.
 * Null without a tools address, or with one of another shape: then core stays with the fixed list.
 */
export function newestList(repo = root) {
  const address = toolsAddress(repo);
  const releases = '/releases/download';
  if (address === null || !address.endsWith(releases)) return null;
  return `${httpsBase(address, 'ZTR_TOOLS_ADDRESS').slice(0, -releases.length)}/releases/latest/download/index.json`;
}

export async function place(repo = root) {
  const pinned = join(repo, 'registry/pinned');
  const bytes = await readFile(join(pinned, 'index.json'));
  const { commit } = parseRelease(await readFile(join(pinned, 'release.json')), bytes);
  const index = await parseIndex(bytes, 'registry/pinned/index.json');
  await checkReleased(index);
  const live = newestList(repo);
  await rm(join(repo, 'registry/packages'), { recursive: true, force: true });
  await writeIndex(join(repo, 'registry/index.json'), bytes, live);
  process.stdout.write(`registry: the fixed list, ${index.tools.length} tools, tools repository at ${commit}; no packages\n`);
  process.stdout.write(live === null ? 'registry: no address for newer lists, so core keeps this one\n' : `registry: newer lists come from ${live}\n`);
}

await runMain(import.meta.url, async ([command]) => {
  if (command === 'check') process.stdout.write(`${await check()}\n`);
  else if (command === 'place') await place();
  else throw new Error('usage: node registry/image.mjs check|place');
});
