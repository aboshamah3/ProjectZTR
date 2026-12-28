import { and, desc, eq, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef, type AsyncCapability, type Capabilities } from '@ztr/sdk';
import { schema } from '@ztr/db';
import { cancelToolJob, type ToolJobRow } from '../tools/jobs.js';

const JOB_STATES = ['queued', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled'] as const;

export const ToolJobView = z.object({
  id: z.string(),
  toolId: z.string(),
  providerId: z.string().nullable(),
  capability: z.string(),
  state: z.enum(JOB_STATES),
  externalId: z.string().nullable(),
  costMicros: z.number(),
  nextOffset: z.number(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export const ToolJobListInput = z.object({
  toolId: z.string().min(1).optional(),
  state: z.enum(JOB_STATES).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export const ToolJobListOutput = z.object({ jobs: z.array(ToolJobView) });
export const ToolJobIdInput = z.object({ id: z.uuid() });

function view(r: ToolJobRow): z.infer<typeof ToolJobView> {
  const e = r.error as { code?: unknown; message?: unknown } | null;
  return {
    id: r.id,
    toolId: r.toolId,
    providerId: r.providerId,
    capability: r.capability,
    state: r.state,
    externalId: r.externalId,
    costMicros: r.costMicros ?? 0,
    nextOffset: Number(r.nextOffset ?? 0) || 0,
    error: e && typeof e === 'object' ? { code: String(e.code ?? 'unavailable'), message: String(e.message ?? '') } : null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** `tool_jobs.list`, `tool_jobs.get` (read) and `tool_jobs.cancel` (write). */
export function toolJobActions(): ActionDef<any, any>[] {
  const t = schema.toolJob;
  return [
    defineAction({
      id: 'tool_jobs.list',
      version: 1,
      title: 'List tool jobs',
      description: 'Async provider jobs of this workspace (newest first), with state, cost so far and error.',
      input: ToolJobListInput,
      output: ToolJobListOutput,
      effects: ['read'],
      permissions: ['modules:read'],
      idempotent: true,
      async handler(ctx, i) {
        const where: SQL[] = [];
        if (i.toolId) where.push(eq(t.toolId, i.toolId));
        if (i.state) where.push(eq(t.state, i.state));
        const rows = await ctx.tx
          .select()
          .from(t)
          .where(where.length ? and(...where) : undefined)
          .orderBy(desc(t.createdAt))
          .limit(i.limit);
        return { jobs: rows.map(view) };
      },
    }),
    defineAction({
      id: 'tool_jobs.get',
      version: 1,
      title: 'Get tool job',
      description: 'One async provider job.',
      input: ToolJobIdInput,
      output: ToolJobView,
      effects: ['read'],
      permissions: ['modules:read'],
      idempotent: true,
      async handler(ctx, i) {
        const [row] = await ctx.tx.select().from(t).where(eq(t.id, i.id)).limit(1);
        if (!row) throw new ZtrError('not_found', `tool job ${i.id} not found`);
        return view(row);
      },
    }),
    defineAction({
      id: 'tool_jobs.cancel',
      version: 1,
      title: 'Cancel tool job',
      description: 'Cancels an async provider job at the provider and marks it cancelled. A finished job is returned unchanged.',
      input: ToolJobIdInput,
      output: ToolJobView,
      effects: ['write'],
      permissions: ['modules:manage'],
      idempotent: true,
      async handler(ctx, i) {
        const row = await cancelToolJob(
          ctx.tx,
          i.id,
          async (name) => (await ctx.capability(name as keyof Capabilities)) as unknown as AsyncCapability<unknown, unknown>,
          ctx.now(),
        );
        return view(row);
      },
    }),
  ];
}
