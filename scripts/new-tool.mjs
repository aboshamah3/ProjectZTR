#!/usr/bin/env node
// Scaffolds a tool package from tools/_template:
//
//   node scripts/new-tool.mjs <id> [--name "<Name>"] [--provider <id> --mode code|api] [--capability <cap>]
//
// Copies the template to tools/<id>/, replaces the placeholders, and sets the single provider
// (mode, and for api its auth, egress and price) and `provides` in tool.json. The scaffold keeps the template's `.draft`
// marker: registry/build.mjs does not publish it until the marker is deleted (see DONE.md).
// Refuses an invalid id or an existing directory. `--tools-dir <path>` writes elsewhere (tests).
import { cp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
export const TEMPLATE_DIR = join(root, 'tools', '_template');

export const TOOL_ID = /^[a-z][a-z0-9-]{1,40}$/;
const PROVIDER_ID = /^[a-z][a-z0-9-]*$/;
const CAPABILITY = /^[a-z][a-z0-9.]*@\d+$/;
const SKIP = new Set(['node_modules', 'dist', '.turbo', 'variants']);

const exists = (p) => stat(p).then(() => true, () => false);

/** "zz-probe" -> "Zz probe"; "builtin" -> "Built-in". */
function titleOf(id) {
  if (id === 'builtin') return 'Built-in';
  const words = id.split('-');
  return [words[0].charAt(0).toUpperCase() + words[0].slice(1), ...words.slice(1)].join(' ');
}

async function files(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await files(p)));
    else out.push(p);
  }
  return out;
}

/**
 * Creates `<toolsDir>/<id>` from the template. Returns the new directory.
 * @param {{ id: string, name?: string, provider?: string, mode?: 'code' | 'api', capability?: string,
 *           toolsDir?: string, templateDir?: string }} o
 */
export async function scaffold(o) {
  const { id } = o;
  if (typeof id !== 'string' || !TOOL_ID.test(id)) {
    throw new Error(`invalid tool id "${id}": use ${TOOL_ID.source} (lower case, digits and "-", 2-41 characters)`);
  }
  const mode = o.mode ?? 'code';
  if (mode !== 'code' && mode !== 'api') throw new Error(`invalid --mode "${mode}": use code or api`);
  if (mode === 'api' && !o.provider) throw new Error('--mode api needs --provider <id> (the vendor, e.g. "hunter")');
  const providerId = o.provider ?? 'builtin';
  if (!PROVIDER_ID.test(providerId)) throw new Error(`invalid --provider "${providerId}": use ${PROVIDER_ID.source}`);
  if (o.capability !== undefined && !CAPABILITY.test(o.capability)) {
    throw new Error(`invalid --capability "${o.capability}": use name@major, e.g. email.verify@1`);
  }
  const name = o.name?.trim() || titleOf(id);
  const templateDir = o.templateDir ?? TEMPLATE_DIR;
  const toolsDir = o.toolsDir ?? join(root, 'tools');
  const dest = join(toolsDir, id);
  if (await exists(dest)) throw new Error(`${dest} already exists; pick another id or remove it first`);

  await cp(templateDir, dest, {
    recursive: true,
    filter: (src) => !SKIP.has(src.slice(templateDir.length + 1).split(/[\\/]/)[0] ?? ''),
  });
  if (mode !== 'code') {
    const variant = join(templateDir, 'variants', mode);
    if (await exists(variant)) await cp(variant, dest, { recursive: true });
  }

  const values = {
    __ID__: id,
    // Action ids allow no "-" (ACTION_ID_PATTERN): `zz-probe` -> `zz_probe.ping`.
    __ACTION_PREFIX__: id.replaceAll('-', '_'),
    __NAME__: name,
    __PROVIDER_ID__: providerId,
    __PROVIDER_NAME__: titleOf(providerId),
    __CAPABILITY__: o.capability ?? 'none yet (add it to tool.json `provides` and implement it here)',
  };
  const placeholder = new RegExp(Object.keys(values).join('|'), 'g');
  for (const file of await files(dest)) {
    const text = await readFile(file, 'utf8');
    const next = text.replace(placeholder, (k) => values[k]);
    if (next !== text) await writeFile(file, next);
  }

  const manifestFile = join(dest, 'tool.json');
  const m = JSON.parse(await readFile(manifestFile, 'utf8'));
  if (mode === 'api') {
    m.kind = 'connector';
    // The template's provider costs nothing; what a vendor charges is not known yet, so the price starts high.
    const pricing = {
      billing: 'money',
      default: { maxUsd: 1 },
      note: 'Replace with the most one call may cost. 1 is a placeholder, high on purpose.',
    };
    Object.assign(m.providers[0], { mode, auth: { type: 'api_key' }, egress: ['api.example.com'], signupUrl: 'https://example.com/signup', pricing });
  }
  m.provides = o.capability ? [o.capability] : [];
  await writeFile(manifestFile, `${JSON.stringify(m, null, 2)}\n`);
  return dest;
}

function parseArgs(argv) {
  const o = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const flag = { '--name': 'name', '--provider': 'provider', '--mode': 'mode', '--capability': 'capability', '--tools-dir': 'toolsDir' }[a];
    if (flag) {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      o[flag] = v;
    } else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else rest.push(a);
  }
  if (rest.length !== 1) {
    throw new Error('usage: node scripts/new-tool.mjs <id> [--name "<Name>"] [--provider <id> --mode code|api] [--capability <cap>]');
  }
  return { ...o, id: rest[0], ...(o.toolsDir ? { toolsDir: resolve(o.toolsDir) } : {}) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const dest = await scaffold(args);
    // The template in the public repository has no test.
    const { scripts } = JSON.parse(await readFile(join(dest, 'package.json'), 'utf8'));
    process.stdout.write(
      `created ${dest}\nnext: pnpm install --no-frozen-lockfile, then pnpm --filter @ztr/tool-${args.id} typecheck${scripts.test ? ' && test' : ''};\n` +
        'work through DONE.md and delete .draft to publish.\n',
    );
  } catch (err) {
    process.stderr.write(`new-tool: ${err.message}\n`);
    process.exitCode = 1;
  }
}

