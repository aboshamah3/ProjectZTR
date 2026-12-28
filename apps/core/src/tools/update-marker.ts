// A note on disk that the update of a tool has begun: its tables are migrated before the workspace's own
// transaction commits, so a server that stops in between finds here, at its next start, what to finish.
import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { ZtrError } from '@ztr/sdk';
import type { Env } from '../env.js';
import { log } from '../log.js';
import { readJson } from '../updates/files.js';

/** Beside the installed tools, never among them: the loader reads every folder name there as a tool. */
const DIR_NAME = 'tool-updates';
const SUFFIX = '.json';
const TOOL_ID = /^[a-z][a-z0-9-]{1,40}$/;
/** A version becomes the name of a folder. */
const Version = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);

/** Fields it does not know are left out, so a marker of a newer ZTR is still read after going back. */
const UpdateMarker = z.object({
  workspaceId: z.string().min(1),
  toolId: z.string().regex(TOOL_ID),
  from: Version,
  to: Version,
  /** SHA-256 of the package: a reinstall has the same version on both sides, only this tells whether it finished. */
  checksum: z.string().regex(/^[0-9a-f]{64}$/),
});
export type UpdateMarker = z.infer<typeof UpdateMarker>;

/** `ToolRuntime` has it. */
interface DataFolder {
  env: Pick<Env, 'ZTR_DATA_DIR'>;
}

const markerDir = (rt: DataFolder): string => resolve(rt.env.ZTR_DATA_DIR, DIR_NAME);

function markerPath(rt: DataFolder, toolId: string): string {
  if (!TOOL_ID.test(toolId)) throw new ZtrError('invalid_input', `invalid tool id "${toolId}"`);
  return join(markerDir(rt), `${toolId}${SUFFIX}`);
}

/** Makes the names in a folder survive a power cut, as `sync` on a file does for what is in it. */
async function syncDir(dir: string): Promise<void> {
  const fh = await open(dir, 'r');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** One marker per tool, whichever workspace updates it: updates of one tool wait for each other. It replaces an earlier one. */
export async function writeUpdateMarker(rt: DataFolder, marker: UpdateMarker): Promise<void> {
  const path = markerPath(rt, marker.toolId);
  const text = `${JSON.stringify(UpdateMarker.parse(marker))}\n`;
  const dir = dirname(path);
  if (await mkdir(dir, { recursive: true })) await syncDir(dirname(dir));
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  try {
    const fh = await open(tmp, 'wx', 0o600);
    try {
      await fh.writeFile(text);
      // Before the rename: otherwise a power cut can leave the name with nothing in it.
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  await syncDir(dir);
}

/** The updates that began and did not end. What cannot be read is reported and left where it is: it must not stop a start. */
export async function openUpdateMarkers(rt: DataFolder): Promise<UpdateMarker[]> {
  const dir = markerDir(rt);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') log.error('the folder with the started tool updates could not be read', { dir, code });
    return [];
  }
  const markers: UpdateMarker[] = [];
  for (const name of names.sort()) {
    // Ours, from a write that was cut short: the update it was for had not begun.
    if (/^\..*\.tmp$/.test(name)) continue;
    const marker = name.endsWith(SUFFIX) ? await readJson(join(dir, name), UpdateMarker) : null;
    if (marker && name === `${marker.toolId}${SUFFIX}`) markers.push(marker);
    else log.error('a file about a started tool update is broken or not ours and was skipped', { dir, name });
  }
  return markers;
}

/** The update ended, one way or the other. Fine when there is no marker. */
export async function removeUpdateMarker(rt: DataFolder, toolId: string): Promise<void> {
  const path = markerPath(rt, toolId);
  await rm(path, { force: true });
  // Without this a power cut could bring back the marker of an update that was refused.
  await syncDir(dirname(path)).catch(() => undefined);
}
