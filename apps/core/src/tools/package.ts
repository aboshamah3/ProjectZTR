import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { LOGO_PATH, ZtrError, ManifestV1, assertSchemaAnnotations, lenient } from '@ztr/sdk';
import { create as tarCreate, entries as tarEntries, extract as tarExtract } from 'tar';

export const MAX_ENTRIES = 2000;
export const MAX_UNPACKED_BYTES = 200 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;

const ROOT_FILES = new Set(['tool.json', 'settings.schema.json', 'LICENSE', 'NOTICE']);
const MIGRATION = /^migrations\/\d{4}_[A-Za-z0-9_.-]+\.sql$/;
const PROMPT = /^prompts\/[A-Za-z0-9_.-]+\.md$/;
/** A logo file is small: the index carries it inline (see `readPackageLogos`). */
export const MAX_LOGO_BYTES = 64 * 1024;
const FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile']);

const bad = (message: string, details?: unknown): ZtrError => new ZtrError('invalid_input', message, details);

/** Normalizes an archive path, refusing absolute paths, `..`, backslashes and NUL. */
function safePath(raw: string): string {
  if (raw.includes('\0') || raw.includes('\\')) throw bad(`unsafe path in package: ${JSON.stringify(raw)}`);
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw bad(`absolute path in package: ${JSON.stringify(raw)}`);
  const parts = raw.split('/').filter((s) => s !== '' && s !== '.');
  if (parts.some((s) => s === '..')) throw bad(`path traversal in package: ${JSON.stringify(raw)}`);
  if (parts.length === 0) throw bad('empty path in package');
  return parts.join('/');
}

interface Scanned {
  entries: { path: string; type: 'file' | 'dir'; size: number }[];
  manifestRaw: Buffer | null;
  /** `logos/<name>.svg|png` files, read whole (each at most MAX_LOGO_BYTES). */
  logos: Map<string, Buffer>;
}

/** Reads every header without writing anything; enforces entry types, paths, count and size. */
async function scanArchive(buf: Buffer): Promise<Scanned> {
  const entries: Scanned['entries'] = [];
  const seen = new Set<string>();
  let manifestRaw: Buffer | null = null;
  const logos = new Map<string, Buffer>();
  let total = 0;
  try {
    // Each entry arrives before its body, so every limit is checked on the header. Leaving the loop
    // stops the decompression; a body that is not read here is skipped.
    for await (const entry of tarEntries(buf, { strict: true })) {
      if (entries.length + 1 > MAX_ENTRIES) throw bad(`package has more than ${MAX_ENTRIES} entries`);
      const isFile = FILE_TYPES.has(entry.type);
      if (!isFile && entry.type !== 'Directory') throw bad(`package entry type ${entry.type} is not allowed`);
      const path = safePath(entry.path);
      if (seen.has(path)) throw bad(`duplicate path in package: ${path}`);
      seen.add(path);
      const size = isFile ? entry.size : 0;
      total += size;
      if (total > MAX_UNPACKED_BYTES) throw bad('package unpacks to more than 200 MB');
      entries.push({ path, type: isFile ? 'file' : 'dir', size });
      if (path === 'tool.json' && isFile) {
        if (size > MAX_MANIFEST_BYTES) throw bad('tool.json is larger than 1 MB');
        manifestRaw = Buffer.from(await entry.bytes());
      } else if (isFile && LOGO_PATH.test(path)) {
        if (size > MAX_LOGO_BYTES) throw bad(`${path} is larger than 64 KB`);
        logos.set(path, Buffer.from(await entry.bytes()));
      }
    }
  } catch (err) {
    throw err instanceof ZtrError ? err : bad(`unreadable package archive: ${(err as Error).message}`);
  }
  return { entries, manifestRaw, logos };
}

/** An invalid tool.json; `details.issues` says where and why. */
function invalidManifest(issues: readonly { path: PropertyKey[]; message: string }[]): ZtrError {
  return bad('tool.json is not a valid manifest', {
    issues: issues.slice(0, 10).map((i) => ({ path: i.path.map(String).join('.'), message: i.message })),
  });
}

/** How a package is read: a field of a newer tool API is dropped. `packTool` refuses it (ManifestV1). */
const PackagedManifest = lenient(ManifestV1);

/** Validates the scanned layout against the manifest: root entries, migrations, prompts, entry file. */
function checkLayout(scanned: Scanned): ManifestV1 {
  if (!scanned.manifestRaw) throw bad('package has no tool.json at its root');
  let json: unknown;
  try {
    json = JSON.parse(scanned.manifestRaw.toString('utf8'));
  } catch {
    throw bad('tool.json is not valid JSON (invalid manifest)');
  }
  const parsed = PackagedManifest.safeParse(json);
  if (!parsed.success) throw invalidManifest(parsed.error.issues);
  const m = parsed.data;
  const entryPath = safePath(m.entry);
  const entryTop = entryPath.split('/')[0]!;
  for (const e of scanned.entries) {
    const top = e.path.split('/')[0]!;
    const nested = e.path.includes('/');
    if (ROOT_FILES.has(top) && !nested && e.type === 'file') continue;
    if (top === 'migrations') {
      if (e.type === 'dir' && !nested) continue;
      if (e.type === 'file' && MIGRATION.test(e.path)) continue;
      throw bad(`migrations must be migrations/NNNN_*.sql (got ${e.path})`);
    }
    if (top === 'prompts') {
      if (e.type === 'dir' && !nested) continue;
      if (e.type === 'file' && PROMPT.test(e.path)) continue;
      throw bad(`prompts must be prompts/*.md (got ${e.path})`);
    }
    if (top === 'logos') {
      if (e.type === 'dir' && !nested) continue;
      if (e.type === 'file' && LOGO_PATH.test(e.path)) continue;
      throw bad(`logos must be logos/<name>.svg or .png (got ${e.path})`);
    }
    if (top === entryTop && !ROOT_FILES.has(top)) continue;
    throw bad(`top-level entry "${top}" is not allowed in a package`);
  }
  if (!scanned.entries.some((e) => e.path === entryPath && e.type === 'file')) {
    throw bad(`entry file ${entryPath} is missing from the package`);
  }
  for (const logo of [m.logo, ...m.providers.map((p) => p.logo)]) {
    if (logo !== undefined && !scanned.entries.some((e) => e.path === logo && e.type === 'file')) {
      throw bad(`logo file ${logo} is missing from the package`);
    }
  }
  return m;
}

/**
 * Validates the `x-options` and `x-context` annotations of the settings schema the manifest
 * points at (`settings.$ref`, inside `dir`); invalid_input names the field. A missing, unreadable
 * or escaping file is left alone here, exactly as before: the settings form then has no schema.
 */
async function checkSettingsAnnotations(dir: string, m: ManifestV1): Promise<void> {
  const ref = m.settings?.$ref;
  if (!ref) return;
  const root = resolve(dir);
  const file = resolve(root, ref);
  if (!file.startsWith(root + sep)) return;
  let json: unknown;
  try {
    json = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return;
  }
  assertSchemaAnnotations(json, 'settings');
}

/** Reads and validates `tool.json` from a package buffer without writing to disk. */
export async function readPackageManifest(buf: Buffer): Promise<ManifestV1> {
  return checkLayout(await scanArchive(buf));
}

/** The manifest and its `logos/*` files (path → bytes), read from a package buffer without writing to disk. */
export async function readPackageWithLogos(buf: Buffer): Promise<{ manifest: ManifestV1; logos: Map<string, Buffer> }> {
  const scanned = await scanArchive(buf);
  return { manifest: checkLayout(scanned), logos: scanned.logos };
}

async function treeStats(dir: string): Promise<{ count: number; bytes: number }> {
  let count = 0;
  let bytes = 0;
  for (const name of await readdir(dir, { recursive: true })) {
    const s = await lstat(join(dir, name));
    count++;
    if (s.isSymbolicLink() || !(s.isFile() || s.isDirectory())) throw bad(`unexpected file type after extraction: ${name}`);
    if (s.isFile()) bytes += s.size;
  }
  return { count, bytes };
}

/**
 * Verifies a package and installs it at `<destDir>/<id>/<version>/` (destDir is
 * `ZTR_DATA_DIR/modules`). Order: SHA-256 first, then a header scan (types, paths, count, size),
 * then manifest and layout checks against `expected`, then strict extraction into a staging dir
 * beside destDir, then an atomic rename. Any failure removes the staging dir and leaves nothing
 * under destDir.
 */
export async function verifyAndExtract(
  buf: Buffer,
  expectedSha256: string,
  destDir: string,
  expected: { id: string; version: string },
): Promise<ManifestV1> {
  const actual = createHash('sha256').update(buf).digest('hex');
  if (actual !== expectedSha256.toLowerCase()) throw bad('package checksum does not match the index');

  const m = checkLayout(await scanArchive(buf));
  if (m.id !== expected.id) throw bad(`manifest id "${m.id}" does not match the index id "${expected.id}"`);
  if (m.version !== expected.version) {
    throw bad(`manifest version "${m.version}" does not match the index version "${expected.version}"`);
  }

  const parent = dirname(destDir);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, '.tool-staging-'));
  const created: string[] = [];
  try {
    await tarExtract({
      input: buf,
      cwd: staging,
      strict: true,
      preservePaths: false,
      preserveOwner: false,
      maxDepth: 32,
      filter: (_path, entry) => FILE_TYPES.has(entry.type) || entry.type === 'Directory',
    });
    const { count, bytes } = await treeStats(staging);
    if (count > MAX_ENTRIES) throw bad(`package has more than ${MAX_ENTRIES} entries`);
    if (bytes > MAX_UNPACKED_BYTES) throw bad('package unpacks to more than 200 MB');
    await checkSettingsAnnotations(staging, m);

    for (const d of [destDir, join(destDir, m.id)]) {
      const exists = await stat(d).then(
        () => true,
        () => false,
      );
      if (!exists) {
        await mkdir(d);
        created.unshift(d);
      }
    }
    const target = join(destDir, m.id, m.version);
    if (await stat(target).then(() => true, () => false)) {
      throw new ZtrError('conflict', `tool ${m.id}@${m.version} is already installed`);
    }
    await rename(staging, target);
    return m;
  } catch (err) {
    await rm(staging, { recursive: true, force: true });
    for (const d of created) await rmdir(d).catch(() => undefined);
    if (err instanceof ZtrError) throw err;
    throw bad(`package extraction failed: ${(err as Error).message}`);
  }
}

async function collectSource(srcDir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const name of (await readdir(join(srcDir, rel))).sort()) {
      const r = rel ? posix.join(rel, name) : name;
      const s = await lstat(join(srcDir, r));
      if (s.isSymbolicLink()) throw bad(`refusing to pack a symlink: ${r}`);
      if (s.isDirectory()) {
        out.push(r);
        await walk(r);
      } else if (s.isFile()) out.push(r);
      else throw bad(`refusing to pack a special file: ${r}`);
    }
  };
  await walk('');
  return out;
}

/**
 * Builds `<outDir>/<id>-<version>.tgz` from a tool directory. The layout rules are the same
 * ones `verifyAndExtract` applies, checked on the finished archive.
 */
export async function packTool(
  srcDir: string,
  outDir: string,
): Promise<{ file: string; sha256: string; size: number; manifest: ManifestV1 }> {
  const raw = await readFile(join(srcDir, 'tool.json')).catch(() => {
    throw bad(`${srcDir} has no tool.json`);
  });
  const parsed = ManifestV1.safeParse(JSON.parse(raw.toString('utf8')));
  if (!parsed.success) throw invalidManifest(parsed.error.issues);
  const m = parsed.data;
  await checkSettingsAnnotations(srcDir, m);
  const paths = await collectSource(srcDir);
  if (paths.length > MAX_ENTRIES) throw bad(`package has more than ${MAX_ENTRIES} entries`);
  await mkdir(outDir, { recursive: true });
  const file = join(outDir, `${m.id}-${m.version}.tgz`);
  await tarCreate({ gzip: true, cwd: srcDir, file, portable: true, noMtime: true, noDirRecurse: true, follow: false }, paths);
  const buf = await readFile(file);
  try {
    checkLayout(await scanArchive(buf));
  } catch (err) {
    await rm(file, { force: true });
    throw err;
  }
  return { file, sha256: createHash('sha256').update(buf).digest('hex'), size: buf.length, manifest: m };
}
