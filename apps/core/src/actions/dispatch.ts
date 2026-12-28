import { and, desc, eq, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { schema } from '@ztr/db';
import { isUuid, registerDispatchTicketSpend } from '../registry/approval.js';
import { QUEUES } from '../jobs/queues.js';
import { cancelDispatch, editDraft, lockDispatch } from '../dispatch/create.js';
import { recordAccepted } from '../dispatch/reconcile.js';
import { createHash } from 'node:crypto';
import { createChannelDispatch, toolChannelTransports, type ChannelTransportResolver } from '../dispatch/channel.js';
import { toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';

const { DISPATCH_STATES } = schema;

export const DispatchView = z.object({
  id: z.string(),
  operationId: z.string(),
  state: z.enum(DISPATCH_STATES),
  personId: z.string().nullable(),
  contactPointId: z.string().nullable(),
  channelAccountId: z.string().nullable(),
  enrollmentId: z.string().nullable(),
  purpose: z.string(),
  provider: z.string(),
  contentHash: z.string().nullable(),
  rendered: z.unknown(),
  maxCostMicros: z.number().nullable(),
  approvalId: z.string().nullable(),
  leaseUntil: z.date().nullable(),
  providerRef: z.string().nullable(),
  holdReason: z.string().nullable(),
  attempts: z.number(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const d = schema.dispatch;
const viewColumns = {
  id: d.id,
  operationId: d.operationId,
  state: d.state,
  personId: d.personId,
  contactPointId: d.contactPointId,
  channelAccountId: d.channelAccountId,
  enrollmentId: d.enrollmentId,
  purpose: d.purpose,
  provider: d.provider,
  contentHash: d.contentHash,
  rendered: d.rendered,
  maxCostMicros: d.maxCostMicros,
  approvalId: d.approvalId,
  leaseUntil: d.leaseUntil,
  providerRef: d.providerRef,
  holdReason: d.holdReason,
  attempts: d.attempts,
  createdAt: d.createdAt,
  updatedAt: d.updatedAt,
};

const Rendered = z.object({
  subject: z.string().min(1).max(998),
  text: z.string().min(1).max(200_000),
  html: z.string().max(500_000).optional(),
});

export const DispatchListInput = z.object({
  state: z.enum(DISPATCH_STATES).optional(),
  personId: z.uuid().optional(),
  enrollmentId: z.uuid().optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export const DispatchListOutput = z.object({ dispatches: z.array(DispatchView) });
export const DispatchIdInput = z.object({ dispatchId: z.string() });
export const DispatchEditDraftInput = z
  .object({
    dispatchId: z.string(),
    rendered: Rendered.optional(),
    channelAccountId: z.uuid().optional(),
    contactPointId: z.uuid().optional(),
  })
  .refine((v) => v.rendered || v.channelAccountId || v.contactPointId, 'nothing to change');
export const DispatchEditDraftOutput = z.object({
  dispatchId: z.string(),
  state: z.enum(DISPATCH_STATES),
  approvalVoided: z.boolean(),
});
export const DispatchCancelInput = z.object({ dispatchId: z.string(), reason: z.string().max(500).optional() });
export const DispatchCancelOutput = z.object({ dispatchId: z.string(), state: z.enum(DISPATCH_STATES) });
export const DispatchResolveHeldInput = z.object({
  dispatchId: z.string(),
  decision: z.enum(['mark_sent', 'retry', 'cancel']),
  note: z.string().max(2000).optional(),
});
export const DispatchResolveHeldOutput = z.object({ dispatchId: z.string(), state: z.enum(DISPATCH_STATES) });

export const DispatchChannelCreateInput = z.object({
  channel: z.enum(['whatsapp', 'telegram', 'voice', 'linkedin']),
  personId: z.string().min(1),
  /** Defaults to the person's contact point for the channel (phone for whatsapp/voice, platform id for telegram/linkedin). */
  contactPointId: z.uuid().optional(),
  purpose: z.enum(['marketing', 'service', 'requested_reply']),
  text: z.string().min(1).max(10_000),
  subject: z.string().max(998).optional(),
  maxCostMicros: z.number().int().min(0).optional(),
  /** Idempotency: a repeat with the same id returns the existing dispatch. Defaults to a hash of channel, person, recipient and text. */
  operationId: z.string().min(1).max(200).optional(),
});
export const DispatchChannelCreateOutput = z.object({ dispatchId: z.string(), state: z.enum(DISPATCH_STATES) });

/**
 * `dispatch.list`, `dispatch.get`, `dispatch.edit_draft`, `dispatch.cancel`, `dispatch.resolve_held`
 * and `dispatch.channel.create` (non-email messages through the channel's tool transport).
 */
export function dispatchActions(
  deps: { modules?: ToolRuntime; channelTransports?: ChannelTransportResolver } = {},
): ActionDef<any, any>[] {
  const transports = (): ChannelTransportResolver =>
    deps.channelTransports ?? toolChannelTransports({ modules: deps.modules ?? toolRuntimeFromEnv() });
  const list = defineAction({
    id: 'dispatch.list',
    version: 1,
    title: 'List dispatches',
    description: 'Lists outbound dispatches, newest first, optionally filtered by state, person or enrollment.',
    input: DispatchListInput,
    output: DispatchListOutput,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    async handler(ctx, input) {
      const where: SQL[] = [];
      if (input.state) where.push(eq(d.state, input.state));
      if (input.personId) where.push(eq(d.personId, input.personId));
      if (input.enrollmentId) where.push(eq(d.enrollmentId, input.enrollmentId));
      const rows = await ctx.tx
        .select(viewColumns)
        .from(d)
        .where(where.length ? and(...where) : undefined)
        .orderBy(desc(d.createdAt))
        .limit(input.limit);
      return { dispatches: rows };
    },
  });

  const get = defineAction({
    id: 'dispatch.get',
    version: 1,
    title: 'Get dispatch',
    description: 'Returns one dispatch with its rendered content, state, approval and hold reason.',
    input: DispatchIdInput,
    output: DispatchView,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    async handler(ctx, input) {
      const notFound = () => new ZtrError('not_found', `dispatch "${input.dispatchId}" not found`);
      if (!isUuid(input.dispatchId)) throw notFound();
      const [row] = await ctx.tx.select(viewColumns).from(d).where(eq(d.id, input.dispatchId)).limit(1);
      if (!row) throw notFound();
      return row;
    },
  });

  const editDraftAction = defineAction({
    id: 'dispatch.edit_draft',
    version: 1,
    title: 'Edit dispatch draft',
    description:
      'Edits the content, mailbox or recipient of a dispatch that has not started sending. Any change voids its approval and returns it to pending_approval.',
    input: DispatchEditDraftInput,
    output: DispatchEditDraftOutput,
    effects: ['write'],
    permissions: ['messages:draft'],
    idempotent: false,
    async handler(ctx, input) {
      return editDraft(
        ctx.tx,
        {
          dispatchId: input.dispatchId,
          ...(input.rendered ? { rendered: input.rendered } : {}),
          ...(input.channelAccountId ? { channelAccountId: input.channelAccountId } : {}),
          ...(input.contactPointId ? { contactPointId: input.contactPointId } : {}),
        },
        ctx.principal,
        ctx.now(),
      );
    },
  });

  const cancel = defineAction({
    id: 'dispatch.cancel',
    version: 1,
    title: 'Cancel dispatch',
    description: 'Cancels a dispatch that has not started sending (or is held for review).',
    input: DispatchCancelInput,
    output: DispatchCancelOutput,
    effects: ['write'],
    permissions: ['messages:draft'],
    idempotent: true,
    async handler(ctx, input) {
      const row = await lockDispatch(ctx.tx, input.dispatchId);
      if (row.state === 'cancelled') return { dispatchId: row.id, state: row.state };
      const ok = await cancelDispatch(ctx.tx, row.id, input.reason ?? 'cancelled by user', ctx.principal.id);
      if (!ok) {
        throw new ZtrError('conflict', `dispatch "${row.id}" is ${row.state} and can no longer be cancelled`, {
          state: row.state,
        });
      }
      return { dispatchId: row.id, state: 'cancelled' as const };
    },
  });

  const resolveHeld = defineAction({
    id: 'dispatch.resolve_held',
    version: 1,
    title: 'Resolve held dispatch',
    description:
      'Settles a dispatch held for review: mark_sent (it did go out), retry (send again with the same Message-ID) or cancel. Needs a human.',
    input: DispatchResolveHeldInput,
    output: DispatchResolveHeldOutput,
    effects: ['outbound'],
    permissions: ['messages:send'],
    idempotent: false,
    async handler(ctx, input) {
      if (ctx.principal.kind !== 'user') {
        throw new ZtrError('forbidden', 'resolving a held dispatch needs a human');
      }
      const row = await lockDispatch(ctx.tx, input.dispatchId);
      if (row.state !== 'held_review') {
        throw new ZtrError('conflict', `dispatch "${row.id}" is ${row.state}, not held_review`, { state: row.state });
      }
      await ctx.emit('dispatch.held_resolved', { dispatchId: row.id, decision: input.decision, note: input.note ?? null });
      if (input.decision === 'mark_sent') {
        await recordAccepted(ctx.tx, row, row.providerRef, ctx.now(), ctx.principal.id);
        return { dispatchId: row.id, state: 'accepted' as const };
      }
      if (input.decision === 'cancel') {
        await cancelDispatch(ctx.tx, row.id, input.note ?? 'cancelled after review', ctx.principal.id);
        return { dispatchId: row.id, state: 'cancelled' as const };
      }
      await ctx.tx
        .update(d)
        .set({ state: 'approved', holdReason: null, leaseUntil: null, leaseOwner: null })
        .where(eq(d.id, row.id));
      await ctx.enqueue(QUEUES.dispatchSend, { workspaceId: ctx.workspaceId, dispatchId: row.id });
      return { dispatchId: row.id, state: 'approved' as const };
    },
  });

  const channelCreate = defineAction({
    id: 'dispatch.channel.create',
    version: 1,
    title: 'Draft a message on another channel',
    description:
      'Creates a WhatsApp, Telegram, voice or LinkedIn message to a person. An owner\'s assistant SENDS it with this call, unless the approval mode is ask_every: show the person the exact text and get a yes first. For everybody else, and in ask_every, it waits for a human approval. The policy gate runs now and again before sending (it needs a live permission grant for that channel and purpose; cold B2B outreach is email-only), and the message goes out only through that channel\'s tool.',
    input: DispatchChannelCreateInput,
    output: DispatchChannelCreateOutput,
    effects: ['write', 'spend'],
    permissions: ['messages:draft'],
    idempotent: true,
    async handler(ctx, input) {
      const operationId =
        input.operationId ??
        `channel:${input.channel}:${input.personId}:${createHash('sha256')
          .update(`${input.contactPointId ?? ''}\0${input.purpose}\0${input.subject ?? ''}\0${input.text}`)
          .digest('hex')
          .slice(0, 24)}`;
      return createChannelDispatch(
        ctx.tx,
        {
          operationId,
          personId: input.personId,
          channel: input.channel,
          ...(input.contactPointId ? { contactPointId: input.contactPointId } : {}),
          purpose: input.purpose,
          text: input.text,
          ...(input.subject !== undefined ? { subject: input.subject } : {}),
          ...(input.maxCostMicros !== undefined ? { maxCostMicros: input.maxCostMicros } : {}),
        },
        ctx.principal,
        // A message the approval mode authorises is enqueued for sending at once.
        { now: ctx.now(), transports: transports(), enqueue: (_tx, queue, payload, o) => ctx.enqueue(queue, payload, o) },
      );
    },
  });

  // The message is billed only when it is sent, after a person approves its dispatch ticket,
  // which shows the cost; no separate spend ticket is raised first.
  registerDispatchTicketSpend(channelCreate);
  return [list, get, editDraftAction, cancel, resolveHeld, channelCreate];
}
