import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef, type Principal } from '@ztr/sdk';
import { schema } from '@ztr/db';
import { isUuid } from '../registry/approval.js';
import { campaignLimitHash } from '../dispatch/limit-scope.js';

export const AutoSendLimitView = z.object({
  id: z.string(),
  status: z.enum(['open', 'closed']),
  campaignId: z.string().nullable(),
  campaignVersion: z.number().nullable(),
  templateHash: z.string().nullable(),
  listId: z.string().nullable(),
  channelAccountId: z.string().nullable(),
  maxPerDay: z.number().nullable(),
  maxTotal: z.number().nullable(),
  maxCostMicros: z.number().nullable(),
  openedBy: z.string(),
  expiresAt: z.date().nullable(),
  usedCount: z.number(),
  createdAt: z.date(),
});

const viewColumns = {
  id: schema.autoSendLimit.id,
  status: schema.autoSendLimit.status,
  campaignId: schema.autoSendLimit.campaignId,
  campaignVersion: schema.autoSendLimit.campaignVersion,
  templateHash: schema.autoSendLimit.templateHash,
  listId: schema.autoSendLimit.listId,
  channelAccountId: schema.autoSendLimit.channelAccountId,
  maxPerDay: schema.autoSendLimit.maxPerDay,
  maxTotal: schema.autoSendLimit.maxTotal,
  maxCostMicros: schema.autoSendLimit.maxCostMicros,
  openedBy: schema.autoSendLimit.openedBy,
  expiresAt: schema.autoSendLimit.expiresAt,
  usedCount: schema.autoSendLimit.usedCount,
  createdAt: schema.autoSendLimit.createdAt,
};

export const AutoSendLimitOpenInput = z.object({
  /** Required: an auto-send limit covers one campaign's version and copy, never "any campaign". */
  campaignId: z.uuid(),
  campaignVersion: z.number().int().min(1).optional(),
  templateHash: z.string().min(1).optional(),
  listId: z.uuid().optional(),
  channelAccountId: z.uuid().optional(),
  maxPerDay: z.number().int().min(1).optional(),
  maxTotal: z.number().int().min(1).optional(),
  maxCostMicros: z.number().int().min(0).optional(),
  expiresAt: z.coerce.date().optional(),
});
export const AutoSendLimitOpenOutput = z.object({ autoSendLimitId: z.string() });
export const AutoSendLimitCloseInput = z.object({ autoSendLimitId: z.string() });
export const AutoSendLimitCloseOutput = z.object({ autoSendLimitId: z.string(), status: z.literal('closed') });
export const AutoSendLimitListInput = z.object({ status: z.enum(['open', 'closed']).optional() });
export const AutoSendLimitListOutput = z.object({ autoSendLimits: z.array(AutoSendLimitView) });

/**
 * Standing authority: opening or widening an auto-send limit approves outbound ahead of
 * time, so it needs a person signed in to the web app. No key, OAuth client or chat approval grants it,
 * whatever the workspace allows for deciding single tickets. Closing one only takes authority away.
 */
export function assertStandingAuthority(principal: Principal): void {
  if (principal.kind === 'user' && principal.via === 'web') return;
  throw new ZtrError('forbidden', 'an assistant cannot open an auto-send limit', {
    hint: 'nobody opens one by hand: submit the launch for approval, and the approved launch makes its own',
  });
}

/** `auto_send_limits.open`, `auto_send_limits.close`, `auto_send_limits.list`: standing auto-approval for outbound. */
export function autoSendLimitActions(): ActionDef<any, any>[] {
  const open = defineAction({
    id: 'auto_send_limits.open',
    version: 1,
    title: 'Open auto-send limit',
    description:
      'Opens a standing auto-send limit for one campaign that auto-approves that campaign\'s steps (its current version and copy) within its limits. Refused for assistants, and no page of the web app has it: an approved launch makes its own.',
    input: AutoSendLimitOpenInput,
    output: AutoSendLimitOpenOutput,
    effects: ['admin'],
    permissions: ['policy:manage'],
    idempotent: false,
    async handler(ctx, input) {
      assertStandingAuthority(ctx.principal);
      const [campaign] = await ctx.tx
        .select({ version: schema.campaign.version })
        .from(schema.campaign)
        .where(eq(schema.campaign.id, input.campaignId))
        .limit(1);
      if (!campaign) throw new ZtrError('not_found', `campaign "${input.campaignId}" not found`);
      const campaignVersion = input.campaignVersion ?? campaign.version;
      // A sequencer launch passes its preview's auto-send limit hash; otherwise the auto-send limit binds the
      // campaign version's current step templates and its own limits (dispatch/limit-scope.ts).
      const templateHash =
        input.templateHash ??
        (
          await campaignLimitHash(ctx.tx, {
            campaignId: input.campaignId,
            campaignVersion,
            listId: input.listId ?? null,
            channelAccountId: input.channelAccountId ?? null,
            maxPerDay: input.maxPerDay ?? null,
            maxTotal: input.maxTotal ?? null,
          })
        ).hash;
      const [row] = await ctx.tx
        .insert(schema.autoSendLimit)
        .values({
          workspaceId: ctx.workspaceId,
          status: 'open',
          campaignId: input.campaignId,
          campaignVersion,
          templateHash,
          listId: input.listId ?? null,
          channelAccountId: input.channelAccountId ?? null,
          maxPerDay: input.maxPerDay ?? null,
          maxTotal: input.maxTotal ?? null,
          maxCostMicros: input.maxCostMicros ?? null,
          openedBy: ctx.principal.id,
          expiresAt: input.expiresAt ?? null,
        })
        .returning({ id: schema.autoSendLimit.id });
      await ctx.emit('auto_send_limit.opened', { autoSendLimitId: row!.id });
      return { autoSendLimitId: row!.id };
    },
  });

  const close = defineAction({
    id: 'auto_send_limits.close',
    version: 1,
    title: 'Close auto-send limit',
    description: 'Closes an auto-send limit; outbound it covered goes back to per-message approval.',
    input: AutoSendLimitCloseInput,
    output: AutoSendLimitCloseOutput,
    effects: ['write'],
    permissions: ['policy:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const notFound = () => new ZtrError('not_found', `auto-send limit "${input.autoSendLimitId}" not found`);
      if (!isUuid(input.autoSendLimitId)) throw notFound();
      const [row] = await ctx.tx
        .update(schema.autoSendLimit)
        .set({ status: 'closed' })
        .where(eq(schema.autoSendLimit.id, input.autoSendLimitId))
        .returning({ id: schema.autoSendLimit.id });
      if (!row) throw notFound();
      await ctx.emit('auto_send_limit.closed', { autoSendLimitId: row.id });
      return { autoSendLimitId: row.id, status: 'closed' as const };
    },
  });

  const list = defineAction({
    id: 'auto_send_limits.list',
    version: 1,
    title: 'List auto-send limits',
    description: 'Lists auto-send limits with their limits and used counts, newest first.',
    input: AutoSendLimitListInput,
    output: AutoSendLimitListOutput,
    effects: ['read'],
    permissions: [],
    idempotent: true,
    async handler(ctx, input) {
      const t = schema.autoSendLimit;
      const rows = await ctx.tx
        .select(viewColumns)
        .from(t)
        .where(input.status ? eq(t.status, input.status) : undefined)
        .orderBy(desc(t.createdAt));
      return { autoSendLimits: rows };
    },
  });

  return [open, close, list];
}
