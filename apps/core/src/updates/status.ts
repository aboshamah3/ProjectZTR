// What Settings shows about updates of ZTR, and the one thing core can do about them: leave a request
// for the updater on the host. The host decides whether it accepts it and does the work.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { ZtrError } from '@ztr/sdk';
import { compareVersions } from '../tools/registry-index.js';
import { readJson, writeJson } from './files.js';
import { Version, lastCheck } from './releases.js';
import type { UpdateRuntime } from './runtime.js';

/** The host ignores a request older than this, so after it a request nobody took is over. */
export const REQUEST_TTL_MS = 15 * 60_000;

export const UPDATE_STEPS = ['backup', 'download', 'migrate', 'start', 'check'] as const;

/** `request.json`, for the host. Exactly these three fields. */
const Request = z.object({ id: z.uuid(), version: Version, requestedAt: z.iso.datetime() }).strict();
type Request = z.infer<typeof Request>;

/** `status.json`, from the host (deploy/updater.sh lists the reasons). One field that is not as agreed is read as "unknown", not as a broken file. */
const HostStatus = z.object({
  updater: z.literal(1),
  id: z.uuid().nullish().catch(null),
  state: z.enum(['idle', 'running', 'done', 'went_back', 'failed']),
  step: z.enum(UPDATE_STEPS).nullish().catch(null),
  from: Version.nullish().catch(null),
  to: Version.nullish().catch(null),
  reason: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/).nullish().catch(null),
  finishedAt: z.iso.datetime({ offset: true }).nullish().catch(null),
});

const Settings = z.object({ dailyCheck: z.boolean() });

const settingsPath = (rt: UpdateRuntime): string => join(rt.dataDir, 'settings.json');
/** Core's own copy of the last request: the host removes `request.json` when it takes it. */
const askedPath = (rt: UpdateRuntime): string => join(rt.dataDir, 'request.json');

/** The daily check is on until the owner switches it off. */
export async function dailyCheckOn(rt: UpdateRuntime): Promise<boolean> {
  return (await readJson(settingsPath(rt), Settings))?.dailyCheck ?? true;
}

export async function setDailyCheck(rt: UpdateRuntime, dailyCheck: boolean): Promise<void> {
  await writeJson(settingsPath(rt), { dailyCheck } satisfies z.infer<typeof Settings>, { makeDir: true });
}

export const UpdateView = z.object({
  /** The version that runs. */
  version: z.string(),
  /** What the last check found, in one word. `available` stays when a later check fails. */
  state: z.enum(['not_set_up', 'not_checked', 'check_failed', 'up_to_date', 'available']),
  dailyCheck: z.boolean(),
  lastCheckedAt: z.string().nullable(),
  /** The last check got no usable answer. */
  lastCheckFailed: z.boolean(),
  /** The newest release, only while it is newer than `version`. */
  latest: z.object({ version: z.string(), notes: z.string(), publishedAt: z.string().nullable() }).nullable(),
  /** The updater on the host: without it an update needs the command on the server. */
  updaterInstalled: z.boolean(),
  /** The update that waits, runs or ran last. `reason` is a code; `not_picked_up` is core's own. */
  update: z
    .object({
      state: z.enum(['requested', 'running', 'done', 'went_back', 'failed']),
      step: z.enum(UPDATE_STEPS).nullable(),
      from: z.string().nullable(),
      to: z.string().nullable(),
      reason: z.string().nullable(),
      finishedAt: z.string().nullable(),
    })
    .nullable(),
});
export type UpdateView = z.infer<typeof UpdateView>;

type Shown = NonNullable<UpdateView['update']>;

const seconds = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

/** The host's last word and core's last request, put together. */
function updateOf(host: z.infer<typeof HostStatus> | null, asked: Request | null, version: string, now: Date): Shown | null {
  if (!host) return null;
  if (host.state !== 'running' && asked && compareVersions(asked.version, version) > 0) {
    // By its id, or it ended after the request: a request the host could not read has no id there.
    const answered = host.id === asked.id || (host.finishedAt != null && seconds(host.finishedAt) >= seconds(asked.requestedAt));
    if (!answered) {
      const waits = now.getTime() - Date.parse(asked.requestedAt) < REQUEST_TTL_MS;
      return { state: waits ? 'requested' : 'failed', step: null, from: version, to: asked.version, reason: waits ? null : 'not_picked_up', finishedAt: null };
    }
  }
  if (host.state === 'idle') return null;
  const { state, step, from, to, reason, finishedAt } = host;
  return { state, step: step ?? null, from: from ?? null, to: to ?? null, reason: reason ?? null, finishedAt: finishedAt ?? null };
}

export async function updateView(rt: UpdateRuntime, now: Date): Promise<UpdateView> {
  const [version, checked, dailyCheck, host, asked] = await Promise.all([
    rt.version(),
    lastCheck(rt),
    dailyCheckOn(rt),
    readJson(join(rt.dirs.status, 'status.json'), HostStatus),
    readJson(askedPath(rt), Request),
  ]);
  const newest = rt.account === null ? null : (checked?.newest ?? null);
  const latest = newest && compareVersions(newest.version, version) > 0 ? newest : null;
  let state: UpdateView['state'];
  if (rt.account === null) state = 'not_set_up';
  else if (latest) state = 'available';
  else if (!checked) state = 'not_checked';
  else state = checked.failed ? 'check_failed' : 'up_to_date';
  return {
    version,
    state,
    dailyCheck,
    lastCheckedAt: checked?.checkedAt ?? null,
    lastCheckFailed: checked?.failed ?? false,
    latest,
    updaterInstalled: host !== null,
    update: updateOf(host, asked, version, now),
  };
}

/**
 * Leaves the request for `version` on the host, after `log` wrote it down. The caller holds a lock, so two
 * clicks come one after the other; the second finds the first and changes nothing (false).
 */
export async function requestUpdate(rt: UpdateRuntime, version: string, now: Date, log: (from: string) => Promise<void>): Promise<boolean> {
  const view = await updateView(rt, now);
  const busy = view.update && (view.update.state === 'requested' || view.update.state === 'running') ? view.update : null;
  if (busy?.to === version) return false;
  if (busy) throw new ZtrError('conflict', 'an update of ZTR is already running; wait until it is finished');
  if (view.latest?.version !== version) {
    throw new ZtrError('conflict', 'this is not the newest version ZTR has found; look for new versions again', { latest: view.latest?.version ?? null });
  }
  if (!view.updaterInstalled) {
    throw new ZtrError('unavailable', 'the updater is not installed on this server; run ./ztr upgrade there instead');
  }
  await log(view.version);
  const request: Request = { id: randomUUID(), version, requestedAt: now.toISOString() };
  await writeJson(askedPath(rt), request, { makeDir: true });
  try {
    await writeJson(join(rt.dirs.request, 'request.json'), request, { makeDir: false });
  } catch {
    // Nothing was asked for, so nothing may show as waiting.
    await rm(askedPath(rt), { force: true });
    throw new ZtrError('unavailable', 'ZTR could not leave the request for the updater; run ./ztr upgrade on the server instead');
  }
  return true;
}
