// Tool code is loaded with `import()`, and Node cannot unload a module: after an upgrade the old
// version's code stays in the heap beside the new one until the process ends. A few upgrades are
// fine; a bulk upgrade (`ztr tools upgrade --all` after a release) adds one bundle per tool and
// used to end in "JavaScript heap out of memory" in the middle of one.
//
// The guard turns that crash into a clean restart at a safe moment: after a tool's code changed
// and the action has answered, core shuts down the normal way (the same path as SIGTERM) and its
// supervisor starts it again with only the current versions loaded. That is a few seconds without
// the API instead of a crash in mid-upgrade. It happens when both are true:
// - the heap is past RECYCLE_AT of its limit even after a garbage collection (V8 lets garbage pile
//   up while there is room, so a full heap says little by itself);
// - code of a replaced or removed version is in it. Installing many modules fills the heap too, but
//   a restart would load the same ones again and free nothing.
// It only happens where a supervisor restarts the process (`ZTR_SELF_RESTART=1`, set by the compose
// file); elsewhere it logs what to do and leaves the process alone.
import { getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

/** Share of the V8 heap limit past which core restarts itself after a tool's code changed. */
export const RECYCLE_AT = 0.7;
/** Time for the action's transaction to commit and its answer to go out before the shutdown starts. */
export const RECYCLE_DELAY_MS = 3000;

export interface HeapReading {
  usedBytes: number;
  limitBytes: number;
}

const readHeap = (): HeapReading => {
  const h = getHeapStatistics();
  return { usedBytes: h.used_heap_size, limitBytes: h.heap_size_limit };
};

/** A full garbage collection. Node offers none to call unless V8 is told to hand it out. */
export function collectGarbage(): void {
  setFlagsFromString('--expose-gc');
  (runInNewContext('gc') as () => void)();
}

let recycler: (() => void) | undefined;
let scheduled = false;
/** Code of a replaced or removed version is still in the heap: only then does a restart free anything. */
let leftBehind = false;

/** Set by the server at startup: how this process shuts down cleanly. Pass nothing to clear it (tests). */
export function setRecycler(fn?: () => void): void {
  recycler = fn;
  scheduled = false;
  leftBehind = false;
}

/** Call when a version was replaced or removed. */
export function codeLeftBehind(): void {
  leftBehind = true;
}

/** True once a restart is on its way (new upgrades should wait for the fresh process). */
export function recycleScheduled(): boolean {
  return scheduled;
}

/**
 * Call after an action loaded new tool code (install, upgrade). Returns what it did:
 * `ok` (enough room), `scheduled` (a clean restart follows in RECYCLE_DELAY_MS) or `warned`
 * (tight, but nothing restarts this process, or a restart would free nothing: a log line says what to do).
 */
export function afterToolCodeLoaded(
  opts: { heap?: () => HeapReading; collect?: () => void; selfRestart?: boolean; delayMs?: number; log?: (line: string) => void } = {},
): 'ok' | 'scheduled' | 'warned' {
  const read = opts.heap ?? readHeap;
  const hasRoom = ({ usedBytes, limitBytes }: HeapReading): boolean => limitBytes <= 0 || usedBytes / limitBytes < RECYCLE_AT;
  if (hasRoom(read())) return 'ok';
  (opts.collect ?? collectGarbage)();
  const left = read();
  if (hasRoom(left)) return 'ok';
  const { usedBytes, limitBytes } = left;
  const log = opts.log ?? ((line: string) => console.warn(line));
  const mb = (n: number) => Math.round(n / 1_048_576);
  if (!leftBehind) {
    log(`[core] heap at ${mb(usedBytes)} of ${mb(limitBytes)} MB with the installed modules: give core more memory (ZTR_CORE_MEMORY_MB in deploy/.env)`);
    return 'warned';
  }
  const selfRestart = opts.selfRestart ?? process.env.ZTR_SELF_RESTART === '1';
  if (!selfRestart || !recycler) {
    log(`[core] heap at ${mb(usedBytes)} of ${mb(limitBytes)} MB after loading tool code: restart core to free the replaced versions`);
    return 'warned';
  }
  if (scheduled) return 'scheduled';
  scheduled = true;
  log(`[core] heap at ${mb(usedBytes)} of ${mb(limitBytes)} MB after loading tool code: restarting cleanly to free the replaced versions`);
  const run = recycler;
  setTimeout(run, opts.delayMs ?? RECYCLE_DELAY_MS).unref();
  return 'scheduled';
}
