import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef, type ProviderCtx } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { resolveEntityId } from '../people/people.js';

export const CallbackTaskCreateInput = z
  .object({
    personId: z.string().uuid(),
    /** ISO 8601; defaults to 09:00 UTC on the next working day (Monday to Friday). */
    dueAt: z.string().datetime({ offset: true }).optional(),
    note: z.string().max(1000).optional(),
  })
  .strict();
/** The router builds each provider's context itself; the first argument callers pass is ignored. */
const ROUTED = {} as ProviderCtx;

export const CallbackTaskCreateOutput = z.object({ taskId: z.string() });

/** 09:00 UTC on the next working day after `now` (a Friday or weekend moves to Monday). */
export function nextWorkingDay(now: Date): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 9));
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
  return d;
}

async function livePersonId(tx: Tx, id: string): Promise<string> {
  const resolved = await resolveEntityId(tx, 'person', id);
  const [row] = await tx.select({ id: schema.person.id }).from(schema.person).where(eq(schema.person.id, resolved)).limit(1);
  if (!row) throw new ZtrError('not_found', `person "${id}" not found`);
  return row.id;
}

/**
 * `tasks.callback.create` (write): queues a "call back" task for a person through the active
 * `task.queue@1` provider (for example the LinkedIn outreach tool's manual task list). Core never
 * imports a tool: the router picks the provider, and with none active the call fails `unavailable`.
 * Queuing a task sends nothing and costs nothing.
 */
export function taskActions(): ActionDef<any, any>[] {
  return [
    defineAction({
      id: 'tasks.callback.create',
      version: 1,
      title: 'Create callback task',
      description:
        'Adds a task to call a person back to the task list of the active task.queue@1 provider. dueAt defaults to 09:00 UTC on the next working day. Fails unavailable when no task provider is active. Sends nothing.',
      input: CallbackTaskCreateInput,
      output: CallbackTaskCreateOutput,
      effects: ['write'],
      permissions: ['people:write'],
      idempotent: false,
      async handler(ctx, input) {
        const personId = await livePersonId(ctx.tx, input.personId);
        const dueAt = input.dueAt ? new Date(input.dueAt).toISOString() : nextWorkingDay(ctx.now()).toISOString();
        const queue = await ctx.capability('task.queue@1');
        const { taskId } = await queue.enqueue(ROUTED, {
          personId,
          kind: 'callback',
          dueAt,
          ...(input.note !== undefined && input.note !== '' ? { note: input.note } : {}),
        });
        return { taskId };
      },
    }),
  ];
}
