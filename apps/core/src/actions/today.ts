import { z } from 'zod';
import { defineAction, type ActionDef } from '@ztr/sdk';
import { buildToday } from '../inbox/today.js';

const Item = z.object({
  id: z.string(),
  title: z.string(),
  why: z.string(),
  actions: z.array(z.object({ label: z.string(), actionId: z.string(), input: z.record(z.string(), z.unknown()) })),
  /** Since when it has been waiting (ISO), for oldest-first ordering; absent for health and setup items. */
  since: z.string().optional(),
});
export const TodayGetInput = z.object({});
export const TodayGetOutput = z.object({
  approvals: z.array(Item),
  replies: z.array(Item),
  reviews: z.array(Item),
  held: z.array(Item),
  health: z.array(Item),
  setup: z.array(Item),
});

export function todayActions(): ActionDef<any, any>[] {
  return [
    defineAction({
      id: 'today.get',
      version: 1,
      title: 'What needs a person now',
      description:
        'What needs a human now: pending approvals, unanswered replies, threads to review, held messages, mailbox health and setup steps. Each item has an id, a title, why it matters and the actions that resolve it.',
      input: TodayGetInput,
      output: TodayGetOutput,
      effects: ['read'],
      permissions: [],
      idempotent: true,
      mcp: 'pinned',
      handler: (ctx) => buildToday(ctx.tx, ctx.now()),
    }),
  ];
}
