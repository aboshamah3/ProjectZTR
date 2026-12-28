// `system.next`: the one next step for a goal, and what happened since this
// principal's last call. A free read: the state comes from read-only selectors (next/selectors.ts),
// the decision from a pure resolver (next/resolve.ts). `since` lists events of a fixed set of
// types with static titles (never a payload, a reply or provider text) above the principal's
// cursor; the cursor moves forward on its own committed connection, never back.
import { and, asc, desc, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { schema, withWorkspace, type Db } from '@ztr/db';
import type { ExecuteDeps } from '../registry/execute.js';
import { toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';
import { GOALS, PLAN_MAX, SKIPPABLE_STEPS, maySkip } from '../next/candidates.js';
import { resolve } from '../next/resolve.js';
import { loadSalesState } from '../next/selectors.js';
import { wizardCtx } from '../wizard/engine.js';

/** What `since` reports, each with a fixed title. Types later tasks add are matched by name already. */
export const SINCE_TITLES: Record<string, string> = {
  'reply.received': 'A reply arrived by email',
  'telegram.message.received': 'A Telegram message arrived',
  'whatsapp.message.received': 'A WhatsApp message arrived',
  'campaign_launch.finished': 'A launch finished',
  'campaign_launch.paused': 'A launch was paused',
  'budget.exhausted': 'The spending limit was reached',
  'tool.paused': 'A tool was paused',
  'mailbox.disconnected': 'A mailbox was disconnected',
  'mailbox.needs_reauth': 'A mailbox needs a new sign-in',
  'run.finished': 'A run finished',
};
export const SINCE_TYPES: readonly string[] = Object.keys(SINCE_TITLES);

/** At most this many `since` entries per call (the newest). */
export const SINCE_MAX = 20;
/** Without a cursor (the first call), events of this many days back are shown. */
const FIRST_CALL_DAYS = 7;

export const SystemNextInput = z.object({ goal: z.enum(GOALS).optional() }).strict();

const CallView = z.object({ tool: z.string(), arguments: z.record(z.string(), z.unknown()) });
const StepView = z.object({
  id: z.string(),
  title: z.string(),
  why: z.string(),
  call: CallView.nullable(),
  human: z.object({ reason: z.string(), where: z.enum(['chat', 'secure_link', 'provider_signin', 'web_app']) }).nullable(),
  cost: z.object({ maxMicros: z.number(), currency: z.literal('USD'), basis: z.string() }).passthrough().nullable(),
  plain: z.string().optional(),
  ask: z.string().optional(),
  fill: z.array(z.string()).optional(),
  repeat: z.boolean().optional(),
  needs: z.object({ price: z.string(), account: z.string().nullable(), signupUrl: z.string().nullable() }).optional(),
  withoutIt: z.string().optional(),
  skip: CallView.optional(),
});
export const SystemNextOutput = z.object({
  goal: z.enum(GOALS),
  state: z.enum(['needs_input', 'needs_connection', 'ready', 'waiting_approval', 'running', 'blocked', 'idle']),
  step: StepView.nullable(),
  plan: z.array(z.object({ text: z.string(), state: z.enum(['done', 'now', 'later']) })).max(PLAN_MAX).optional(),
  alsoWaiting: z.array(z.object({ id: z.string(), title: z.string() })),
  since: z.array(z.object({ type: z.string(), title: z.string(), at: z.string() })),
});

/** `step` is a step id as `system.next` returned it. */
export const SystemNextSkipInput = z.object({ step: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/) }).strict();
/** Every step put aside so far. */
export const SystemNextSkipOutput = z.object({ skipped: z.array(z.string()) });

/** Epoch microseconds of `occurred_at`, the cursor's unit. */
const MICROS = sql<string>`(extract(epoch from ${schema.event.occurredAt}) * 1000000)::bigint::text`;

/** Moves the principal's cursor to `cursor` unless it is already further; commits on its own. */
export async function advanceCursor(db: Db, workspaceId: string, principalId: string, cursor: number): Promise<void> {
  await withWorkspace(db, workspaceId, (tx) =>
    tx.execute(sql`
      insert into ${schema.nextSeen} (workspace_id, principal_id, event_cursor, updated_at)
      values (${workspaceId}, ${principalId}, ${cursor}, now())
      on conflict (workspace_id, principal_id)
      do update set event_cursor = greatest(${schema.nextSeen}.event_cursor, excluded.event_cursor), updated_at = now()`),
  );
}

export function nextActions(deps: ExecuteDeps & { modules?: ToolRuntime }): ActionDef<any, any>[] {
  const rt = (): ToolRuntime => deps.modules ?? toolRuntimeFromEnv();
  return [
    defineAction({
      id: 'system.next',
      version: 1,
      title: 'What to do next',
      description:
        'The one next step, free to call. Call it first and again after every step: say its plain text, ask its one question (ask), wait for the answer, then make its call. When human.where is secure_link or provider_signin, make the call FIRST: it returns the link that the person opens. ' +
        'Input { goal? } with goal setup, find_prospects, launch_campaign, handle_replies or review_deals; without a goal it picks: a problem, a pending approval, waiting replies, then the way to the first customers (describe the product, a first message, people, how to send, a first small campaign). ' +
        'Output { goal, state, step: { id, title, why, plain, ask, call: { tool, arguments } | null, fill, repeat, needs, withoutIt, skip, human: { reason, where } | null, cost } | null, plan, alsoWaiting, since }. state is needs_input, needs_connection, ready, waiting_approval, running, blocked or idle. ' +
        'call is the exact MCP tool call (flat { operation, ...input }); fill names the paths in it that still hold a <placeholder> for the answer (a call with one left is refused); repeat means one call per answer. ' +
        'skip is the call that puts the step aside when the person says no; withoutIt says what still works then. human is what only the person can do (answer in the chat, enter a key through a link, sign in, decide in the web app). plan is at most five lines to show the person, each done, now or later. ' +
        'since lists what happened after your last next call (replies, finished launches and runs, the spending limit reached, paused tools, mailbox problems), at most 20. Call next again after each step.',
      input: SystemNextInput,
      output: SystemNextOutput,
      effects: ['read'],
      permissions: [],
      idempotent: true,
      mcp: 'pinned',
      async handler(ctx, input) {
        const now = ctx.now();
        const state = await loadSalesState(ctx.tx, rt(), ctx.principal, now);
        const decided = resolve(state, input.goal);

        const e = schema.event;
        const ns = schema.nextSeen;
        const [seen] = await ctx.tx
          .select({ cursor: sql<string>`${ns.eventCursor}::text` })
          .from(ns)
          .where(sql`${ns.principalId} = ${ctx.principal.id}`)
          .limit(1);
        const floor = seen ? sql`${MICROS}::bigint > ${seen.cursor}::bigint` : gt(e.occurredAt, new Date(now.getTime() - FIRST_CALL_DAYS * 86_400_000));
        const rows = await ctx.tx
          .select({ type: e.type, at: e.occurredAt, micros: MICROS })
          .from(e)
          .where(and(inArray(e.type, [...SINCE_TYPES]), floor))
          .orderBy(desc(e.occurredAt), asc(e.id))
          .limit(SINCE_MAX);
        rows.reverse();
        const since = rows.map((r) => ({ type: r.type, title: SINCE_TITLES[r.type] ?? r.type, at: r.at.toISOString() }));
        const newest = rows.reduce((m, r) => Math.max(m, Number(r.micros)), 0);
        if (newest > 0) await advanceCursor(deps.db, ctx.workspaceId, ctx.principal.id, newest);

        return { ...decided, since };
      },
    }),
    defineAction({
      id: 'system.next.skip',
      version: 1,
      title: 'Put a next step aside',
      description:
        'Puts one step of system.next aside: { step } with the step id it returned. next then moves on and does not suggest that step again. Problems, approvals and work under way cannot be put aside, except one failed run. Returns every step put aside so far. Nothing is installed, sent or deleted, and the work itself can still be done at any time.',
      input: SystemNextSkipInput,
      output: SystemNextSkipOutput,
      effects: ['write'],
      permissions: ['system:manage'],
      idempotent: true,
      async handler(ctx, input) {
        if (!maySkip(input.step)) {
          throw new ZtrError('invalid_input', `"${input.step}" is not a step that can be put aside`, { fields: ['step'], steps: [...SKIPPABLE_STEPS] });
        }
        // The row exists, then is locked: two skips at once both count.
        const t = schema.workspaceSettings;
        await ctx.tx.insert(t).values({ workspaceId: ctx.workspaceId }).onConflictDoNothing({ target: t.workspaceId });
        await ctx.tx.select({ id: t.workspaceId }).from(t).limit(1).for('update');
        const wizard = wizardCtx(ctx);
        const skipped = [...new Set([...((await wizard.state()).nextSkipped ?? []), input.step])];
        await wizard.patch({ nextSkipped: skipped });
        return { skipped };
      },
    }),
  ];
}
