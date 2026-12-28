// The check for a new release and for a newer list of modules: once soon after start and once a day, at a
// minute this installation picked at random, so that not every installation asks at the same time.
import { randomInt } from 'node:crypto';
import { join } from 'node:path';
import type { PgBoss } from 'pg-boss';
import { z } from 'zod';
import { QUEUES } from '../jobs/queues.js';
import { lastLook, listRuntimeFromEnv, refreshLiveList, type ListRuntime } from '../tools/live-list.js';
import { readJson, writeJson } from './files.js';
import { checkForRelease, lastCheck } from './releases.js';
import { updateRuntimeFromEnv, type UpdateRuntime } from './runtime.js';
import { dailyCheckOn } from './status.js';

const DAY_MINUTES = 24 * 60;
/** A core that restarts often does not ask each time. */
const RECENT_MS = 60 * 60_000;

const Schedule = z.object({ minute: z.number().int().min(0).max(DAY_MINUTES - 1) });

/** The minute of the day (UTC), picked once and kept. */
export async function minuteOfDay(rt: UpdateRuntime): Promise<number> {
  const path = join(rt.dataDir, 'schedule.json');
  const kept = await readJson(path, Schedule);
  if (kept) return kept.minute;
  const minute = randomInt(DAY_MINUTES);
  await writeJson(path, { minute }, { makeDir: true }).catch(() => undefined);
  return minute;
}

/** One check of both by itself, unless the owner switched it off. */
export async function dailyCheck(rt: UpdateRuntime, now: Date, modules: ListRuntime = listRuntimeFromEnv()): Promise<void> {
  if (await dailyCheckOn(rt)) await Promise.all([checkForRelease(rt, now), refreshLiveList(modules, now)]);
}

/** The check after a start: each of the two unless it ran a short while ago. */
async function firstCheck(rt: UpdateRuntime, now: Date, modules: ListRuntime): Promise<void> {
  if (!(await dailyCheckOn(rt))) return;
  const recent = (at: string | null | undefined): boolean => at != null && now.getTime() - Date.parse(at) < RECENT_MS;
  // Without an account there is never a release check, and the list has its own time: neither hides the other.
  const [release, list] = await Promise.all([lastCheck(rt), lastLook(modules)]);
  await Promise.all([recent(release?.checkedAt) ? undefined : checkForRelease(rt, now), recent(list) ? undefined : refreshLiveList(modules, now)]);
}

export interface UpdateCheckDeps {
  boss: PgBoss;
  clock?: { now(): Date };
  updates?: () => UpdateRuntime;
  /** Where the lists of modules are; default from the environment. */
  modules?: ListRuntime;
  /** How long after start the first check waits; default one to five minutes. */
  firstCheckMs?: number;
}

export async function registerUpdateCheck(deps: UpdateCheckDeps): Promise<() => Promise<void>> {
  const runtime = deps.updates ?? updateRuntimeFromEnv;
  const modules = () => deps.modules ?? listRuntimeFromEnv();
  const now = () => deps.clock?.now() ?? new Date();
  await deps.boss.work(QUEUES.updateCheck, async () => dailyCheck(runtime(), now(), modules()));
  const minute = await minuteOfDay(runtime());
  await deps.boss.schedule(QUEUES.updateCheck, `${minute % 60} ${Math.floor(minute / 60)} * * *`);

  const first = setTimeout(() => {
    void (async () => firstCheck(runtime(), now(), modules()))().catch(() => undefined);
  }, deps.firstCheckMs ?? randomInt(60_000, 300_000));
  first.unref();

  return async () => {
    clearTimeout(first);
    await deps.boss.offWork(QUEUES.updateCheck);
  };
}
