import { z } from 'zod';
import { defineAction, type ActionDef } from '@ztr/sdk';
import { schema } from '@ztr/db';
import { remaining } from '../usage/reserve.js';
import { APPROVAL_MODES, RAISE_LIMITS_HINT, isWebSession, limitsColumns, limitsOf, loadLimits, loosenForbidden, loosens, settingsColumns } from '../usage/limits.js';

const Micros = z.number().int().min(0).max(1_000_000_000_000);

/** The spending limit: it counts money, not credits, and refuses only while `enabled` (UTC day and month, micro-USD). */
export const SpendingLimitView = z.object({ enabled: z.boolean(), perDayMicros: z.number(), perMonthMicros: z.number() });
export const LimitsView = z.object({
  approvalMode: z.enum(APPROVAL_MODES),
  chatApprovals: z.boolean(),
  spendingLimit: SpendingLimitView,
  maxRecipients: z.number(),
  /** What is left today (UTC day) and this month under the spending limit; null while it is off. */
  remaining: z.object({ dayMicros: z.number(), monthMicros: z.number() }).nullable(),
});
export const LimitsGetInput = z.object({});
export const LimitsUpdateInput = z
  .object({
    approvalMode: z.enum(APPROVAL_MODES).optional(),
    chatApprovals: z.boolean().optional(),
    spendingLimit: z.object({ enabled: z.boolean().optional(), perDayMicros: Micros.optional(), perMonthMicros: Micros.optional() }).strict().optional(),
    maxRecipients: z.number().int().min(0).max(100_000).optional(),
  })
  .strict();

/** `limits.get`, `limits.update`. */
export function limitsActions(): ActionDef<any, any>[] {
  const get = defineAction({
    id: 'limits.get',
    version: 1,
    title: 'Get limits',
    description:
      'The approval mode, chat approvals, the spending limit (a switch and an amount for the UTC day and the month, micro-USD; off, no paid call is stopped), the launch recipient limit, and what is left today and this month (null while the spending limit is off).',
    input: LimitsGetInput,
    output: LimitsView,
    effects: ['read'],
    permissions: [],
    idempotent: true,
    async handler(ctx) {
      return { ...(await loadLimits(ctx.tx)), remaining: await remaining(ctx.tx, ctx.now()) };
    },
  });

  const update = defineAction({
    id: 'limits.update',
    version: 1,
    title: 'Update limits',
    description:
      'Sets the approval mode, chat approvals, the spending limit ({ enabled, perDayMicros, perMonthMicros }, micro-USD) or the launch recipient limit. An assistant may switch the spending limit on, with any amounts, lower an amount or pick a stricter mode; switching it off, raising an amount or a looser mode needs a person in the web app (Settings, Sending & approvals).',
    input: LimitsUpdateInput,
    output: LimitsView,
    // `admin` only: never a ticket. A loosening change is refused, not queued for approval.
    effects: ['admin'],
    permissions: ['policy:manage'],
    idempotent: true,
    mcp: 'listed',
    async handler(ctx, next) {
      const t = schema.workspaceSettings;
      // One change at a time, each judged against what the one before stored: the row exists, then is locked.
      await ctx.tx.insert(t).values({ workspaceId: ctx.workspaceId }).onConflictDoNothing({ target: t.workspaceId });
      const [row] = await ctx.tx.select(settingsColumns).from(t).limit(1).for('update');
      if (!isWebSession(ctx.principal)) {
        const field = loosens(limitsOf(row), next);
        if (field) throw loosenForbidden(field, RAISE_LIMITS_HINT);
      }
      await ctx.tx.update(t).set({ ...limitsColumns(row, next), updatedAt: ctx.now() });
      const { spendingLimit, ...others } = next;
      const changed = [...Object.keys(others), ...Object.keys(spendingLimit ?? {}).map((k) => `spendingLimit.${k}`)];
      await ctx.emit('limits.updated', { changed, via: ctx.principal.via });
      return { ...(await loadLimits(ctx.tx)), remaining: await remaining(ctx.tx, ctx.now()) };
    },
  });

  return [get, update];
}
