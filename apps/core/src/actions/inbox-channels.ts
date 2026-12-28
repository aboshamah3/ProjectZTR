import { asc } from 'drizzle-orm';
import { z } from 'zod';
import { InboxChannel, defineAction, type ActionCtx, type ActionDef } from '@ztr/sdk';
import { schema } from '@ztr/db';
import { executeAction, type ExecuteDeps } from '../registry/execute.js';
import { readInstalledManifest, toolDir, toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';
import { showsInUi } from '../tools/ui-manifest.js';

export const InboxChannelsListInput = z.object({}).strict();

/**
 * One Inbox tab. Email is core's own channel (`toolId: null`, its actions are core `inbox.*` whose
 * shapes the web adapts to `InboxThread`/`InboxMessage`); every other row is a tool's declared
 * channel with that tool's id, name and install state. `needsReply` counts the first page of the
 * channel's `threads` action with `status: 'needs_reply'` (the web shows "20+" above 20).
 */
export const InboxChannelView = InboxChannel.extend({
  channel: z.enum(['email', ...InboxChannel.shape.channel.options]),
  toolId: z.string().nullable(),
  toolName: z.string().nullable(),
  state: z.string(),
  needsReply: z.number().int().nonnegative(),
});
export type InboxChannelView = z.infer<typeof InboxChannelView>;
export const InboxChannelsListOutput = z.object({ channels: z.array(InboxChannelView) });

const EMAIL = {
  id: 'email',
  title: 'Email',
  channel: 'email',
  readOnly: false,
  actions: { threads: 'inbox.conversations.list', messages: 'inbox.conversations.get', reply: 'inbox.reply.draft' },
} as const;

/** `inbox.channels.list` (read). Core reads installed manifests from disk; it never imports a tool. */
export function inboxChannelActions(deps: ExecuteDeps & { modules?: ToolRuntime }): ActionDef<any, any>[] {
  const rt = (): ToolRuntime => deps.modules ?? toolRuntimeFromEnv();

  /**
   * Runs a read action through the executor in a savepoint, so its permission and tool-state checks
   * apply and a failure (provider down, missing permission) leaves this transaction usable.
   * Anything but a read action is never run from here; a failure yields null.
   */
  async function readSafely<O>(ctx: ActionCtx, id: string, input: unknown): Promise<O | null> {
    const def = deps.registry.get(id);
    if (!def || !def.effects.every((e) => e === 'read')) return null;
    try {
      return (await ctx.tx.transaction((sp) => executeAction(deps, id, input, ctx.principal, { tx: sp, nested: true }))) as O;
    } catch {
      return null;
    }
  }

  async function emailNeedsReply(ctx: ActionCtx): Promise<number> {
    const out = await readSafely<{ conversations: { lastDirection: 'in' | 'out' | null }[] }>(ctx, EMAIL.actions.threads, {
      status: 'open',
    });
    return out ? out.conversations.filter((c) => c.lastDirection === 'in').length : 0;
  }

  return [
    defineAction({
      id: 'inbox.channels.list',
      version: 1,
      title: 'List inbox channels',
      description:
        'Every channel conversations arrive on: email first (core, toolId null), then every inbox channel of the installed tools, in install order, each with the tool id, tool name, state and needsReply (threads waiting for an answer on the first page). A channel whose tool is not active (for example needs_key) is listed with needsReply 0 and does not work until the tool is connected; a channel whose threads cannot be read also shows 0. Tools a person paused are left out.',
      input: InboxChannelsListInput,
      output: InboxChannelsListOutput,
      effects: ['read'],
      permissions: [],
      idempotent: true,
      async handler(ctx) {
        const channels: InboxChannelView[] = [
          { ...EMAIL, actions: { ...EMAIL.actions }, toolId: null, toolName: null, state: 'active', needsReply: await emailNeedsReply(ctx) },
        ];
        const t = schema.toolInstall;
        const rows = await ctx.tx.select().from(t).orderBy(asc(t.createdAt), asc(t.toolId));
        for (const row of rows) {
          if (!showsInUi(row)) continue;
          const manifest = await readInstalledManifest(toolDir(rt(), row.toolId, row.version)).catch(() => null);
          if (!manifest?.inbox) continue;
          for (const channel of manifest.inbox.channels) {
            let needsReply = 0;
            if (row.state === 'active') {
              const out = await readSafely<{ threads?: unknown }>(ctx, channel.actions.threads, { status: 'needs_reply' });
              needsReply = Array.isArray(out?.threads) ? out.threads.length : 0;
            }
            channels.push({ ...channel, toolId: row.toolId, toolName: manifest.name, state: row.state, needsReply });
          }
        }
        return { channels };
      },
    }),
  ];
}
