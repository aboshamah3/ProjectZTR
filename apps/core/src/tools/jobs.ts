// Durable tool jobs for async capabilities (`AsyncCapability`).
// Providers such as Apify have no idempotency option on `start`, so the `tool_job` row (unique on
// workspace + tool + idempotency key) is the idempotency record: it is inserted and COMMITTED in
// state `queued` before `start` is called, and `external_id` is stored afterwards. A `queued` row
// without `external_id` older than two minutes means the process died (or got no answer) between
// the two: it becomes `failed` with `outcome_unknown` and is never started again. `toolJobPoll`
// (every 30 s) pages running jobs' items into the owning tool's `onJobItems`, tracks
// `cost_micros`, and cancels a job whose cost passes `limits.maxCostUsdPerRun`.
// A job stays on the provider that started it: `external_id` (and `provider_id`) carry
// `<toolId>/<providerId>`, and the router sends `status`/`cancel` to that connection while it is
// active, even after the tool's default provider changed.
import { and, asc, eq, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import type { PgBoss } from 'pg-boss';
import {
  ActionRegistry,
  ZtrError,
  HTTP_STATUS,
  type AsyncCapability,
  type Capabilities,
  type ErrorCode,
  type JobState,
  type ProviderCtx,
} from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { redact } from '../credentials/redact.js';
import type { ExecuteDeps } from '../registry/execute.js';
import { assertWorkspacePayload } from '../jobs/boss.js';
import { QUEUES } from '../jobs/queues.js';
import { importToolEntry, toolDir, readInstalledManifest, type ToolRuntime } from './install.js';
import { toolCtx } from './loader.js';
import { resolveCapability } from './router.js';

export type ToolJobRow = typeof schema.toolJob.$inferSelect;

/** Persists one page of a job's items (the owning tool's `onJobItems`). */
export type JobItemsHandler = (tx: Tx, job: { id: string; capability: string; offset: number }, items: unknown[]) => Promise<void>;

export interface ToolJobDeps {
  /** ztr_app database; every access goes through `withWorkspace`. */
  db: Db;
  modules?: ToolRuntime;
  /** Backs the `ActionCtx` tool `onJobItems` code gets. */
  registry?: ActionRegistry;
  exec?: ExecuteDeps;
  clock?: { now(): Date };
  /** Items fetched per `status` call (default 100). */
  pageSize?: number;
  /** Pages per job per poll (default 50); the rest waits for the next poll. */
  maxPagesPerPoll?: number;
  /** The async capability for `name` (default: the capability router). */
  capability?: (tx: Tx, workspaceId: string, name: string) => Promise<AsyncCapability<unknown, unknown>>;
  /** The items handler of the job's tool (default: its entry's `onJobItems`), or null. */
  onItems?: (tx: Tx, job: ToolJobRow) => Promise<JobItemsHandler | null>;
  /** The per-run cost limit in micros (default: `limits.default.maxCostUsdPerRun` of the tool manifests), or null. */
  costLimitMicros?: (tx: Tx, job: ToolJobRow) => Promise<number | null>;
}

export interface StartToolJobInput {
  toolId: string;
  capability: string;
  /** Kept by the caller for `launchToolJob`; not persisted (a job is never restarted). */
  input: unknown;
  idempotencyKey: string;
}

/** Two minutes: a queued row without external id older than this is `outcome_unknown`. */
export const STALE_QUEUED_MS = 2 * 60_000;
const TERMINAL: ReadonlySet<string> = new Set(['succeeded', 'failed', 'timed_out', 'cancelled']);

const nowOf = (deps: { clock?: { now(): Date } }) => deps.clock?.now() ?? new Date();

/** The router builds each provider's context itself; callers' ctx is ignored. */
const IGNORED_CTX = {} as ProviderCtx;

function jobError(code: ErrorCode, message: string): { code: ErrorCode; message: string } {
  return { code, message: String(redact(message)).slice(0, 500) };
}

function toZtrError(err: unknown): ZtrError {
  if (err instanceof ZtrError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(HTTP_STATUS, code)) {
    return new ZtrError(code as ErrorCode, String(redact((err as Error).message ?? code)));
  }
  return new ZtrError('unavailable', 'provider call failed');
}

/**
 * Inserts the `queued` row in `tx` (the caller commits it before calling `start`). The same
 * idempotency key (per workspace and tool) returns the existing job with `deduped: true`.
 */
export async function startToolJob(tx: Tx, i: StartToolJobInput): Promise<{ jobId: string; deduped: boolean }> {
  if (!i.idempotencyKey) throw new ZtrError('invalid_input', 'idempotencyKey is required');
  const t = schema.toolJob;
  const workspaceId = await currentWorkspace(tx);
  const inserted = await tx
    .insert(t)
    .values({ workspaceId, toolId: i.toolId, capability: i.capability, idempotencyKey: i.idempotencyKey, state: 'queued' })
    .onConflictDoNothing({ target: [t.workspaceId, t.toolId, t.idempotencyKey] })
    .returning({ id: t.id });
  if (inserted[0]) return { jobId: inserted[0].id, deduped: false };
  const [existing] = await tx
    .select({ id: t.id, capability: t.capability })
    .from(t)
    .where(and(eq(t.toolId, i.toolId), eq(t.idempotencyKey, i.idempotencyKey)))
    .limit(1);
  if (!existing) throw new ZtrError('conflict', 'tool job exists but is not visible');
  if (existing.capability !== i.capability) {
    throw new ZtrError('conflict', 'idempotency key already used for another capability', { jobId: existing.id });
  }
  return { jobId: existing.id, deduped: true };
}

async function currentWorkspace(tx: Tx): Promise<string> {
  const res = await tx.execute<{ ws: string | null }>(
    // `withWorkspace` sets app.workspace_id for the transaction.
    sql`select nullif(current_setting('app.workspace_id', true), '') as ws`,
  );
  const ws = res.rows[0]?.ws;
  if (!ws) throw new ZtrError('forbidden', 'no workspace in this transaction');
  return ws;
}

async function capabilityFor(deps: ToolJobDeps, tx: Tx, workspaceId: string, name: string): Promise<AsyncCapability<unknown, unknown>> {
  if (deps.capability) return deps.capability(tx, workspaceId, name);
  if (!deps.modules) throw new ZtrError('unavailable', 'tool runtime is not configured');
  // Polls reserve against the day and month caps on the app pool (RLS-scoped
  // sums), like every other provider call, instead of recording usage unreserved.
  const cap = await resolveCapability(
    { modules: deps.modules, clock: deps.clock ?? { now: () => new Date() }, db: deps.db },
    tx,
    workspaceId,
    name as keyof Capabilities,
  );
  const c = cap as unknown as Partial<AsyncCapability<unknown, unknown>>;
  if (typeof c?.start !== 'function' || typeof c.status !== 'function' || typeof c.cancel !== 'function') {
    throw new ZtrError('invalid_input', `capability "${name}" is not asynchronous`);
  }
  return c as AsyncCapability<unknown, unknown>;
}

/** `<toolId>/<providerId>` from a router external id (`<toolId>/<providerId>~<inner>`), else null. */
function providerKey(externalId: string): string | null {
  const i = externalId.indexOf('~');
  return i > 0 ? externalId.slice(0, i) : null;
}

/**
 * Calls `start` for a freshly committed `queued` row and stores `external_id` (state `running`).
 * Only a `queued` row without `external_id` younger than two minutes is started; anything else
 * is returned unchanged. The row stays locked while `start` runs, so a concurrent launch waits
 * and then sees the external id. A failed start marks the row `failed` with the error code.
 */
export async function launchToolJob(deps: ToolJobDeps, workspaceId: string, jobId: string, input: unknown): Promise<ToolJobRow> {
  const t = schema.toolJob;
  return withWorkspace(deps.db, workspaceId, async (tx) => {
    const [row] = await tx.select().from(t).where(eq(t.id, jobId)).for('update');
    if (!row) throw new ZtrError('not_found', `tool job ${jobId} not found`);
    const now = nowOf(deps);
    if (row.state !== 'queued' || row.externalId !== null || now.getTime() - row.createdAt.getTime() > STALE_QUEUED_MS) return row;
    let externalId: string;
    try {
      const cap = await capabilityFor(deps, tx, workspaceId, row.capability);
      ({ externalId } = await cap.start(IGNORED_CTX, input, { idempotencyKey: `${row.toolId}:${row.idempotencyKey}` }));
    } catch (err) {
      const e = toZtrError(err);
      const [failed] = await tx
        .update(t)
        .set({ state: 'failed', error: jobError(e.code, e.message), updatedAt: now })
        .where(eq(t.id, row.id))
        .returning();
      return failed!;
    }
    const [running] = await tx
      .update(t)
      .set({ externalId, providerId: providerKey(externalId), state: 'running', updatedAt: now })
      .where(eq(t.id, row.id))
      .returning();
    return running!;
  });
}

/** Commits the `queued` row, then (unless deduped) starts it. */
export async function runToolJob(
  deps: ToolJobDeps,
  workspaceId: string,
  i: StartToolJobInput,
): Promise<{ jobId: string; deduped: boolean }> {
  const r = await withWorkspace(deps.db, workspaceId, (tx) => startToolJob(tx, i));
  if (!r.deduped) await launchToolJob(deps, workspaceId, r.jobId, i.input);
  return r;
}

/** Marks `queued` rows without `external_id` older than two minutes `failed` / `outcome_unknown`. */
export async function sweepStaleQueued(tx: Tx, now: Date): Promise<number> {
  const t = schema.toolJob;
  const cutoff = new Date(now.getTime() - STALE_QUEUED_MS);
  const rows = await tx
    .update(t)
    .set({
      state: 'failed',
      error: jobError('outcome_unknown', 'the job was recorded but its start was never confirmed; it is not restarted'),
      updatedAt: now,
    })
    .where(and(eq(t.state, 'queued'), isNull(t.externalId), lt(t.createdAt, cutoff)))
    .returning({ id: t.id });
  return rows.length;
}

async function defaultOnItems(deps: ToolJobDeps, tx: Tx, job: ToolJobRow): Promise<JobItemsHandler | null> {
  if (!deps.modules) return null;
  const [inst] = await tx.select().from(schema.toolInstall).where(eq(schema.toolInstall.toolId, job.toolId)).limit(1);
  if (!inst) return null;
  const dir = toolDir(deps.modules, inst.toolId, inst.version);
  const def = await importToolEntry(dir, await readInstalledManifest(dir)).catch(() => null);
  const fn = def?.onJobItems;
  if (!fn) return null;
  const modules = deps.modules;
  return (htx, j, items) =>
    fn.call(
      def,
      toolCtx(
        {
          db: deps.db,
          registry: deps.registry ?? new ActionRegistry(),
          modules,
          ...(deps.exec ? { exec: deps.exec } : {}),
          ...(deps.clock ? { clock: deps.clock } : {}),
        },
        job.toolId,
        htx,
        job.workspaceId,
      ),
      j,
      items,
    );
}

async function defaultCostLimit(deps: ToolJobDeps, tx: Tx, job: ToolJobRow): Promise<number | null> {
  if (!deps.modules) return null;
  const ids = new Set([job.toolId]);
  const pk = job.providerId?.split('/')[0];
  if (pk) ids.add(pk);
  let limit: number | null = null;
  for (const id of ids) {
    const [inst] = await tx.select().from(schema.toolInstall).where(eq(schema.toolInstall.toolId, id)).limit(1);
    if (!inst) continue;
    const m = await readInstalledManifest(toolDir(deps.modules, inst.toolId, inst.version)).catch(() => null);
    const usd = m?.limits?.default.maxCostUsdPerRun;
    if (usd === undefined) continue;
    const micros = Math.round(usd * 1_000_000);
    limit = limit === null ? micros : Math.min(limit, micros);
  }
  return limit;
}

/**
 * Polls one job: pages items (one transaction per page, offset advanced with the page), updates
 * cost, applies the terminal state once no items remain, and cancels past the cost limit. While the
 * job's tool waits for new permissions, the job stays as it is.
 */
export async function pollToolJob(deps: ToolJobDeps, workspaceId: string, jobId: string): Promise<JobState | null> {
  const t = schema.toolJob;
  const pageSize = deps.pageSize ?? 100;
  const maxPages = deps.maxPagesPerPoll ?? 50;
  let state: JobState | null = null;
  for (let page = 0; page < maxPages; page++) {
    const more = await withWorkspace(deps.db, workspaceId, async (tx) => {
      const [row] = await tx.select().from(t).where(eq(t.id, jobId)).for('update');
      if (!row || !row.externalId || TERMINAL.has(row.state)) {
        state = (row?.state as JobState | undefined) ?? null;
        return false;
      }
      const [owner] = await tx.select({ settings: schema.toolInstall.settings }).from(schema.toolInstall).where(eq(schema.toolInstall.toolId, row.toolId)).limit(1);
      // Its items would go to the code of the new version, which nobody has allowed yet.
      if ((owner?.settings as { reapproval?: unknown } | null | undefined)?.reapproval === true) {
        state = row.state as JobState;
        return false;
      }
      const now = nowOf(deps);
      const offset = Number(row.nextOffset ?? 0) || 0;
      const cap = await capabilityFor(deps, tx, workspaceId, row.capability);
      const handler = deps.onItems ? await deps.onItems(tx, row) : await defaultOnItems(deps, tx, row);
      let s: Awaited<ReturnType<AsyncCapability<unknown, unknown>['status']>>;
      try {
        s = await cap.status(IGNORED_CTX, row.externalId, { offset, limit: handler ? pageSize : 0 });
      } catch (err) {
        const e = toZtrError(err);
        const gone = e.code === 'not_found';
        await tx
          .update(t)
          .set({ ...(gone ? { state: 'failed' as const } : {}), error: jobError(e.code, e.message), updatedAt: now })
          .where(eq(t.id, row.id));
        state = gone ? 'failed' : (row.state as JobState);
        return false;
      }
      if (handler && s.items.length > 0) await handler(tx, { id: row.id, capability: row.capability, offset }, s.items);
      const nextOffset = Math.max(offset, s.nextOffset);
      const advanced = nextOffset - offset;
      const costMicros = Math.max(row.costMicros ?? 0, Math.round(s.costMicros) || 0);
      const terminal = TERMINAL.has(s.state);
      const drained = !handler || advanced < pageSize;

      const limit = deps.costLimitMicros ? await deps.costLimitMicros(tx, row) : await defaultCostLimit(deps, tx, row);
      if (!terminal && limit !== null && costMicros > limit) {
        let cancelError = jobError('quota_exhausted', `cost passed the per-run limit (${costMicros} > ${limit} micros)`);
        try {
          await cap.cancel(IGNORED_CTX, row.externalId);
        } catch (err) {
          const e = toZtrError(err);
          cancelError = jobError('quota_exhausted', `cost passed the per-run limit; cancel failed: ${e.code}`);
        }
        await tx
          .update(t)
          .set({ state: 'cancelled', nextOffset: String(nextOffset), costMicros, error: cancelError, updatedAt: now })
          .where(eq(t.id, row.id));
        state = 'cancelled';
        return false;
      }

      // A finished run keeps `running` until every item is paged; `queued` at the provider is still running here.
      const finalState: JobState = terminal ? (drained ? s.state : 'running') : 'running';
      await tx
        .update(t)
        .set({
          state: finalState,
          nextOffset: String(nextOffset),
          costMicros,
          ...(terminal && drained && s.error ? { error: jobError(s.error.code, s.error.message) } : {}),
          updatedAt: now,
        })
        .where(eq(t.id, row.id));
      state = finalState;
      return !drained;
    });
    if (!more) break;
  }
  return state;
}

/** One workspace: sweep stale queued rows, then poll every running job. */
export async function pollToolJobs(deps: ToolJobDeps, payload: { workspaceId: string }): Promise<{ swept: number; polled: number }> {
  const { workspaceId } = payload;
  const t = schema.toolJob;
  const swept = await withWorkspace(deps.db, workspaceId, (tx) => sweepStaleQueued(tx, nowOf(deps)));
  const running = await withWorkspace(deps.db, workspaceId, (tx) =>
    tx
      .select({ id: t.id })
      .from(t)
      .where(and(eq(t.state, 'running'), isNotNull(t.externalId)))
      .orderBy(asc(t.createdAt)),
  );
  let polled = 0;
  for (const { id } of running) {
    try {
      await pollToolJob(deps, workspaceId, id);
      polled++;
    } catch (err) {
      // One job's failure (e.g. its onItems handler) must not stop the others; never log values.
      console.error(`[tool-job-poll] job ${id}: ${String(redact((err as Error).message ?? 'failed'))}`);
    }
  }
  return { swept, polled };
}

/** Cancels a job: aborts at the provider when it has an external id, then marks it `cancelled`. */
export async function cancelToolJob(
  tx: Tx,
  jobId: string,
  capability: (name: string) => Promise<AsyncCapability<unknown, unknown>>,
  now: Date,
): Promise<ToolJobRow> {
  const t = schema.toolJob;
  const [row] = await tx.select().from(t).where(eq(t.id, jobId)).for('update');
  if (!row) throw new ZtrError('not_found', `tool job ${jobId} not found`);
  if (TERMINAL.has(row.state)) return row;
  if (row.externalId) {
    const cap = await capability(row.capability);
    await cap.cancel(IGNORED_CTX, row.externalId);
  }
  const [out] = await tx
    .update(t)
    .set({ state: 'cancelled', updatedAt: now })
    .where(eq(t.id, row.id))
    .returning();
  return out!;
}

export interface ToolJobPollPayload {
  workspaceId: string;
}

/** Per workspace: one job now and one 30 s later, so running jobs are polled every 30 s. */
async function fanOut(deps: ToolJobDeps & { boss: PgBoss }): Promise<void> {
  const workspaces = await deps.db.select({ id: schema.organization.id }).from(schema.organization);
  const half = new Date(Date.now() + 30_000);
  for (const { id: workspaceId } of workspaces) {
    const key = `${QUEUES.toolJobPoll}:${workspaceId}`;
    await deps.boss.send(QUEUES.toolJobPoll, { workspaceId } satisfies ToolJobPollPayload, { singletonKey: `${key}:a`, singletonSeconds: 25 });
    await deps.boss.send(QUEUES.toolJobPoll, { workspaceId } satisfies ToolJobPollPayload, {
      singletonKey: `${key}:b`,
      singletonSeconds: 25,
      startAfter: half,
    });
  }
}

/** Registers the `toolJobPoll` worker and its schedule (every minute, fanned out twice). Returns a stop function. */
export async function registerToolJobPoll(deps: ToolJobDeps & { boss: PgBoss }): Promise<() => Promise<void>> {
  await deps.boss.work(QUEUES.toolJobPoll, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      const data = (job.data ?? {}) as Partial<ToolJobPollPayload>;
      if (!data.workspaceId) {
        await fanOut(deps);
        continue;
      }
      assertWorkspacePayload(job.data, QUEUES.toolJobPoll);
      await pollToolJobs(deps, { workspaceId: data.workspaceId });
    }
  });
  await deps.boss.schedule(QUEUES.toolJobPoll, '* * * * *', {});
  return async () => {
    await deps.boss.offWork(QUEUES.toolJobPoll);
  };
}
