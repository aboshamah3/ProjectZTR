// Small JSON files for the state of updates: read without trusting them, written in one step.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { z } from 'zod';

const MAX_BYTES = 64 * 1024;

/** The parsed file, or null when it is missing, a link, not a regular file, too large or not what `schema` says. */
export async function readJson<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S> | null> {
  try {
    // Without O_NONBLOCK a pipe in place of the file would hang the read.
    const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size > MAX_BYTES) return null;
      const buf = Buffer.alloc(MAX_BYTES + 1);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      if (bytesRead > MAX_BYTES) return null;
      return schema.parse(JSON.parse(buf.toString('utf8', 0, bytesRead)));
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/**
 * Writes `value` beside `path` (mode 0600) and renames it, so nobody reads half a file. `makeDir: false`
 * for a folder the host makes: when it is missing, the write fails.
 */
export async function writeJson(path: string, value: unknown, opts: { makeDir: boolean }): Promise<void> {
  if (opts.makeDir) await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}
