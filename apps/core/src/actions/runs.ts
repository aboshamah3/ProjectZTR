// `runs.get` and `runs.list`: one shape for prospecting runs, enrichment bulk runs,
// campaign launches and imports. Both are reads; the MCP face is the `get_run` workflow tool.
import { z } from 'zod';
import { ZtrError, defineAction, type ActionCtx, type ActionDef } from '@ztr/sdk';
import type { ExecuteDeps } from '../registry/execute.js';
import { toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';
import { RUN_KINDS, RUN_STATES, getRun, installedSources, listRuns, type RunCtx, type SourceRef } from '../runs/runs.js';

export const RunViewSchema = z.object({
  runId: z.string(),
  kind: z.enum(RUN_KINDS),
  toolId: z.string().nullable(),
  title: z.string(),
  state: z.enum(RUN_STATES),
  progress: z.object({ done: z.number().int(), total: z.number().int().nullable() }),
  spentMicros: z.number().int(),
  maxMicros: z.number().int().nullable(),
  message: z.string().nullable(),
  pollAfterSeconds: z.number().int().nullable(),
  results: z.object({ tool: z.string(), arguments: z.record(z.string(), z.unknown()) }).nullable(),
});
export const RunsGetInput = z
  .object({ runId: z.string().min(1).max(200), kind: z.enum(RUN_KINDS).optional(), toolId: z.string().min(1).max(100).optional() })
  .strict();
export const RunsListInput = z
  .object({ state: z.enum(['active', 'all']).default('active'), limit: z.number().int().min(1).max(50).default(20) })
  .strict();
export const RunsListOutput = z.object({ runs: z.array(RunViewSchema) });

export interface RunsDeps {
  modules?: ToolRuntime;
  /** Tests: the prospecting sources instead of the installed manifests on disk. */
  sources?: (ctx: ActionCtx) => Promise<SourceRef[]>;
}

export function runActions(deps: ExecuteDeps & RunsDeps): ActionDef<any, any>[] {
  const runCtx = (ctx: ActionCtx): RunCtx => ({
    tx: ctx.tx,
    principal: ctx.principal,
    run: ctx.run,
    sources: () => (deps.sources ? deps.sources(ctx) : installedSources(ctx.tx, deps.modules ?? toolRuntimeFromEnv())),
  });
  return [
    defineAction({
      id: 'runs.get',
      version: 1,
      title: 'Get a run',
      description:
        'One run in one shape, whatever its kind: a prospecting run of a source (give toolId), an enrichment bulk run, a campaign launch or an import. state is queued, running, succeeded, failed, stopped_at_budget, paused or cancelled; progress, spentMicros and maxMicros (the cost confirmed at its start), pollAfterSeconds while it moves, and results: the call that reads what it found.',
      input: RunsGetInput,
      output: RunViewSchema,
      effects: ['read'],
      permissions: [],
      idempotent: true,
      async handler(ctx, input) {
        const run = await getRun(runCtx(ctx), { runId: input.runId, kind: input.kind, toolId: input.toolId });
        if (!run) throw new ZtrError('not_found', `run "${input.runId}" not found`, { runId: input.runId });
        return run;
      },
    }),
    defineAction({
      id: 'runs.list',
      version: 1,
      title: 'List runs',
      description:
        'Runs of every kind (prospecting, enrichment, launch, import), newest first. state: active (default: queued, running and paused ones) or all; limit up to 50.',
      input: RunsListInput,
      output: RunsListOutput,
      effects: ['read'],
      permissions: [],
      idempotent: true,
      async handler(ctx, input) {
        return { runs: await listRuns(runCtx(ctx), { state: input.state, limit: input.limit }) };
      },
    }),
  ];
}
