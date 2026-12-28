#!/usr/bin/env node
// `pnpm tools:checkout [<address or folder of the tools repository>]`: puts the tools into tools/, to
// build, test or change them here. It takes the commit that the fixed list of this version names
// (registry/pinned/release.json), and the newest one while there is no list.
//
// Without an argument the repository is the one ZTR_TOOLS_ADDRESS in deploy/.env.template points to.
// A tools/ folder is only touched when nothing in it can be lost: it is a checkout of its own, without
// uncommitted changes and without commits that are on no branch. Git-ignored files (builds) stay.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isCommit, root, runMain, toolsAddress } from '../registry/list.mjs';

/** Never asks for a name or password: a repository that does not exist would look like one that needs them. */
function git(dir, ...args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
  } catch (err) {
    throw new Error(`git ${args.find((a) => !a.startsWith('-'))} failed: ${String(err.stderr || err.message).trim().split('\n').pop()}`);
  }
}
const works = (dir, ...args) => {
  try {
    git(dir, ...args);
    return true;
  } catch {
    return false;
  }
};

/** The address of the repository whose releases ZTR downloads. */
function repositoryAddress(repo) {
  const releases = toolsAddress(repo);
  if (releases === null) {
    throw new Error('The tools have no address yet: ZTR_TOOLS_ADDRESS in deploy/.env.template is empty. If you have their repository, name it: pnpm tools:checkout <address or folder>');
  }
  const address = releases.replace(/\/releases\/download$/, '');
  if (address === releases) throw new Error(`cannot tell the repository from ${releases} (deploy/.env.template). Name it: pnpm tools:checkout <address or folder>`);
  return address;
}

/** The commit in registry/pinned/, or null while no release of the tools is pinned. */
function pinnedCommit(repo) {
  const file = join(repo, 'registry/pinned/release.json');
  if (!existsSync(file)) return null;
  const { commit } = JSON.parse(readFileSync(file, 'utf8'));
  if (!isCommit(commit ?? '')) throw new Error('registry/pinned/release.json names no commit (40 hexadecimal digits)');
  return commit;
}

/** Throws unless `tools` can be moved to another commit without losing anything. */
function assertNothingToLose(repo, tools) {
  if (works(repo, 'rev-parse', '--git-dir') && git(repo, 'ls-files', '--', 'tools') !== '') throw new Error('tools/ is part of this repository: there is nothing to check out');
  if (!works(tools, 'rev-parse', 'HEAD') || realpathSync(git(tools, 'rev-parse', '--show-toplevel')) !== realpathSync(tools)) {
    throw new Error('tools/ is there, but it is not a checkout of the tools repository. Move it away, then run this again');
  }
  if (git(tools, 'status', '--porcelain') !== '') throw new Error('tools/ has changes that are not committed. Commit them on a branch or undo them, then run this again');
  if (git(tools, 'for-each-ref', '--contains', 'HEAD') === '') throw new Error('tools/ has commits that are on no branch. Keep them with `git -C tools switch -c <name>`, then run this again');
}

const cloneInto = (from, repo) => git(repo, 'clone', '--quiet', '--no-checkout', '--', from, 'tools');

/** Returns the commit tools/ is at, whether the fixed list names it, and whether anything changed. */
export function checkout({ repo = root, address, clone = cloneInto } = {}) {
  const from = address ?? repositoryAddress(repo);
  const commit = pinnedCommit(repo);
  const tools = join(repo, 'tools');
  const isNew = !existsSync(tools) || readdirSync(tools).length === 0;
  if (!isNew) assertNothingToLose(repo, tools);
  const before = isNew ? null : git(tools, 'rev-parse', 'HEAD');
  try {
    if (isNew) clone(from, repo);
    let target = commit;
    if (commit === null) {
      git(tools, 'fetch', '--quiet', '--', from, 'HEAD');
      target = git(tools, 'rev-parse', 'FETCH_HEAD');
    } else {
      const has = () => works(tools, 'cat-file', '-e', `${commit}^{commit}`);
      // A commit that is newer than the checkout, or that no branch leads to, can be asked for by its name.
      if (!has()) works(tools, 'fetch', '--quiet', '--', from, commit);
      if (!has()) throw new Error(`${from} does not have the commit ${commit}, which registry/pinned/release.json names`);
    }
    if (target !== before) git(tools, 'checkout', '--quiet', '--detach', '--no-overwrite-ignore', target);
    return { commit: target, pinned: commit !== null, changed: target !== before };
  } catch (err) {
    if (isNew) rmSync(tools, { recursive: true, force: true });
    throw err;
  }
}

await runMain(import.meta.url, async (argv) => {
  if (argv.length > 1 || argv[0]?.startsWith('-')) throw new Error('usage: pnpm tools:checkout [<address or folder of the tools repository>]');
  // git would read the name of a folder from inside tools/.
  const address = argv[0] !== undefined && existsSync(argv[0]) ? resolve(argv[0]) : argv[0];
  const { commit, pinned, changed } = checkout({ address });
  process.stdout.write(`tools/ ${changed ? 'is' : 'was already'} at ${commit}, ${pinned ? 'the commit this version of ProjectZTR names' : 'the newest commit: no release of the tools is pinned here yet'}.\n`);
  process.stdout.write('Next: pnpm install && pnpm tools:build. Before you change a tool, make a branch: git -C tools switch -c <name>\n');
});
