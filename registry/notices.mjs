// The software of others in a tool package: which npm packages the built files hold, and their copyright
// notices and licence texts. registry/build.mjs writes it below the hand-written NOTICE of the tool when
// it packs the tool; the NOTICE in tools/<id>/ itself is never changed.
//
// The list comes from the bundler (tsup's `metafile: true`: dist/metafile-<format>.json names every file
// that has bytes in a built file), never from package.json. The texts come from the licence files of the
// packages, and from scripts/licences-texts.json for a package that ships none and for code that a
// package already carries inside. The same input gives the same bytes.
//
// It stops the build when a package has no licence text, or a licence that `pnpm licences:check` does not
// allow (scripts/licences-rule.mjs, exceptions in scripts/licences-allow.json).
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { isBuiltin } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isAllowed } from '../scripts/licences-rule.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Written by tsup beside the bundle. Never part of a package. */
export const METAFILE = /^metafile-[a-z]+\.json$/;
export const HEADING = 'Software of others in this package';

const NPM_DIR = `${sep}node_modules${sep}`;
const CODE = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.cts', '.mts', '.tsx', '.json', '.map', '.html', '.css']);
const LICENCE_FILE = /^(licen[cs]es?|copying|unlicense)([.-]|$)/i;
const NOTICE_FILE = /notice|copyright|third.?party/i;

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const inside = (dir, file) => file.startsWith(dir + sep);
/** The text as it is, with one kind of line end and no space at the ends. */
const tidy = (text) => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/^\n+|\n+$/g, '');
const words = (text) => text.replace(/\s+/g, ' ').trim();

export async function loadRules(root = repo) {
  const [texts, allow, apache] = await Promise.all([
    readJson(join(root, 'scripts/licences-texts.json')),
    readJson(join(root, 'scripts/licences-allow.json')),
    readFile(join(root, 'LICENSE'), 'utf8'),
  ]);
  return {
    texts: { ...Object.fromEntries(Object.entries(texts.texts).map(([id, lines]) => [id, lines.join('\n')])), 'Apache-2.0': tidy(apache) },
    packages: texts.packages,
    inside: texts.inside,
    exceptions: new Set(allow.packages.map((p) => p.name)),
  };
}

/** Every file below `dir`, as paths from `dir`. */
async function filesIn(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) if (e.isFile()) out.push(relative(dir, join(e.parentPath, e.name)));
  return out.sort(byText);
}

/**
 * The files of others that have bytes in the built files of the tool, by package folder:
 * folder → { name, files }. `entry` is the entry of its manifest.
 */
export async function bundledPackages(toolDir, entry, root = repo) {
  const dir = resolve(toolDir);
  const built = join(dir, dirname(entry));
  const names = (await readdir(built)).filter((n) => METAFILE.test(n)).sort(byText);
  if (names.length === 0) throw new Error(`${dirname(entry)}/ has no metafile: set \`metafile: true\` in tsup.config.ts and build the tool again`);
  const outputs = new Set();
  const packages = new Map();
  for (const name of names) {
    for (const [output, { inputs }] of Object.entries((await readJson(join(built, name))).outputs)) {
      outputs.add(resolve(dir, output));
      for (const [input, { bytesInOutput }] of Object.entries(inputs)) {
        if (bytesInOutput === 0) continue; // left out by the bundler
        // `(disabled):path` and the like: a namespace before the path.
        const path = input.replace(/^[\w()-]+:(?![\\/]{2})/, '');
        if (path !== input && isBuiltin(path)) continue;
        const file = resolve(dir, path);
        const at = file.lastIndexOf(NPM_DIR);
        if (at < 0) {
          if (inside(dir, file) || inside(root, file)) continue; // our own code
          throw new Error(`cannot tell whose file this is: ${input}`);
        }
        const parts = file.slice(at + NPM_DIR.length).split(sep);
        const pkg = parts.slice(0, parts[0].startsWith('@') ? 2 : 1).join('/');
        const folder = join(file.slice(0, at + NPM_DIR.length), pkg);
        if (!packages.has(folder)) packages.set(folder, { name: pkg, files: new Set() });
        packages.get(folder).files.add(file);
      }
    }
  }
  // A file the bundler does not know could hold anything. A tool's own steps write only JSON (a manifest, a schema).
  const files = dirname(entry) === '.' ? [entry] : (await filesIn(built)).map((f) => join(dirname(entry), f));
  const unknown = files.filter((f) => !outputs.has(resolve(dir, f)) && extname(f) !== '.json');
  if (unknown.length > 0) throw new Error(`not in the bundler's metafile: ${unknown.join(', ')}`);
  return packages;
}

/** The licence named in a package.json, in its present form or an old one; '' when it names none. */
export function licenceOf(manifest) {
  const one = (l) => (typeof l === 'string' ? l : (l?.type ?? ''));
  if (Array.isArray(manifest.licenses)) return manifest.licenses.map(one).join(' OR ');
  return one(manifest.license ?? manifest.licenses);
}

/** Licence and notice files at the root of the package and in every folder that a bundled file comes from. */
async function licenceFiles(folder, files) {
  const dirs = new Set([folder]);
  for (const f of files) for (let d = dirname(f); inside(folder, d); d = dirname(d)) dirs.add(d);
  const found = { licence: [], notice: [] };
  for (const d of [...dirs].sort(byText)) {
    for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => byText(a.name, b.name))) {
      if (!e.isFile() || CODE.has(extname(e.name).toLowerCase())) continue;
      const kind = LICENCE_FILE.test(e.name) ? 'licence' : NOTICE_FILE.test(e.name) ? 'notice' : null;
      const text = kind && tidy(await readFile(join(d, e.name), 'utf8'));
      if (text) found[kind].push(text);
    }
  }
  return found;
}

const COMMENT = /^[ \t]*(?:\/\*[\s\S]*?\*\/|\/\/.*(?:\n[ \t]*\/\/.*)*)/gm;
const RIGHTS = [
  /\b[Cc]opyright(?: ?\([Cc]\)| ©)? (?:\d{4}|[A-Z])/,
  /\([Cc]\) ?\d{4}/,
  /\b[Ll]icen[cs]ed under\b/,
  /\b(?:MIT|BSD|ISC|Apache(?:[ -]2(?:\.0)?)?)[ -][Ll]icen[cs]ed?\b/,
  /\bunder (?:the )?(?:MIT|BSD|ISC|Apache)\b/,
  /SPDX-License-Identifier/,
];

/** Paragraphs that belong to a notice: the holder, the licence, its conditions. */
const TERMS = [...RIGHTS, /\bPermission (?:to|is)\b/, /\bRedistributions? \b/, /\bWARRANT(?:Y|IES)\b/, /\b(?:License|LICENSE)\b/];
const says = (rules, text) => rules.some((r) => r.test(text));

/** Comments in a source file that name a holder or a licence. The bundler drops most of them. */
export function rightsComments(source) {
  const out = [];
  for (const [comment] of source.replace(/\r\n?/g, '\n').matchAll(COMMENT)) {
    if (!says(RIGHTS, comment)) continue;
    const raw = comment.trimStart().replace(/^\/\*+!?/, '').replace(/\**\/$/, '').split('\n');
    // Take the marks of the comment away, not the stars of a list in it.
    const starred = raw.slice(1).every((l) => /^\s*(?:\*|$)/.test(l));
    const lines = raw.map((l) => (l.trimStart().startsWith('//') ? l.trimStart().replace(/^\/\/+!? ?/, '') : starred ? l.replace(/^\s*\*+ ?/, '') : l));
    const text = tidy(lines.filter((l) => !/^\s*[*=-]{4,}\s*$/.test(l)).join('\n')).replace(/\n{3,}/g, '\n\n');
    // What follows the notice describes the code.
    const parts = text.split('\n\n');
    while (parts.length > 1 && !says(TERMS, parts.at(-1))) parts.pop();
    const indent = Math.min(...parts.join('\n').split('\n').filter((l) => l !== '').map((l) => l.search(/\S/)));
    out.push(parts.join('\n\n').replace(new RegExp(`^ {${indent}}`, 'gm'), ''));
  }
  return out;
}

const holder = ({ name, copyright }) => `${name}: ${copyright.join('\n  ')}`;

/** What the NOTICE of the package must say about the software of others; null when it holds none. */
export async function thirdPartyNotice(toolDir, entry, { root = repo, rules } = {}) {
  const { texts, packages: byHand, inside: carried, exceptions } = rules ?? (await loadRules(root));
  const problems = [];
  const allowed = (name, licence) => {
    if (!isAllowed(licence) && !exceptions.has(name)) problems.push(`${name}: the licence ${licence || '(none named)'} is not allowed (scripts/licences-rule.mjs)`);
  };
  const standard = (name, item) => {
    if (!texts[item.licence]) problems.push(`${name}: scripts/licences-texts.json has no text for ${item.licence}`);
    return { name, licence: item.licence, copyright: item.copyright };
  };

  // Two copies of one version (pnpm makes one for each set of peers) are one package.
  const found = new Map();
  for (const [folder, { name, files }] of await bundledPackages(toolDir, entry, root)) {
    const manifest = await readJson(join(folder, 'package.json'));
    const id = `${name} ${manifest.version}`;
    const p = found.get(id) ?? { id, name, version: manifest.version, licence: licenceOf(manifest), folder, files: [], comments: new Set() };
    p.files.push(...files);
    found.set(id, p);
  }
  if (found.size === 0) return null;

  const list = [...found.values()].sort((a, b) => byText(a.name, b.name) || byText(a.version, b.version));
  for (const p of list) {
    const hand = byHand[p.name];
    if (hand && p.licence && hand.licence !== p.licence) problems.push(`${p.id}: its package.json says ${p.licence}, scripts/licences-texts.json ${hand.licence}`);
    p.licence ||= hand?.licence ?? '';
    allowed(p.name, p.licence);
    const own = await licenceFiles(p.folder, p.files);
    p.texts = [...own.licence, ...own.notice];
    p.standard = [];
    if (own.licence.length === 0) {
      if (hand) p.standard.push(standard(p.id, hand));
      else problems.push(`${p.id}: no licence text in the package; add it to scripts/licences-texts.json`);
    }

    const more = carried[p.name];
    const sources = [];
    for (const f of [...new Set(p.files)].sort(byText)) if (CODE.has(extname(f)) && extname(f) !== '.json') sources.push(await readFile(f, 'utf8'));
    if (more && more.version !== p.version) problems.push(`${p.id}: scripts/licences-texts.json says what ${more.version} carries inside; look again`);
    if (!more && sources.some((s) => s.includes('Bundled license information:'))) problems.push(`${p.id} carries other packages inside; name them in scripts/licences-texts.json`);
    p.holds = (more?.holds ?? []).map((item) => {
      allowed(item.name, item.licence);
      return { ...standard(`${item.name} (in ${p.id})`, item), short: item.name };
    });

    const known = words(p.texts.join('\n'));
    for (const s of sources) for (const c of rightsComments(s)) if (!known.includes(words(c))) p.comments.add(c);
  }
  if (problems.length > 0) throw new Error(`the licences of the software in the package:\n${problems.map((x) => `  - ${x}`).join('\n')}`);

  // Each text once, with a number: first the ones from the packages, then the standard ones.
  const numbered = new Map();
  const number = (key, make) => {
    if (!numbered.has(key)) numbered.set(key, { n: numbered.size + 1, body: '', ...make });
    return numbered.get(key);
  };
  for (const p of list) p.refs = p.texts.map((t) => number(t, { body: t }).n);
  for (const p of list) {
    for (const item of [...p.standard, ...p.holds]) {
      const t = number(`standard ${item.licence}`, { holders: new Set(), body: texts[item.licence] });
      t.holders.add(holder(item));
      item.n = t.n;
    }
    p.refs.push(...p.standard.map((s) => s.n));
  }

  const line = (name, licence, refs) => `- ${name}, ${licence} [${[...new Set(refs)].sort((a, b) => a - b).join(', ')}]`;
  const out = [HEADING, '='.repeat(HEADING.length), ''];
  out.push(
    'The build of the tools writes this part from what the files of this package really hold.',
    `They hold code of ${list.length === 1 ? 'this npm package' : `these ${list.length} npm packages`}. The number in brackets is that of the licence text below.`,
    ...(list.some((p) => p.holds.length > 0) ? ['A line further in names code that the package above it carries inside.'] : []),
    '',
  );
  for (const p of list) {
    out.push(line(p.id, p.licence, p.refs));
    for (const item of p.holds) out.push(`  ${line(item.short, item.licence, [item.n])}`);
  }
  const comments = list.filter((p) => p.comments.size > 0);
  if (comments.length > 0) {
    out.push('', 'Notices in their source files', '-----------------------------');
    for (const p of comments) {
      out.push('', `${p.id}:`);
      for (const c of [...p.comments].sort(byText)) out.push('', c.replace(/^(?=.)/gm, '  '));
    }
  }
  for (const { n, holders, body } of numbered.values()) {
    out.push('', `[${n}]`, '-'.repeat(`[${n}]`.length), '');
    if (holders) out.push(...[...holders].sort(byText), '');
    out.push(body);
  }
  return { text: `${out.join('\n')}\n`, packages: list.map((p) => ({ name: p.name, version: p.version, licence: p.licence, holds: p.holds.length })) };
}

/** The NOTICE of a package: the hand-written one word for word, then the part above. */
export async function writtenNotice(toolDir, entry, options) {
  const file = join(toolDir, 'NOTICE');
  const hand = (await stat(file).then(() => true, () => false)) ? await readFile(file, 'utf8') : '';
  const generated = await thirdPartyNotice(toolDir, entry, options);
  if (!generated) return { text: hand, packages: [] };
  const gap = hand === '' ? '' : hand.endsWith('\n') ? '\n\n' : '\n\n\n';
  return { text: `${hand}${gap}${generated.text}`, packages: generated.packages };
}
