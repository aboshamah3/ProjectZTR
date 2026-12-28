import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { schema } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { isUuid } from '../registry/approval.js';
import { QUEUES } from '../jobs/queues.js';
import { exportPerson } from '../privacy/export.js';
import { startErasure } from '../privacy/erase.js';
import { privacyHooks, type PrivacyHookList } from '../privacy/hooks.js';

const Rows = z.array(z.record(z.string(), z.unknown()));

export const PrivacyExportInput = z.object({ personId: z.string().min(1) });
export const PrivacyExportOutput = z.object({
  personId: z.string(),
  personIds: z.array(z.string()),
  exportedAt: z.string(),
  person: z.record(z.string(), z.unknown()),
  affiliations: Rows,
  organizations: Rows,
  contactPoints: Rows,
  assertions: Rows,
  sources: Rows,
  permissionEvents: Rows,
  conversations: Rows,
  participants: Rows,
  messages: Rows,
  enrollments: Rows,
  deals: Rows,
  dispatches: Rows,
  deliveryEvents: Rows,
  launchRecipients: Rows,
  launchMessages: Rows,
  redirects: Rows,
  erasureJobs: Rows,
  modules: z.record(z.string(), z.unknown()),
});

export const PrivacyEraseInput = z.object({ personId: z.string().min(1) });
export const PrivacyEraseOutput = z.object({
  erasureJobId: z.string(),
  personId: z.string(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed']),
});

export const PrivacyErasureGetInput = z.object({ erasureJobId: z.string().min(1) });
export const PrivacyErasureView = z.object({
  id: z.string(),
  personId: z.string(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed']),
  steps: z.unknown(),
  receipt: z.unknown(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export interface PrivacyActionOpts {
  /** Tool privacy hooks (loaded tools are wired in). Defaults to the process-wide list. */
  hooks?: PrivacyHookList;
}

export function privacyActions(opts: PrivacyActionOpts = {}): ActionDef<any, any>[] {
  const hooks = opts.hooks ?? privacyHooks;

  const exportAction = defineAction({
    id: 'privacy.export_person',
    version: 1,
    title: 'Export person',
    description:
      'Returns every row held about a person (and anyone merged into them) as JSON: contact points, assertions, permission history, conversations, messages, enrollments, deals, dispatches and tool data.',
    input: PrivacyExportInput,
    output: PrivacyExportOutput,
    effects: ['read', 'discloses_pii'],
    permissions: ['export:run'],
    idempotent: true,
    async handler(ctx, input) {
      const out = await exportPerson(ctx.tx, ctx.workspaceId, input.personId, { hooks, now: ctx.now() });
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'privacy.exported',
        actor: ctx.principal.id,
        entityType: 'person',
        entityId: out.personId,
        payload: { personId: out.personId },
      });
      return out;
    },
  });

  const erase = defineAction({
    id: 'privacy.erase_person',
    version: 1,
    title: 'Erase person',
    description:
      'Starts an erasure job for a person: cancels open dispatches, ends enrollments, suppresses their addresses, purges tool data, deletes messages, assertions and contact points, and anonymizes the person. Permission events are kept without the person link.',
    input: PrivacyEraseInput,
    output: PrivacyEraseOutput,
    effects: ['admin', 'write'],
    permissions: ['people:write'],
    idempotent: true,
    mcp: 'hidden',
    async handler(ctx, input) {
      const r = await startErasure(ctx.tx, ctx.workspaceId, input.personId, ctx.now());
      await ctx.enqueue(
        QUEUES.erasureRun,
        { workspaceId: ctx.workspaceId, erasureJobId: r.erasureJobId },
        { singletonKey: r.erasureJobId },
      );
      if (r.created) {
        await emitEvent(ctx.tx, ctx.workspaceId, {
          type: 'privacy.erasure_started',
          actor: ctx.principal.id,
          entityType: 'erasure_job',
          entityId: r.erasureJobId,
          payload: { erasureJobId: r.erasureJobId, personId: r.personId },
        });
      }
      const [job] = await ctx.tx
        .select({ status: schema.erasureJob.status })
        .from(schema.erasureJob)
        .where(eq(schema.erasureJob.id, r.erasureJobId));
      return { erasureJobId: r.erasureJobId, personId: r.personId, status: job!.status };
    },
  });

  const get = defineAction({
    id: 'privacy.erasure.get',
    version: 1,
    title: 'Get erasure job',
    description: 'Returns an erasure job with its finished steps and, once done, the receipt with counts per step.',
    input: PrivacyErasureGetInput,
    output: PrivacyErasureView,
    effects: ['read'],
    permissions: ['export:run'],
    idempotent: true,
    async handler(ctx, input) {
      const notFound = () => new ZtrError('not_found', `erasure job "${input.erasureJobId}" not found`);
      if (!isUuid(input.erasureJobId)) throw notFound();
      const [job] = await ctx.tx.select().from(schema.erasureJob).where(eq(schema.erasureJob.id, input.erasureJobId));
      if (!job) throw notFound();
      return {
        id: job.id,
        personId: job.personId,
        status: job.status,
        steps: job.steps ?? [],
        receipt: job.receipt ?? null,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
      };
    },
  });

  return [exportAction, erase, get];
}
