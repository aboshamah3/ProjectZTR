import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { buildRegistryIndex, generateSigningKeyPair, packTool, signIndex } from '@ztr/core';

interface Io {
  out(s: string): void;
  err(s: string): void;
}

/** `ztr tool pack <dir> --out <dir>`: builds `<id>-<version>.tgz` and prints its sha256. */
export async function toolPackCommand(dir: string | undefined, out: string | undefined, io: Io): Promise<number> {
  if (!dir || !out) {
    io.err('usage: ztr tool pack <dir> --out <dir>\n');
    return 1;
  }
  const r = await packTool(resolve(dir), resolve(out));
  io.out(`${r.file}\nsha256 ${r.sha256}\nsize ${r.size}\n`);
  return 0;
}

/**
 * `ztr tool index <packagesDir> --out registry/index.json [--sign <keyfile>] [--base-url <url>]`.
 * Writes the index; with --sign also writes `<out>.sig` (Ed25519 over the exact bytes written).
 */
export async function toolIndexCommand(
  packagesDir: string | undefined,
  opts: { out?: string; sign?: string; baseUrl?: string },
  io: Io,
): Promise<number> {
  if (!packagesDir || !opts.out) {
    io.err('usage: ztr tool index <packagesDir> --out registry/index.json [--sign <keyfile>] [--base-url <url>]\n');
    return 1;
  }
  const outFile = resolve(opts.out);
  const index = await buildRegistryIndex(resolve(packagesDir), {
    outFile,
    ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
  });
  const bytes = Buffer.from(`${JSON.stringify(index, null, 2)}\n`);
  await mkdir(dirname(outFile), { recursive: true });
  await writeFile(outFile, bytes);
  io.out(`${outFile} (${index.tools.length} tools)\n`);
  if (opts.sign) {
    const key = await readFile(resolve(opts.sign), 'utf8');
    await writeFile(`${outFile}.sig`, `${signIndex(bytes, key)}\n`);
    io.out(`${outFile}.sig\n`);
  }
  return 0;
}

/**
 * `ztr tool keygen --out <keyfile>`: writes a new Ed25519 private key (mode 0600, never
 * overwritten) and prints only the public key, and where it goes: into the code for ProjectZTR's own list
 * (`apps/core/src/tools/list-keys.ts`), into ZTR_REGISTRY_PUBKEYS for a list of one's own.
 */
export async function toolKeygenCommand(out: string | undefined, io: Io): Promise<number> {
  if (!out) {
    io.err('usage: ztr tool keygen --out <keyfile>\n');
    return 1;
  }
  const file = resolve(out);
  if (existsSync(file)) {
    io.err(`${file} already exists; refusing to overwrite a signing key\n`);
    return 1;
  }
  const { publicKey, privateKey } = generateSigningKeyPair();
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, privateKey, { mode: 0o600, flag: 'wx' });
  io.out(
    `private key written to ${file}\n` +
      'The public key below goes\n' +
      "- for ProjectZTR's own list of tools: into apps/core/src/tools/list-keys.ts\n" +
      '- for a list of your own: into ZTR_REGISTRY_PUBKEYS in deploy/.env\n' +
      `public key:\n${publicKey}\n`,
  );
  return 0;
}
