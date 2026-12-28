// At the start of core: ends the tool updates that a stopped server left open (update-marker.ts). One that was
// saved only loses its marker. Any other runs once more, without a person, because one asked for exactly that
// package; if it fails again, the tool is paused with a sentence that says what to do.
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { ZtrError, type ActionCtx, type Principal } from '@ztr/sdk';
import { schema, withWorkspace, type Tx } from '@ztr/db';
import { redact } from '../credentials/redact.js';
import { emitEvent } from '../registry/events.js';
import { dropReplaced, packageOf, removeToolFiles, restoreReplaced, toolDir, type ToolRuntime } from './install.js';
import { InstallSettings, UPDATE_STOPPED, installsElsewhere, lockTool, upgradeTool } from './lifecycle.js';
import { pauseInstall, prepareTool, type LoaderDeps } from './loader.js';
import { compareVersions } from './registry-index.js';
import { openUpdateMarkers, removeUpdateMarker, type UpdateMarker } from './update-marker.js';

const ACTOR = 'system:module-update';
/** For each thing a repeat waits for: the list, the package, loading the code, one statement of the database. */
const STEP_MS = 15_000;
/** How long the start waits for all of them. Docker calls core unhealthy after about 90 s. */
const WAIT_MS = 45_000;

type InstallRow = typeof schema.toolInstall.$inferSelect;

const say = (toolId: string, what: string, err?: unknown): void =>
  console.error(`[tools] ${toolId}: ${what}${err === undefined ? '' : `: ${String(redact((err as Error)?.message ?? 'unknown error')).replace(/\s+/g, ' ')}`}`);

/**
 * Call it after `loadInstalledTools`, where the worker runs. It never throws. When it takes longer than `waitMs`
 * it goes on beside the running core: each repeat holds the lock of its tool, as an update by a person does.
 */
export async function finishStoppedUpdates(deps: LoaderDeps, limits: { stepMs?: number; waitMs?: number } = {}): Promise<void> {
  const markers = await openUpdateMarkers(deps.modules);
  const all = (async () => {
    await dropOldNotes(deps.modules, markers);
    for (const m of markers) {
      await finish(deps, m, limits.stepMs ?? STEP_MS).catch((err: unknown) => say(m.toolId, `the stopped update to ${m.to} is looked at again at the next start`, err));
    }
  })().catch((err: unknown) => console.error(`[tools] stopped updates: ${String(redact((err as Error)?.message ?? 'unknown error'))}`));
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), limits.waitMs ?? WAIT_MS)));
  if ((await Promise.race([all, late])) === 'late') console.error('[tools] finishing stopped updates takes long; core starts meanwhile');
  clearTimeout(timer);
}

async function finish(deps: LoaderDeps, m: UpdateMarker, stepMs: number): Promise<void> {
  const rt = deps.modules;
  const later = { commit: [] as (() => unknown)[], rollback: [] as (() => unknown)[] };
  const runAll = async (fns: (() => unknown)[]) => {
    for (const fn of fns) await Promise.resolve().then(fn).catch((err: unknown) => say(m.toolId, 'a step after the update failed', err));
  };
  let whole = false;
  try {
    const repeated = await withWorkspace(deps.db, m.workspaceId, async (tx) => {
      const row = await lockedInstall(tx, m, stepMs);
      // Another process of core ended it meanwhile.
      if (!(await stillOpen(rt, m))) return false;
      if (!row || isPast(row, m)) {
        await tidyFolders(rt, m, row);
        await removeUpdateMarker(rt, m.toolId);
        return false;
      }
      if (await wasRepeated(rt, m)) throw new Error('core ended during the repeat as well');
      await noteRepeat(rt, m);
      // What the update compares the new files with has to be the old ones again.
      await restoreReplaced(rt, m.toolId, m.to, m.checksum);
      say(m.toolId, `the update to ${m.to} stopped halfway and runs once more`);
      await upgradeTool(
        updateCtx(deps, tx, m.workspaceId),
        { ...rt, fetch: { ...rt.fetch, timeoutMs: Math.min(rt.fetch?.timeoutMs ?? stepMs, stepMs) } },
        { id: m.toolId, version: m.to },
        { prepare: (id, version) => within(stepMs, prepareTool(deps, id, version)) },
        {
          checksum: m.checksum,
          stepMs,
          ends: { afterCommit: (fn) => void later.commit.push(fn), afterRollback: (fn) => void later.rollback.push(fn) },
        },
      );
      whole = true;
      return true;
    });
    if (repeated) {
      await runAll(later.commit);
      await dropReplaced(rt, m.toolId, m.to);
    }
  } catch (err) {
    // The connection can go during the commit: only the row knows whether it was saved.
    const saved = whole && (await withWorkspace(deps.db, m.workspaceId, async (tx) => isSaved(await lockedInstall(tx, m, stepMs), m)));
    await runAll(saved ? later.commit : later.rollback);
    if (!saved) {
      say(m.toolId, `the stopped update to ${m.to} could not be finished`, err);
      await pauseStopped(deps, m, stepMs);
    }
  }
  await rm(notePath(rt, m.toolId), { force: true });
}

/** The install under the lock of its tool, with a limit on every statement that follows. */
async function lockedInstall(tx: Tx, m: UpdateMarker, stepMs: number): Promise<InstallRow | undefined> {
  await tx.execute(sql`select set_config('statement_timeout', ${String(stepMs)}, true)`);
  await lockTool(tx, m.toolId);
  const t = schema.toolInstall;
  const [row] = await tx.select().from(t).where(and(eq(t.toolId, m.toolId), eq(t.workspaceId, m.workspaceId))).limit(1);
  return row;
}

const isSaved = (row: InstallRow | undefined, m: UpdateMarker): boolean => row?.version === m.to && row.checksum === m.checksum;
/** Nothing is left to do: this update, or a later one, is saved. */
const isPast = (row: InstallRow, m: UpdateMarker): boolean => isSaved(row, m) || compareVersions(row.version, m.to) > 0;

async function stillOpen(rt: ToolRuntime, m: UpdateMarker): Promise<boolean> {
  return (await openUpdateMarkers(rt)).some((x) => x.toolId === m.toolId && x.workspaceId === m.workspaceId && x.to === m.to && x.checksum === m.checksum);
}

/** What a reinstall moved aside goes when its files are saved, and back in its place when that was cut off. */
async function tidyFolders(rt: ToolRuntime, m: UpdateMarker, row: InstallRow | undefined): Promise<void> {
  if (!row && (await installsElsewhere(rt, m.workspaceId, m.toolId)) !== 0) await restoreReplaced(rt, m.toolId, m.to, m.checksum);
  else if (row) await restoreReplaced(rt, m.toolId, m.to, null);
  await dropReplaced(rt, m.toolId, m.to);
}

/** The repeat failed: the files are as before the update, and the tool waits for a person. */
async function pauseStopped(deps: LoaderDeps, m: UpdateMarker, stepMs: number): Promise<void> {
  const rt = deps.modules;
  await withWorkspace(deps.db, m.workspaceId, async (tx) => {
    const row = await lockedInstall(tx, m, stepMs);
    if (!row || isPast(row, m)) return;
    const putBack = await restoreReplaced(rt, m.toolId, m.to, m.checksum);
    const unused = row.version !== m.to && (await installsElsewhere(rt, m.workspaceId, m.toolId, m.to)) === 0;
    if (!putBack && unused && (await packageOf(toolDir(rt, m.toolId, m.to))) === m.checksum) await removeToolFiles(rt, m.toolId, m.to);
    // A tool made for an older core stays known as one: a check that passes must not turn it on.
    await pauseInstall(deps, tx, m.workspaceId, m.toolId, UPDATE_STOPPED, InstallSettings.parse(row.settings ?? {}).incompatible);
  });
  await removeUpdateMarker(rt, m.toolId);
}

/** `p`, or an error after `ms`: loading code cannot be stopped, only no longer waited for. */
async function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(() => no(new ZtrError('unavailable', `the new code did not finish loading within ${ms} ms`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

// A repeat that takes the whole process down would do so at every start: a note beside the tools says it was tried.
const NOTE = '.tool-update-repeated-';
const notePath = (rt: ToolRuntime, toolId: string): string => join(resolve(rt.env.ZTR_DATA_DIR), `${NOTE}${toolId}`);
const noteText = (m: UpdateMarker): string => `${m.workspaceId} ${m.to} ${m.checksum}\n`;

const noteRepeat = (rt: ToolRuntime, m: UpdateMarker): Promise<void> => writeFile(notePath(rt, m.toolId), noteText(m));

async function wasRepeated(rt: ToolRuntime, m: UpdateMarker): Promise<boolean> {
  return (await readFile(notePath(rt, m.toolId), 'utf8').catch(() => '')) === noteText(m);
}

/** A note outlives its marker only when core stopped between removing the two. */
async function dropOldNotes(rt: ToolRuntime, open: UpdateMarker[]): Promise<void> {
  const dir = resolve(rt.env.ZTR_DATA_DIR);
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (name.startsWith(NOTE) && !open.some((m) => name === `${NOTE}${m.toolId}`)) await rm(join(dir, name), { force: true });
  }
}

/** What an update needs of an action's context: it saves tool rows and says so. */
function updateCtx(deps: LoaderDeps, tx: Tx, workspaceId: string): ActionCtx {
  const principal: Principal = { kind: 'system', id: ACTOR, workspaceId, role: null, permissions: new Set(), operator: false, via: 'job' };
  const refuse = async (): Promise<never> => {
    throw new ZtrError('unavailable', 'not available while a stopped update is finished');
  };
  return {
    principal,
    workspaceId,
    tx,
    now: () => deps.clock?.now() ?? new Date(),
    emit: (type, payload) => emitEvent(tx, workspaceId, { type, actor: ACTOR, payload }),
    enqueue: refuse,
    run: refuse,
    secrets: { get: refuse },
    capability: refuse,
  };
}
