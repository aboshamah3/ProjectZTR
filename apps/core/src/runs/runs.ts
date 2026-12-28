// One shape for runs: prospecting runs of the installed sources, enrichment bulk
// runs, campaign launches and imports, read the same way (`runs.get`, `runs.list`, the `get_run` tool).
// Each kind has an adapter. Verification is synchronous and has none. Money comes from `run_authority`
// when the run has one, else from what the run itself stores. Messages are static text from
// stored state; never a provider's error or reply.
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { ActionCtx, ManifestV1 } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { TERMINAL_STATES } from '../campaigns/enrollment.js';
import { readInstalledManifest, toolDir, type ToolRuntime } from '../tools/install.js';
import { runAuthorities, type RunAuthorityRow } from './authority.js';

export const RUN_KINDS = ['prospecting', 'enrichment', 'launch', 'import'] as const;
export const RUN_STATES = ['queued', 'running', 'succeeded', 'failed', 'stopped_at_budget', 'paused', 'cancelled'] as const;
export const ACTIVE_RUN_STATES: ReadonlySet<RunView['state']> = new Set(['queued', 'running', 'paused']);

export interface RunView {
  runId: string;
  kind: (typeof RUN_KINDS)[number];
  toolId: string | null;
  title: string;
  state: (typeof RUN_STATES)[number];
  progress: { done: number; total: number | null };
  spentMicros: number;
  maxMicros: number | null;
  message: string | null;
  pollAfterSeconds: number | null;
  results: { tool: string; arguments: Record<string, unknown> } | null;
}

/** A run with the time it started, for ordering (not part of the view). */
export interface DatedRun {
  view: RunView;
  createdAt: Date;
}

export interface RunQuery {
  state: 'active' | 'all';
  limit: number;
}

/** One prospecting source of an installed tool, as its manifest declares it. */
export interface SourceRef {
  toolId: string;
  /** The install state (`active`, `paused`, ...) and why. */
  toolState: string;
  reason: string | null;
  sourceId: string;
  title: string;
  runsAction: string;
  resultsAction: string;
}

export interface RunCtx {
  tx: Tx;
  principal: ActionCtx['principal'];
  /** Runs a read action as the caller (the prospecting sources' own `runs` actions). */
  run: ActionCtx['run'];
  /** The prospecting sources of every installed tool, paused ones included. */
  sources(): Promise<SourceRef[]>;
}

export interface RunAdapter {
  kind: RunView['kind'];
  list(ctx: RunCtx, q: RunQuery): Promise<DatedRun[]>;
  get(ctx: RunCtx, toolId: string | null, runId: string): Promise<RunView | null>;
}

const POLL_SECONDS = 10;
const poll = (state: RunView['state']) => (state === 'queued' || state === 'running' ? POLL_SECONDS : null);
const pausedMessage = (toolId: string, reason: string | null) =>
  `The tool "${toolId}" is paused${reason ? ` (${reason})` : ''}: the run does not move until the tool is resumed or reconnected.`;

const may = (ctx: RunCtx, permission: string) => ctx.principal.permissions.has(permission);

function money(auth: RunAuthorityRow | undefined, own: { spent: number; max: number | null }): { spentMicros: number; maxMicros: number | null } {
  if (auth) return { spentMicros: Number(auth.spentMicros), maxMicros: Number(auth.maxMicros) };
  return { spentMicros: own.spent, maxMicros: own.max };
}

/** Prospecting sources of every installed tool from its manifest on disk (paused tools included). */
export async function installedSources(tx: Tx, rt: ToolRuntime): Promise<SourceRef[]> {
  const t = schema.toolInstall;
  const rows = await tx.select().from(t).orderBy(asc(t.createdAt), asc(t.toolId));
  const out: SourceRef[] = [];
  for (const row of rows) {
    const manifest: ManifestV1 | null = await readInstalledManifest(toolDir(rt, row.toolId, row.version)).catch(() => null);
    for (const s of manifest?.prospecting?.sources ?? []) {
      out.push({
        toolId: row.toolId,
        toolState: row.state,
        reason: row.reason ?? null,
        sourceId: s.id,
        title: s.title,
        runsAction: s.actions.runs,
        resultsAction: s.actions.results,
      });
    }
  }
  return out;
}

// ---- prospecting ---------------------------------------------------------------------------------

const JOB_STATES: Record<string, RunView['state']> = {
  queued: 'queued',
  running: 'running',
  succeeded: 'succeeded',
  failed: 'failed',
  timed_out: 'failed',
  cancelled: 'cancelled',
  stopped_at_budget: 'stopped_at_budget',
};

interface SourceRun {
  runId: string;
  title?: string;
  state?: string;
  found?: number;
  createdAt?: string | Date;
  stoppedAtBudget?: boolean;
}

async function sourceRuns(ctx: RunCtx, toolId?: string): Promise<DatedRun[]> {
  const sources = (await ctx.sources()).filter((s) => (toolId === undefined || s.toolId === toolId) && (s.toolState === 'active' || s.toolState === 'paused'));
  const auth = await runAuthorities(ctx.tx, toolId);
  const out: DatedRun[] = [];
  const seen = new Set<string>();
  for (const s of sources) {
    if (seen.has(`${s.toolId}/${s.runsAction}`)) continue;
    seen.add(`${s.toolId}/${s.runsAction}`);
    let runs: SourceRun[];
    try {
      // A paused tool's runs read works only when the action reads stored data alone.
      const r = await ctx.run<Record<string, never>, { runs?: SourceRun[] }>(s.runsAction, {});
      runs = Array.isArray(r?.runs) ? r.runs : [];
    } catch {
      continue;
    }
    const paused = s.toolState === 'paused';
    for (const r of runs) {
      if (typeof r?.runId !== 'string') continue;
      const stored = JOB_STATES[String(r.state)] ?? 'running';
      // A run stopped at its confirmed maximum or a spend cap says so, whatever job state the tool maps it to.
      const base = r.stoppedAtBudget === true ? 'stopped_at_budget' : stored;
      const state: RunView['state'] = paused && (base === 'queued' || base === 'running') ? 'paused' : base;
      const found = typeof r.found === 'number' && Number.isFinite(r.found) ? r.found : 0;
      out.push({
        createdAt: r.createdAt ? new Date(r.createdAt) : new Date(0),
        view: {
          runId: r.runId,
          kind: 'prospecting',
          toolId: s.toolId,
          title: typeof r.title === 'string' && r.title !== '' ? r.title : s.title,
          state,
          progress: { done: found, total: null },
          ...money(auth.get(`${s.toolId}/${r.runId}`), { spent: 0, max: null }),
          message: paused ? pausedMessage(s.toolId, s.reason) : null,
          pollAfterSeconds: poll(state),
          results: found > 0 ? { tool: 'prospect', arguments: { operation: 'results', sourceId: s.sourceId, toolId: s.toolId, runId: r.runId } } : null,
        },
      });
    }
  }
  return out;
}

export const prospectingRuns: RunAdapter = {
  kind: 'prospecting',
  list: (ctx) => sourceRuns(ctx),
  async get(ctx, toolId, runId) {
    const all = await sourceRuns(ctx, toolId ?? undefined);
    return all.find((r) => r.view.runId === runId)?.view ?? null;
  },
};

// ---- enrichment (bulk runs, read from the tool's own table) --------------------------------------

const ENRICHMENT = 'enrichment';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function enrichmentRuns(ctx: RunCtx, runId?: string): Promise<DatedRun[]> {
  if (!may(ctx, 'people:read')) return [];
  const [exists] = (await ctx.tx.execute<{ t: string | null }>(sql`select to_regclass('tool_enrichment.bulk_run')::text as t`)).rows;
  if (!exists?.t) return [];
  const t = schema.toolInstall;
  const [install] = await ctx.tx.select({ state: t.state, reason: t.reason }).from(t).where(eq(t.toolId, ENRICHMENT)).limit(1);
  if (!install) return [];
  const rows = await ctx.tx.execute<{
    id: string;
    state: string;
    max_micros: string;
    spent_micros: string;
    selected: number;
    stopped_at_budget: boolean;
    created_at: Date | string;
    done: number;
    found: number;
  }>(sql`
    select r.id, r.state, r.max_micros::text, r.spent_micros::text, r.selected, r.stopped_at_budget, r.created_at,
           (select count(*)::int from tool_enrichment.bulk_outcome o where o.run_id = r.id) as done,
           (select count(*)::int from tool_enrichment.bulk_outcome o where o.run_id = r.id and o.address in ('found', 'had')) as found
      from tool_enrichment.bulk_run r
     where r.workspace_id = nullif(current_setting('app.workspace_id', true), '')
     ${runId !== undefined ? sql`and r.id = ${runId}::uuid` : sql``}
     order by r.created_at desc
     limit 100`);
  const auth = await runAuthorities(ctx.tx, ENRICHMENT);
  const paused = install.state === 'paused';
  return rows.rows.map((r) => {
    const stored = JOB_STATES[r.state] ?? 'running';
    const base = r.stopped_at_budget && stored === 'succeeded' ? 'stopped_at_budget' : stored;
    const state: RunView['state'] = paused && (base === 'queued' || base === 'running') ? 'paused' : base;
    return {
      createdAt: new Date(r.created_at),
      view: {
        runId: r.id,
        kind: 'enrichment' as const,
        toolId: ENRICHMENT,
        title: `Find and verify emails (${r.selected} selected, ${r.found} found)`,
        state,
        progress: { done: Number(r.done), total: Number(r.selected) },
        ...money(auth.get(`${ENRICHMENT}/${r.id}`), { spent: Number(r.spent_micros), max: Number(r.max_micros) }),
        message: paused ? pausedMessage(ENRICHMENT, install.reason ?? null) : null,
        pollAfterSeconds: poll(state),
        results: { tool: 'run_read_action', arguments: { id: 'enrichment.bulk_status', input: { jobId: r.id } } },
      },
    };
  });
}

export const enrichmentRunsAdapter: RunAdapter = {
  kind: 'enrichment',
  list: (ctx) => enrichmentRuns(ctx),
  async get(ctx, toolId, runId) {
    if ((toolId !== null && toolId !== ENRICHMENT) || !UUID.test(runId)) return null;
    return (await enrichmentRuns(ctx, runId))[0]?.view ?? null;
  },
};

// ---- launches ----------------------------------------------------------------------------------

const LAUNCH_STATES: Record<string, RunView['state']> = {
  draft: 'queued',
  in_review: 'queued',
  approved: 'queued',
  running: 'running',
  paused: 'paused',
  finished: 'succeeded',
  cancelled: 'cancelled',
};

async function launchRuns(ctx: RunCtx, launchId?: string): Promise<DatedRun[]> {
  if (!may(ctx, 'journeys:read')) return [];
  const l = schema.campaignLaunch;
  const c = schema.campaign;
  const rows = await ctx.tx
    .select({ id: l.id, status: l.status, maxCostMicros: l.maxCostMicros, createdAt: l.createdAt, name: c.name })
    .from(l)
    .innerJoin(c, eq(c.id, l.campaignId))
    .where(launchId !== undefined ? eq(l.id, launchId) : sql`true`)
    .orderBy(desc(l.createdAt))
    .limit(100);
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const en = schema.enrollment;
  const done = await ctx.tx
    .select({ launchId: en.launchId, n: sql<number>`count(*)::int` })
    .from(en)
    .where(and(inArray(en.launchId, ids), inArray(en.state, [...TERMINAL_STATES])))
    .groupBy(en.launchId);
  const r = schema.campaignLaunchRecipient;
  const total = await ctx.tx
    .select({ launchId: r.launchId, n: sql<number>`count(*)::int` })
    .from(r)
    .where(and(inArray(r.launchId, ids), eq(r.state, 'included')))
    .groupBy(r.launchId);
  const doneOf = new Map(done.map((d) => [d.launchId, Number(d.n)]));
  const totalOf = new Map(total.map((d) => [d.launchId, Number(d.n)]));
  return rows.map((row) => {
    const state = LAUNCH_STATES[row.status] ?? 'queued';
    return {
      createdAt: row.createdAt,
      view: {
        runId: row.id,
        kind: 'launch' as const,
        toolId: null,
        title: `Launch of ${row.name}`,
        state,
        progress: { done: doneOf.get(row.id) ?? 0, total: totalOf.get(row.id) ?? 0 },
        spentMicros: 0,
        maxMicros: row.maxCostMicros ?? null,
        message: row.status === 'paused' ? 'The launch is paused: nothing more is sent until it is resumed.' : null,
        pollAfterSeconds: state === 'running' ? 60 : null,
        results: { tool: 'campaign', arguments: { operation: 'launch_get', launchId: row.id } },
      },
    };
  });
}

export const launchRunsAdapter: RunAdapter = {
  kind: 'launch',
  list: (ctx) => launchRuns(ctx),
  async get(ctx, toolId, runId) {
    if (toolId !== null || !UUID.test(runId)) return null;
    return (await launchRuns(ctx, runId))[0]?.view ?? null;
  },
};

// ---- imports -----------------------------------------------------------------------------------

async function importRuns(ctx: RunCtx, importId?: string): Promise<DatedRun[]> {
  if (!may(ctx, 'import:run')) return [];
  const j = schema.importJob;
  const rows = await ctx.tx
    .select()
    .from(j)
    .where(importId !== undefined ? eq(j.id, importId) : sql`true`)
    .orderBy(desc(j.createdAt))
    .limit(100);
  return rows.map((row) => {
    const state = (JOB_STATES[row.status] ?? 'queued') as RunView['state'];
    return {
      createdAt: row.createdAt,
      view: {
        runId: row.id,
        kind: 'import' as const,
        toolId: null,
        title: `Import of ${row.total} row${row.total === 1 ? '' : 's'}`,
        state,
        progress: { done: row.created + row.updated + row.skipped, total: row.total },
        spentMicros: 0,
        maxMicros: null,
        message: null,
        pollAfterSeconds: poll(state),
        results: { tool: 'run_read_action', arguments: { id: 'import.get', input: { importJobId: row.id } } },
      },
    };
  });
}

export const importRunsAdapter: RunAdapter = {
  kind: 'import',
  list: (ctx) => importRuns(ctx),
  async get(ctx, toolId, runId) {
    if (toolId !== null || !UUID.test(runId)) return null;
    return (await importRuns(ctx, runId))[0]?.view ?? null;
  },
};

export const RUN_ADAPTERS: readonly RunAdapter[] = [prospectingRuns, enrichmentRunsAdapter, launchRunsAdapter, importRunsAdapter];

/** Every run, newest first; with `state: 'active'` only queued, running and paused ones. */
export async function listRuns(ctx: RunCtx, q: RunQuery, adapters: readonly RunAdapter[] = RUN_ADAPTERS): Promise<RunView[]> {
  const all: DatedRun[] = [];
  for (const a of adapters) all.push(...(await a.list(ctx, q)));
  return all
    .filter((r) => q.state === 'all' || ACTIVE_RUN_STATES.has(r.view.state))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, q.limit)
    .map((r) => r.view);
}

/** One run by id (any kind unless `kind` is given), or null. */
export async function getRun(
  ctx: RunCtx,
  q: { runId: string; kind?: RunView['kind'] | undefined; toolId?: string | null | undefined },
  adapters: readonly RunAdapter[] = RUN_ADAPTERS,
): Promise<RunView | null> {
  for (const a of adapters) {
    if (q.kind !== undefined && a.kind !== q.kind) continue;
    // A tool run needs its tool; core runs (launch, import) have none.
    const toolId = q.toolId ?? null;
    if (a.kind === 'prospecting' && toolId === null) {
      const v = await a.get(ctx, null, q.runId);
      if (v) return v;
      continue;
    }
    const v = await a.get(ctx, a.kind === 'launch' || a.kind === 'import' ? null : a.kind === 'enrichment' ? (toolId ?? ENRICHMENT) : toolId, q.runId);
    if (v) return v;
  }
  return null;
}
