#!/usr/bin/env node
// The version of ProjectZTR, in one place to change and one to check.
//
//   pnpm release:version 0.1.1        writes it into every package and the install commands
//   pnpm release:check [v0.1.1]       do they all say the same, are there notes, is it this tag?
//   node scripts/version.mjs release <tag> <account>   the same, and is all ready to publish? (CI)
//   node scripts/version.mjs notes    the text of CHANGELOG.md for this version (CI)
//
// apps/core/package.json is what a running ZTR reports and what the updater compares. The tools have
// version numbers of their own (tools/<id>/tool.json).
import { createHash, createPublicKey, verify } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(fileURLToPath(import.meta.url), '../..');

/** `1.2.3` only, as apps/core/src/updates/releases.ts and deploy/updater.sh accept it. */
const NUMBER = '(?:0|[1-9]\\d{0,5})';
const VERSION = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}$`);
/** Settings cuts longer release notes (NOTES_MAX in apps/core/src/updates/releases.ts). */
const NOTES_MAX = 2000;
/** The files that tell people which version to clone. */
const INSTALL_FILES = ['README.md', 'AGENTS.md'];
/** The two public keys that may sign the list of modules. */
export const LIST_KEYS_FILE = 'apps/core/src/tools/list-keys.ts';
const BRANCH = /--branch v[0-9][^\s`]*/g;
const PACKAGE_VERSION = /^(\s*"version":\s*")([^"]*)(")/m;

const read = (repo, file) => readFileSync(join(repo, file), 'utf8');
const optional = (repo, file) => (existsSync(join(repo, file)) ? read(repo, file) : '');

/** Every package.json that carries the version: all but the tools. */
export function versionFiles(repo) {
  const inside = (dir) => (existsSync(join(repo, dir)) ? readdirSync(join(repo, dir)).sort().map((name) => `${dir}/${name}/package.json`) : []);
  const others = readdirSync(repo).sort().filter((name) => name !== 'tools' && name !== 'node_modules').map((name) => `${name}/package.json`);
  return ['package.json', ...inside('apps'), ...inside('packages'), ...others].filter((f) => existsSync(join(repo, f)));
}

export const versionOf = (repo) => JSON.parse(read(repo, 'apps/core/package.json')).version;

/** The text under `## <version>` in CHANGELOG.md, without the heading; '' when there is none. */
export function notes(repo, version) {
  const parts = optional(repo, 'CHANGELOG.md').split(/^## +/m).slice(1);
  const own = parts.find((p) => p.split(/\s/, 1)[0] === version);
  return own === undefined ? '' : own.slice(own.indexOf('\n') + 1).trim();
}

/** What does not fit together, in plain sentences; an empty list when all is well. */
export function checkVersion(repo, tag) {
  const version = versionOf(repo);
  const wrong = [];
  if (tag !== undefined && tag !== `v${version}`) wrong.push(`the tag is ${tag}, but the version is ${version}, whose tag is v${version}`);
  for (const file of versionFiles(repo)) {
    const own = JSON.parse(read(repo, file)).version;
    if (own !== version) wrong.push(`${file} says ${own}, not ${version}`);
  }
  for (const file of INSTALL_FILES) {
    const named = read(repo, file).match(BRANCH) ?? [];
    if (named.length === 0) wrong.push(`${file} names no version to install (--branch v${version})`);
    for (const other of new Set(named)) if (other !== `--branch v${version}`) wrong.push(`${file} says ${other}, not v${version}`);
  }
  const text = notes(repo, version);
  if (text === '') wrong.push(`CHANGELOG.md has no notes under "## ${version}"`);
  if (text.length > NOTES_MAX) wrong.push(`the notes for ${version} have ${text.length} characters; Settings shows ${NOTES_MAX}`);
  return wrong;
}

/** The keys in LIST_KEYS, read as text because this runs before anything is installed; null when a line is not a key. */
export function listKeys(repo) {
  const block = /^export const LIST_KEYS: readonly string\[\] = \[\n([^\]]*)\];$/m.exec(optional(repo, LIST_KEYS_FILE))?.[1];
  if (block === undefined) return null;
  const written = block.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('//'));
  const keys = written.map((line) => /^'([^']*)',(?: *\/\/.*)?$/.exec(line)?.[1]);
  return keys.includes(undefined) ? null : keys;
}

/** `listKeysProblem` of apps/core/src/tools/list-keys.ts once more, for the same reason; the test compares the two. */
function listKeysProblem(keys) {
  if (keys === null) return `${LIST_KEYS_FILE} is missing or not written as expected: one key in single quotes on each line of LIST_KEYS`;
  if (keys.length !== 2) {
    return `list-keys.ts has ${keys.length} public key${keys.length === 1 ? '' : 's'}, and it needs 2: make them with "ztr tool keygen" on your own computer`;
  }
  const bad = keys.findIndex((key) => !isPublicKey(key));
  if (bad !== -1) return `key ${bad + 1} in list-keys.ts is not a public key as "ztr tool keygen" prints it`;
  if (keys[0] === keys[1]) return 'list-keys.ts has the same key twice: the second one is for the day the first is lost';
  return null;
}

function isPublicKey(text) {
  try {
    const key = createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' && key.export({ type: 'spki', format: 'der' }).toString('base64') === text;
  } catch {
    return false;
  }
}

/**
 * What is wrong with the fixed list of tools, in a sentence: `pnpm tools:pin` checked it, but a list put in by hand
 * looks the same. `keys` is null while there are no good ones.
 */
function pinnedProblem(repo, keys) {
  const file = (name) => join(repo, 'registry/pinned', name);
  if (!['index.json', 'index.json.sig', 'release.json'].every((name) => existsSync(file(name)))) return 'registry/pinned/ is missing or not complete: release the tools first, then run pnpm tools:pin';
  const index = readFileSync(file('index.json'));
  const signature = Buffer.from(readFileSync(file('index.json.sig'), 'utf8').trim(), 'base64');
  const signed = keys === null || keys.some((key) => verify(null, index, createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }), signature));
  if (!signed) return `registry/pinned/index.json is not signed with a key in ${LIST_KEYS_FILE}: run pnpm tools:pin again`;
  let release;
  try {
    release = JSON.parse(readFileSync(file('release.json'), 'utf8'));
  } catch {
    // no checksum then
  }
  if (release?.indexSha256 !== createHash('sha256').update(index).digest('hex')) return 'registry/pinned/release.json belongs to another index.json: run pnpm tools:pin again';
  return null;
}

/** `checkVersion`, and whether `account` can publish this release so that installations find all of it. */
export function checkRelease(repo, tag, account) {
  const wrong = checkVersion(repo, tag);
  const setting = (key) => (new RegExp(`^${key}=(.*)$`, 'm').exec(optional(repo, 'deploy/.env.template'))?.[1] ?? '').trim();
  const images = setting('ZTR_IMAGE_ADDRESS');
  const own = `ghcr.io/${account.toLowerCase()}`;
  if (images !== own) wrong.push(`ZTR_IMAGE_ADDRESS in deploy/.env.template is ${images || 'empty'}, but this repository publishes to ${own}`);
  if (setting('ZTR_TOOLS_ADDRESS') === '') wrong.push('ZTR_TOOLS_ADDRESS in deploy/.env.template is empty');
  const keys = listKeys(repo);
  const badKeys = listKeysProblem(keys);
  const pinned = pinnedProblem(repo, badKeys === null ? keys : null);
  if (pinned !== null) wrong.push(pinned);
  if (badKeys !== null) wrong.push(badKeys);
  if (/<!-- OWNER:/.test(optional(repo, 'SECURITY.md'))) wrong.push('SECURITY.md still has the line marked OWNER: put the address for security reports there');
  return wrong;
}

/** Writes `version` into every file that names it. The notes in CHANGELOG.md are a person's work. */
export function setVersion(repo, version) {
  if (!VERSION.test(version)) throw new Error(`"${version}": a version looks like 1.2.3`);
  const edit = (file, change) => writeFileSync(join(repo, file), change(read(repo, file)));
  for (const file of versionFiles(repo)) edit(file, (text) => text.replace(PACKAGE_VERSION, `$1${version}$3`));
  for (const file of INSTALL_FILES) edit(file, (text) => text.replace(BRANCH, `--branch v${version}`));
}

function main([command, ...args]) {
  if (command === 'notes') return void process.stdout.write(`${notes(ROOT, versionOf(ROOT))}\n`);
  if (command === 'set' && args.length === 1) {
    setVersion(ROOT, args[0]);
    process.stdout.write(`The version is ${args[0]} now.\n`);
  } else if (!(command === 'check' && args.length <= 1) && !(command === 'release' && args.length === 2)) {
    throw new Error('usage: node scripts/version.mjs set <version> | check [<tag>] | release <tag> <account> | notes');
  }
  const wrong = command === 'release' ? checkRelease(ROOT, args[0], args[1]) : checkVersion(ROOT, command === 'check' ? args[0] : undefined);
  if (wrong.length === 0) return void process.stdout.write(`${versionOf(ROOT)}: every file agrees\n`);
  if (command === 'set') process.stdout.write(`Still to do:\n${wrong.map((w) => `- ${w}\n`).join('')}`);
  else throw new Error(wrong.join('\nerror: '));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`error: ${err.message}\n`);
    process.exitCode = 1;
  }
}
