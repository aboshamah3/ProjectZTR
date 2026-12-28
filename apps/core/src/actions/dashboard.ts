// The Dashboard read (UI revamp step 5): everything range-dependent in one call (`dashboard.get`),
// the latest-activity feed paged on its own (`dashboard.activity`). Both are core actions, so an
// existing workspace sees its numbers without the optional analytics tool; the metric definitions
// are in reporting/metrics.ts and docs/mcp.md ("The Dashboard read").
import { z } from 'zod';
import { eq, sql } from 'drizzle-orm';
import { defineAction, type ActionCtx, type ActionDef } from '@ztr/sdk';
import { schema } from '@ztr/db';
import { RANGE_PRESETS, resolveRange } from '../reporting/range.js';
import { BOOKED_EVENT, breakdown, totalsAndBuckets, wonValue, type Counts, type GroupRow } from '../reporting/metrics.js';
import { ACTIVITY_DAYS, activityPage } from '../reporting/activity.js';
import { DecisionsInput, DecisionsOutput, decisions } from '../reporting/decisions.js';
import type { ExecuteDeps } from '../registry/execute.js';
import type { ToolRuntime } from '../tools/install.js';

export { DecisionsInput as DashboardDecisionsInput, DecisionsOutput as DashboardDecisionsOutput };

const LocalDate = z.iso.date();

export const DashboardGetInput = z
  .object({
    /** Default 7d. Not with from/to. */
    range: z.enum(RANGE_PRESETS).optional(),
    /** Local dates in the workspace time zone, both included; together, at most 400 days. */
    from: LocalDate.optional(),
    to: LocalDate.optional(),
    breakdown: z
      .object({
        /** Only this grouping (paging one table); both when omitted. */
        by: z.enum(['campaign', 'source']).optional(),
        limit: z.number().int().min(1).max(50).default(5),
        offset: z.number().int().min(0).default(0),
      })
      .strict()
      .default({ limit: 5, offset: 0 }),
    /** First page of the activity feed; 0 leaves it out. */
    activityLimit: z.number().int().min(0).max(50).default(5),
  })
  .strict();

/** A number the Dashboard may show, or why it cannot. `value` is null exactly when `available` is false. */
const Metric = z.object({
  value: z.number().int().nullable(),
  available: z.boolean(),
  /** no_booking_tool: no booking tool installed and no booking ever recorded; forbidden: the caller lacks pipeline:read. */
  reason: z.enum(['no_booking_tool', 'forbidden']).nullable(),
});

const BucketCounts = z.object({
  start: LocalDate,
  end: LocalDate,
  partial: z.boolean(),
  contacted: z.number().int(),
  replied: z.number().int(),
  /** null when meetings are unavailable. */
  meetings: z.number().int().nullable(),
  /** null when wins are unavailable. */
  won: z.number().int().nullable(),
});

const GroupRowView = z.object({
  /** Campaign id or source key (a tool id, or csv / form / manual); null is Unassigned. */
  group: z.string().nullable(),
  label: z.string(),
  contacted: z.number().int(),
  replied: z.number().int(),
  meetings: z.number().int().nullable(),
  won: z.number().int().nullable(),
  sharedWithOtherRows: z.boolean(),
});

const BreakdownPage = z.object({
  rows: z.array(GroupRowView),
  /** Every row of this grouping, Unassigned included. */
  totalRows: z.number().int(),
  offset: z.number().int(),
  /** Some result is counted in more than one row (by campaign only). */
  anyShared: z.boolean(),
  rule: z.string(),
});

const ActivityItemView = z.object({
  id: z.string(),
  kind: z.enum(['reply', 'meeting', 'run', 'launch', 'messages_sent', 'import', 'deal_won', 'operator_key']),
  label: z.string(),
  at: z.string(),
  count: z.number().int(),
  person: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
  record: z
    .object({ type: z.enum(['conversation', 'booking', 'deal', 'run', 'launch', 'import', 'campaign']), id: z.string(), toolId: z.string().optional() })
    .nullable(),
  channel: z.string().optional(),
  state: z.string().optional(),
});

export const DashboardActivityOutput = z.object({
  items: z.array(ActivityItemView),
  /** Pass as offset for the next page; null at the end. */
  nextOffset: z.number().int().nullable(),
  /** How far back the feed reaches. */
  days: z.number().int(),
});

export const DashboardGetOutput = z.object({
  range: z.object({
    preset: z.enum([...RANGE_PRESETS, 'custom']),
    from: LocalDate,
    to: LocalDate,
    timezone: z.string(),
    granularity: z.enum(['day', 'week', 'month']),
    today: LocalDate,
  }),
  totals: z.object({
    contacted: Metric,
    replied: Metric,
    meetings: Metric,
    won: Metric,
    /** Won deals' value per currency, never summed across currencies; null when wins are unavailable. */
    wonValue: z
      .object({
        byCurrency: z.array(z.object({ currency: z.string().nullable(), cents: z.number().int(), deals: z.number().int() })),
        /** Won deals with no amount (not counted as zero). */
        withoutValue: z.number().int(),
      })
      .nullable(),
  }),
  buckets: z.array(BucketCounts),
  breakdown: z.object({ campaign: BreakdownPage.nullable(), source: BreakdownPage.nullable() }),
  activity: DashboardActivityOutput.nullable(),
  firstVisit: z.object({
    /** Someone in this workspace signed in an MCP client (an OAuth access token with mcp:tools was issued to a member). */
    assistantConnected: z.boolean(),
    /** The workspace has people, deals or any outcome event. */
    hasActivity: z.boolean(),
  }),
});

export const DashboardActivityInput = z
  .object({
    limit: z.number().int().min(1).max(50).default(10),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export const CAMPAIGN_RULE =
  'A contact belongs to the campaign that sent the message. A reply, meeting or win belongs to every campaign that had messaged the person before it; with none it is Unassigned. A result reached by several campaigns counts in each (sharedWithOtherRows).';
export const SOURCE_RULE = 'Everything about a person belongs to where the person came from (the tool, or csv, form or manual, of their first recorded data). Unknown: Unassigned.';

async function workspaceTimeZone(ctx: ActionCtx): Promise<string | null> {
  const [s] = await ctx.tx
    .select({ tz: schema.workspaceSettings.timezone })
    .from(schema.workspaceSettings)
    .where(eq(schema.workspaceSettings.workspaceId, ctx.workspaceId))
    .limit(1);
  return s?.tz ?? null;
}

/** Meetings are known when a booking tool is installed or a booking was ever recorded. */
async function meetingsKnown(ctx: ActionCtx): Promise<boolean> {
  const r = await ctx.tx.execute<{ ok: boolean }>(sql`
    select exists (select 1 from tool_install where workspace_id = ${ctx.workspaceId} and tool_id = 'booking')
        or exists (select 1 from event where workspace_id = ${ctx.workspaceId} and type = ${BOOKED_EVENT}) as ok`);
  return r.rows[0]?.ok === true;
}

/** `mcp:tools` is MCP_REQUIRED_SCOPES (mcp/auth.ts): a token without it cannot reach /mcp. */
async function firstVisit(ctx: ActionCtx): Promise<{ assistantConnected: boolean; hasActivity: boolean }> {
  const ws = ctx.workspaceId;
  const r = await ctx.tx.execute<{ assistant: boolean; activity: boolean }>(sql`
    select
      exists (
        select 1 from oauth_access_token t join member m on m.user_id = t.user_id
        where m.organization_id = ${ws} and 'mcp:tools' = any(t.scopes)
      ) as assistant,
      exists (select 1 from person where workspace_id = ${ws})
        or exists (select 1 from deal where workspace_id = ${ws})
        or exists (
          select 1 from event where workspace_id = ${ws}
            and type in ('dispatch.accepted', 'reply.received', 'whatsapp.message.received', 'telegram.message.received',
                         'booking.booked', 'deal.won', 'run.finished', 'import.completed')
        ) as activity`);
  return { assistantConnected: r.rows[0]?.assistant === true, hasActivity: r.rows[0]?.activity === true };
}

const metric = (value: number, available: boolean, reason: 'no_booking_tool' | 'forbidden' | null) =>
  available ? { value, available: true, reason: null } : { value: null, available: false, reason };

function page(rows: GroupRow[], limit: number, offset: number, meetings: boolean, deals: boolean, rule: string) {
  return {
    rows: rows.slice(offset, offset + limit).map((r) => ({ ...r, meetings: meetings ? r.meetings : null, won: deals ? r.won : null })),
    totalRows: rows.length,
    offset,
    anyShared: rows.some((r) => r.sharedWithOtherRows),
    rule,
  };
}

const accessOf = (ctx: ActionCtx) => ({ deals: ctx.principal.permissions.has('pipeline:read'), names: ctx.principal.permissions.has('people:read') });

export function dashboardActions(deps?: ExecuteDeps & { modules?: ToolRuntime }): ActionDef<any, any>[] {
  const decisionsAction = deps
    ? [
        defineAction({
          id: 'dashboard.decisions',
          version: 1,
          title: 'Needs your review',
          description:
            'Every decision waiting for a person, in one list, never limited to a date range: message and reply approvals (recipient, channel, sender, the reply being answered, the exact proposed copy, approval id, binding hash, expiry), paid searches and checks (provider, what it fetches, most records, maximum cost or no cost limit, one run), other approvals, unanswered replies, uncertain thread matches with who they may be from, meetings waiting for a deal, manual tasks due, held messages and connection problems that stop ongoing work. Urgent first (a person waiting, work stopped), then oldest first; paged (limit default 3, offset) with the total. Each item lists the existing actions this caller may run to resolve it. Reading never sends, spends or approves.',
          input: DecisionsInput,
          output: DecisionsOutput,
          effects: ['read'],
          permissions: [],
          idempotent: true,
          handler: (ctx, input) => decisions({ deps, tx: ctx.tx, principal: ctx.principal, now: ctx.now() }, input),
        }),
      ]
    : [];
  return [
    ...decisionsAction,
    defineAction({
      id: 'dashboard.get',
      version: 1,
      title: 'Dashboard',
      description:
        'Results for a date range in the workspace time zone (range 7d (default), 30d, 90d, 12m, or from/to local dates): distinct people contacted and who replied, meetings booked and deals won (with won value per currency), each over the whole range; the same per day, week or month for the charts, the current bucket marked partial; a breakdown by campaign and by source; the first page of latest activity; and whether an assistant was ever connected. A metric that cannot be known (no booking tool, no pipeline access) is unavailable, not zero. Pending decisions are not range-bound: read them with dashboard.decisions.',
      input: DashboardGetInput,
      output: DashboardGetOutput,
      effects: ['read'],
      permissions: ['journeys:read'],
      idempotent: true,
      async handler(ctx, input) {
        const ws = ctx.workspaceId;
        const r = resolveRange(input, ctx.now(), await workspaceTimeZone(ctx));
        const access = accessOf(ctx);
        const meetings = await meetingsKnown(ctx);
        const { totals, buckets } = await totalsAndBuckets(ctx.tx, ws, r);
        const value = access.deals ? await wonValue(ctx.tx, ws, r) : null;
        const want = (by: 'campaign' | 'source') => input.breakdown.by === undefined || input.breakdown.by === by;
        const zero: Counts = { contacted: 0, replied: 0, meetings: 0, won: 0 };
        const { limit, offset } = input.breakdown;
        return {
          range: { preset: r.preset, from: r.from, to: r.to, timezone: r.timezone, granularity: r.granularity, today: r.today },
          totals: {
            contacted: metric(totals.contacted, true, null),
            replied: metric(totals.replied, true, null),
            meetings: metric(totals.meetings, meetings, 'no_booking_tool'),
            won: metric(totals.won, access.deals, 'forbidden'),
            wonValue: value,
          },
          buckets: r.buckets.map((b) => {
            const c = buckets.get(b.start) ?? zero;
            return { ...b, contacted: c.contacted, replied: c.replied, meetings: meetings ? c.meetings : null, won: access.deals ? c.won : null };
          }),
          breakdown: {
            campaign: want('campaign') ? page(await breakdown(ctx.tx, ws, r, 'campaign'), limit, offset, meetings, access.deals, CAMPAIGN_RULE) : null,
            source: want('source') ? page(await breakdown(ctx.tx, ws, r, 'source'), limit, offset, meetings, access.deals, SOURCE_RULE) : null,
          },
          activity:
            input.activityLimit > 0
              ? { ...(await activityPage(ctx.tx, ws, { now: ctx.now(), timezone: r.timezone, limit: input.activityLimit, offset: 0, access })), days: ACTIVITY_DAYS }
              : null,
          firstVisit: await firstVisit(ctx),
        };
      },
    }),
    defineAction({
      id: 'dashboard.activity',
      version: 1,
      title: 'Latest activity',
      description: `Real outcomes of the last ${ACTIVITY_DAYS} days, newest first, paged with limit/offset: replies, meetings booked, finished searches and other runs (failed or stopped ones say so), finished launches, imports, deals won, messages sent grouped per day and campaign, and a notice when an operator key was created on the server. Each item has a stable id, a business-language label and the person or record it is about when there is one. Nothing queued or waiting is listed.`,
      input: DashboardActivityInput,
      output: DashboardActivityOutput,
      effects: ['read'],
      permissions: ['journeys:read'],
      idempotent: true,
      async handler(ctx, input) {
        const timezone = resolveRange({}, ctx.now(), await workspaceTimeZone(ctx)).timezone;
        const p = await activityPage(ctx.tx, ctx.workspaceId, { now: ctx.now(), timezone, limit: input.limit, offset: input.offset, access: accessOf(ctx) });
        return { ...p, days: ACTIVITY_DAYS };
      },
    }),
  ];
}
