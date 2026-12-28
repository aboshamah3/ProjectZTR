// Tool background jobs: the runner for the `jobs` a tool's entry exports next to its
// `ToolDef` (`{ [queue]: { queue, everyMinutes?, singleton, handler(ctx, payload) } }`).
// The manifest has no jobs field; the loaded entry is the declaration.
//
// - Queues: each job queue must be named `<toolId>.<name>` (a tool can never work a core
//   queue or another tool's). The runner creates it; a `singleton` job's queue uses pg-boss's
//   `exclusive` policy with the workspace as singleton key, so at most one job per workspace is
//   queued or running at a time (the lease).
// - Schedule: `toolBackground` runs every minute (system queue) and sends each job whose
//   `everyMinutes` divides the current epoch minute to every workspace where the tool is
//   `active`. Jobs the tool enqueues itself (`ctx.enqueue`) run on the same workers.
// - Run: one job runs as the tool's system principal (`toolCtx`), in a workspace transaction
//   that commits when the handler returns. `ctx.transaction(fn)` (see `JobCtx`) runs `fn` in its
//   own committed transaction, so a long job (sync pages) keeps its progress when it fails later.
//   A tool that is not active in the workspace is skipped. A failing handler fails the job
//   (pg-boss retries it); its error is logged by message only.
import { eq, sql } from 'drizzle-orm';
import type { PgBoss } from 'pg-boss';
import { ZtrError, type ActionCtx, type ActionRegistry } from '@ztr/sdk';
import { schema, withWorkspace, type Db } from '@ztr/db';
import { redact } from '../credentials/redact.js';
import type { ExecuteDeps } from '../registry/execute.js';
import { assertWorkspacePayload } from '../jobs/boss.js';
import { newJobScope, readJobGrant } from '../registry/job-allowlist.js';
import { QUEUES } from '../jobs/queues.js';
import type { ToolRuntime } from './install.js';
import { loadedTools, toolCtx, type LoaderDeps } from './loader.js';
import { budgetForRun } from '../runs/authority.js';

/** One background job of a tool, as the runner reads it from the tool's entry. */
export interface ToolBackgroundJob {
  toolId: string;
  queue: string;
  /** Run every N minutes per workspace (absent: only when enqueued). */
  everyMinutes?: number;
  /** At most one job per workspace queued or running at a time. */
  singleton: boolean;
  /** Only stops, removes or pauses upstream: also runs while the tool is paused. */
  restrictOnly?: boolean;
  handler(ctx: ActionCtx, payload: unknown): Promise<unknown>;
}

/** The context a job handler gets: an `ActionCtx` plus independently committed transactions. */
export interface JobCtx extends ActionCtx {
  transaction<T>(fn: (ctx: ActionCtx) => Promise<T>): Promise<T>;
  /**
   * Runs `fn` for one started run of this tool, in its own committed transaction. Provider
   * calls inside spend from the run's authority (`runs/authority.ts` `budgetForRun`): what its start
   * confirmed, shared with manual refreshes and retries of the same run. A run without authority makes
   * no priced call (`budget_exceeded`, reason `exec_budget`); neither does a job outside `withRun`.
   */
  withRun<T>(runId: string, fn: (ctx: ActionCtx) => Promise<T>): Promise<T>;
}

const QUEUE_NAME = /^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9_-]*)+$/;
const CORE_QUEUES: ReadonlySet<string> = new Set(Object.values(QUEUES));

/** The valid jobs of a tool entry's `jobs` export; throws `invalid_input` on a malformed one. */
export function toolJobsOf(toolId: string, def: unknown): ToolBackgroundJob[] {
  const raw = (def as { jobs?: unknown } | null)?.jobs;
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'object') throw new ZtrError('invalid_input', `tool ${toolId}: jobs must be an object`);
  const out: ToolBackgroundJob[] = [];
  for (const [key, j] of Object.entries(raw as Record<string, unknown>)) {
    const job = j as Partial<ToolBackgroundJob> | null;
    const bad = (why: string) => new ZtrError('invalid_input', `tool ${toolId}: job "${key}" ${why}`);
    if (!job || typeof job !== 'object') throw bad('must be an object');
    if (job.queue !== key) throw bad('must name its own key as queue');
    if (!QUEUE_NAME.test(key) || !key.startsWith(`${toolId}.`) || CORE_QUEUES.has(key)) throw bad(`queue must be named "${toolId}.<name>"`);
    if (typeof job.handler !== 'function') throw bad('has no handler');
    if (typeof job.singleton !== 'boolean') throw bad('must say whether it is a singleton');
    if (job.everyMinutes !== undefined && (!Number.isInteger(job.everyMinutes) || job.everyMinutes < 1 || job.everyMinutes > 24 * 60)) {
      throw bad('everyMinutes must be a whole number of minutes from 1 to 1440');
    }
    out.push({
      toolId,
      queue: key,
      singleton: job.singleton,
      handler: job.handler.bind(job),
      ...(job.everyMinutes !== undefined ? { everyMinutes: job.everyMinutes } : {}),
      ...(job.restrictOnly === true ? { restrictOnly: true } : {}),
    });
  }
  return out;
}

export interface BackgroundDeps {
  boss: PgBoss;
  /** ztr_app database; every job runs through `withWorkspace`. */
  db: Db;
  registry: ActionRegistry;
  modules: ToolRuntime;
  exec?: ExecuteDeps;
  clock?: { now(): Date };
  /** The jobs of the loaded tools (default: every installed tool loaded into `registry`). */
  jobs?: () => ToolBackgroundJob[];
  /** Worker polling interval (tests). */
  pollingIntervalSeconds?: number;
}

function loaderDeps(deps: BackgroundDeps): LoaderDeps {
  return {
    db: deps.db,
    registry: deps.registry,
    modules: deps.modules,
    ...(deps.exec ? { exec: deps.exec } : {}),
    ...(deps.clock ? { clock: deps.clock } : {}),
  };
}

function loadedJobs(deps: BackgroundDeps): ToolBackgroundJob[] {
  if (deps.jobs) return deps.jobs();
  const out: ToolBackgroundJob[] = [];
  for (const m of loadedTools(deps.registry)) {
    if (!m.installed) continue;
    try {
      out.push(...toolJobsOf(m.id, m.def));
    } catch (err) {
      console.error(`[tool-background] ${String(redact((err as Error).message))}`);
    }
  }
  return out;
}

async function installState(db: Db, workspaceId: string, toolId: string): Promise<string | null> {
  const t = schema.toolInstall;
  const [row] = await withWorkspace(db, workspaceId, (tx) => tx.select({ state: t.state }).from(t).where(eq(t.toolId, toolId)).limit(1));
  return row?.state ?? null;
}

const JOB_IDLE_LIMIT = '15min';

/**
 * Runs one job for one workspace as the tool's system principal; false when the tool is not
 * active there. A `restrictOnly` job (a removal or pause upstream) also runs while it is paused.
 */
export async function runToolBackgroundJob(deps: BackgroundDeps, job: ToolBackgroundJob, payload: unknown): Promise<boolean> {
  assertWorkspacePayload(payload, job.queue);
  const workspaceId = payload.workspaceId;
  const state = await installState(deps.db, workspaceId, job.toolId);
  if (state !== 'active' && !(state === 'paused' && job.restrictOnly === true)) return false;
  const ld = loaderDeps(deps);
  // A job a person's action started under `TOOL_JOB_GRANTS` runs with that run's grant.
  const grant = readJobGrant(job.toolId, job.queue, payload);
  const o = grant ? { job: newJobScope(job.toolId, grant) } : {};
  // Outside `withRun` (and without the enrichment grant) a job makes no priced call.
  const plain = grant ? o : { requireBudget: true };
  await withWorkspace(deps.db, workspaceId, async (tx) => {
    // This transaction waits while the job works in the others (`transaction`, `withRun`), for longer than the
    // pool's idle limit when a provider is slow: Postgres would close it and a job that did its work would fail
    // and run again. pg-boss gives a job 15 minutes, so that is the limit here.
    await tx.execute(sql`select set_config('idle_in_transaction_session_timeout', ${JOB_IDLE_LIMIT}, true)`);
    const ctx: JobCtx = {
      ...toolCtx(ld, job.toolId, tx, workspaceId, plain),
      transaction: (fn) => withWorkspace(deps.db, workspaceId, (itx) => fn(toolCtx(ld, job.toolId, itx, workspaceId, plain))),
      withRun: async (runId, fn) => {
        if (typeof runId !== 'string' || runId === '') throw new ZtrError('invalid_input', 'withRun needs a run id');
        const runBudget = await budgetForRun(deps.db, workspaceId, job.toolId, runId);
        return withWorkspace(deps.db, workspaceId, (itx) =>
          fn(toolCtx(ld, job.toolId, itx, workspaceId, { ...o, requireBudget: true, ...(runBudget ? { runBudget } : {}) })),
        );
      },
    };
    await job.handler(ctx, payload);
  });
  return true;
}

const POLICY = (job: ToolBackgroundJob) => (job.singleton ? 'exclusive' : 'standard');

/** The epoch minute of `now`, for `everyMinutes` slots. */
const epochMinute = (now: Date) => Math.floor(now.getTime() / 60_000);

/**
 * One schedule tick: makes sure every loaded job has its queue and worker, then sends each due
 * job to every workspace where its tool is active. Returns the number of jobs sent.
 */
export async function tickToolBackground(
  deps: BackgroundDeps,
  state: { working: Set<string> },
  now: Date = deps.clock?.now() ?? new Date(),
): Promise<number> {
  const jobs = loadedJobs(deps);
  for (const job of jobs) await ensureJobWorker(deps, state, job);
  const due = jobs.filter((j) => j.everyMinutes !== undefined && epochMinute(now) % j.everyMinutes === 0);
  if (due.length === 0) return 0;
  const workspaces = await deps.db.select({ id: schema.organization.id }).from(schema.organization);
  let sent = 0;
  for (const { id: workspaceId } of workspaces) {
    const t = schema.toolInstall;
    const active = new Set(
      (await withWorkspace(deps.db, workspaceId, (tx) => tx.select({ toolId: t.toolId }).from(t).where(eq(t.state, 'active')))).map(
        (r) => r.toolId,
      ),
    );
    for (const job of due) {
      if (!active.has(job.toolId)) continue;
      // Exclusive queues drop the send while this workspace's job is queued or running; other
      // queues get one job per slot.
      const id = await deps.boss.send(job.queue, { workspaceId }, {
        singletonKey: workspaceId,
        ...(job.singleton ? {} : { singletonSeconds: job.everyMinutes! * 60 }),
      });
      if (id) sent++;
    }
  }
  return sent;
}

async function ensureJobWorker(deps: BackgroundDeps, state: { working: Set<string> }, job: ToolBackgroundJob): Promise<void> {
  if (state.working.has(job.queue)) return;
  if (!(await deps.boss.getQueue(job.queue))) await deps.boss.createQueue(job.queue, { policy: POLICY(job) });
  await deps.boss.work(
    job.queue,
    { batchSize: 1, ...(deps.pollingIntervalSeconds !== undefined ? { pollingIntervalSeconds: deps.pollingIntervalSeconds } : {}) },
    async (batch) => {
      for (const j of batch) {
        // The job object of the currently loaded version (an upgrade replaces the handler).
        const current = loadedJobs(deps).find((x) => x.queue === job.queue) ?? job;
        try {
          await runToolBackgroundJob(deps, current, j.data);
        } catch (err) {
          console.error(`[tool-background] ${job.queue}: ${String(redact((err as Error).message ?? 'failed'))}`);
          throw err;
        }
      }
    },
  );
  state.working.add(job.queue);
}

/** Registers the `toolBackground` schedule (every minute) and the loaded jobs' workers. Returns a stop function. */
export async function registerToolBackground(deps: BackgroundDeps): Promise<() => Promise<void>> {
  const state = { working: new Set<string>() };
  // Workers for the tools loaded at start (jobs they enqueue run before the first tick).
  for (const job of loadedJobs(deps)) await ensureJobWorker(deps, state, job);
  await deps.boss.work(QUEUES.toolBackground, { batchSize: 1 }, async () => {
    await tickToolBackground(deps, state);
  });
  await deps.boss.schedule(QUEUES.toolBackground, '* * * * *');
  return async () => {
    await deps.boss.offWork(QUEUES.toolBackground);
    for (const q of state.working) await deps.boss.offWork(q);
  };
}
