#!/usr/bin/env node
// `pnpm tools:build`, after the tool bundles are built (tsup):
//   1. (a tool's `dist/tool.json`, when its build produced one, is packed instead of tool.json)
//      stages each publishable tools/<id> package (not `_*` dirs such as tools/_template, and not
//      dirs holding a `.draft` marker: those stay `planned` from planned.json) (only the files a package may hold) and packs
//      each as `ztr tool pack` does, into registry/packages/. The NOTICE of a package is the one of the
//      tool and, below it, the software of others in its bundle with their licences (notices.mjs),
//   2. runs `ztr tool index` over registry/packages/ into registry/index.json (git-ignored; the fixed
//      list of a release is registry/pinned/, which this script never touches),
//      Each entry carries `capabilities` (provides plus the derived prospecting, email_sender,
//      inbox_channel:<id>, outreach_step:<kind>) and `providers` (id, name, vendor, needsKey, risk,
//      recommended, signupUrl, keyUrl), so an assistant knows what a tool does before installing it
//      (core's `indexToolMeta`, run by `ztr tool index`),
//   3. (crm, csv-import and inbound-capture are built into the core: no package, not in the index;
//      core's tools.list adds them as active, source core)
//      merges registry/planned.json (planned tools that have no package yet) as
//      `status: "planned"`,
//   4. signs the final bytes into index.json.sig when ZTR_REGISTRY_SIGNING_KEY is set (see
//      signingKeyPem: a key file path from `ztr tool keygen`, or the PEM itself); otherwise it
//      removes a stale index.json.sig. Signing is optional: core trusts this bundled registry
//      without a signature (docs/security.md). The key is never logged.
//   5. removes registry/live.json, which image.mjs may have left there: a build with its modules inside
//      keeps its list, so its core never looks for another one.
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { METAFILE, loadRules, writtenNotice } from './notices.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const cli = join(root, 'apps/cli/dist/index.js');
const packagesDir = join(here, 'packages');
const indexFile = join(here, 'index.json');
const PACKAGE_FILES = ['tool.json', 'settings.schema.json', 'LICENSE', 'NOTICE', 'migrations', 'prompts', 'logos'];

const exists = (p) => stat(p).then(() => true, () => false);

/**
 * Whether `tools/<name>` is published: it holds a tool.json, its name does not start with `_`
 * (the template) and it has no `.draft` marker (a tool still being built).
 */
export async function isPublishable(toolsRoot, name) {
  if (name.startsWith('_')) return false;
  const dir = join(toolsRoot, name);
  if (await exists(join(dir, '.draft'))) return false;
  return exists(join(dir, 'tool.json'));
}

/**
 * The signing key PEM named by ZTR_REGISTRY_SIGNING_KEY. One rule: a value that starts with
 * `-----BEGIN` (after leading whitespace) is the PEM content itself; anything else is a path to the
 * key file (the Dockerfile passes the BuildKit secret mount path). Empty or unset: null (unsigned).
 * Errors never include the value.
 */
export async function signingKeyPem(value) {
  const v = (value ?? '').trim();
  if (v === '') return null;
  if (v.startsWith('-----BEGIN')) return `${v}\n`;
  try {
    return await readFile(resolve(v), 'utf8');
  } catch (err) {
    throw new Error(`ZTR_REGISTRY_SIGNING_KEY: cannot read the key file (${err.code ?? 'error'})`);
  }
}

const ztr = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] }).toString();

/**
 * Stages `toolDir` into `into`. The packed manifest is `dist/tool.json` when the tool's build
 * produced one (a build can replace a value, such as VoyCiv's address), else the
 * committed `tool.json`. `dist/tool.json` itself is not shipped inside the package, nor is what the
 * bundler wrote about the build (`dist/metafile-*.json`).
 */
export async function stage(toolDir, into) {
  const built = join(toolDir, 'dist', 'tool.json');
  const manifestSource = (await exists(built)) ? built : join(toolDir, 'tool.json');
  const manifest = JSON.parse(await readFile(manifestSource, 'utf8'));
  const entryTop = manifest.entry.split('/')[0];
  for (const name of [...PACKAGE_FILES, entryTop]) {
    const src = join(toolDir, name);
    if (await exists(src)) await cp(src, join(into, name), { recursive: true, filter: (from) => !METAFILE.test(basename(from)) });
  }
  if (manifestSource === built) {
    await writeFile(join(into, 'tool.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await rm(join(into, 'dist', 'tool.json'), { force: true });
  }
  if (!(await exists(join(toolDir, manifest.entry)))) {
    throw new Error(`${manifest.id}: ${manifest.entry} is missing; run the tool build first`);
  }
  return manifest;
}

/**
 * Packs every publishable tool under `toolsRoot` into `outDir`. `onStaged(id, stagedManifest, toolDir)`
 * may refuse a tool before it is packed.
 */
export async function packAll(toolsRoot, outDir, onStaged = async () => {}) {
  const { packTool } = await import(join(root, 'apps/core/dist/tools/package.js')); // what `ztr tool pack` runs
  await mkdir(outDir, { recursive: true });
  const rules = await loadRules();
  const tmp = await mkdtemp(join(tmpdir(), 'ztr-tools-build-'));
  try {
    for (const name of (await readdir(toolsRoot)).sort()) {
      const dir = join(toolsRoot, name);
      if (!(await isPublishable(toolsRoot, name))) continue;
      const staged = join(tmp, name);
      await mkdir(staged);
      const m = await stage(dir, staged);
      await onStaged(m, dir);
      const notice = await writtenNotice(dir, m.entry, { rules }).catch((err) => {
        throw new Error(`${m.id}: ${err.message}`);
      });
      if (notice.text !== '') await writeFile(join(staged, 'NOTICE'), notice.text);
      const packed = await packTool(staged, outDir);
      process.stdout.write(`packed ${m.id}@${m.version}: sha256 ${packed.sha256}, packages of others: ${notice.packages.length}\n`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Adds the tools of planned.json that have no package yet and returns the bytes of the index. */
export async function finishIndex(index) {
  const planned = JSON.parse(await readFile(join(here, 'planned.json'), 'utf8'));
  const published = new Set(index.tools.map((m) => m.id));
  for (const m of index.tools) {
    if (!Array.isArray(m.capabilities) || !Array.isArray(m.providers)) {
      throw new Error(`${m.id}: the index entry has no capabilities/providers; rebuild @ztr/cli (pnpm run tools:build builds it first)`);
    }
  }
  for (const p of planned.tools) {
    if (published.has(p.id)) continue;
    index.tools.push({
      id: p.id,
      name: p.name,
      summary: p.summary,
      kind: p.kind,
      provides: p.provides ?? [],
      wizard: p.wizard,
      ...(p.recommendedProviderId ? { recommendedProviderId: p.recommendedProviderId } : {}),
      status: 'planned',
      versions: [],
      // No manifest yet: what it will provide, and no providers to pick from.
      capabilities: p.capabilities ?? p.provides ?? [],
      providers: [],
    });
  }
  index.tools.sort((a, b) => a.id.localeCompare(b.id));
  return Buffer.from(`${JSON.stringify(index, null, 2)}\n`);
}

/**
 * Writes the index core reads, and its signature when ZTR_REGISTRY_SIGNING_KEY is set. `live`: the address of
 * the newest list, for live.json beside it; without one that file goes, and core never asks for a newer list.
 */
export async function writeIndex(file, bytes, live = null) {
  await writeFile(file, bytes);
  const liveFile = join(dirname(file), 'live.json');
  if (live === null) await rm(liveFile, { force: true });
  else await writeFile(liveFile, `${JSON.stringify({ address: live })}\n`);
  const sigFile = `${file}.sig`;
  const keyPem = await signingKeyPem(process.env.ZTR_REGISTRY_SIGNING_KEY);
  if (keyPem !== null) {
    const { signIndex } = await import(join(root, 'apps/core/dist/index.js'));
    let signature;
    try {
      signature = signIndex(bytes, keyPem);
    } catch (err) {
      // Crypto errors can quote key material; report the kind only.
      const why = err?.message === 'signing key must be Ed25519' ? 'not Ed25519' : (err?.code ?? 'invalid key');
      throw new Error(`ZTR_REGISTRY_SIGNING_KEY is not a usable Ed25519 private key (${why})`);
    }
    await writeFile(sigFile, `${signature}\n`);
    process.stdout.write(`signed ${sigFile}\n`);
  } else {
    // A signature over older bytes would no longer verify.
    await rm(sigFile, { force: true });
    process.stdout.write('index built without a signature (optional; core trusts its bundled registry as is)\n');
  }
}

async function build() {
  await rm(packagesDir, { recursive: true, force: true });
  await packAll(join(root, 'tools'), packagesDir);
  ztr('tool', 'index', packagesDir, '--out', indexFile);
  const index = JSON.parse(await readFile(indexFile, 'utf8'));
  const published = index.tools.length;
  await writeIndex(indexFile, await finishIndex(index));
  process.stdout.write(`${indexFile}: ${published} published, ${index.tools.length - published} planned\n`);
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await build();
