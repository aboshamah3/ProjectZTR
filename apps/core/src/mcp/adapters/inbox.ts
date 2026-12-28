// `inbox`: every inbox channel behind one tool. `channels` is `inbox.channels.list`; `threads`,
// `messages` and `reply` with { channel } run that channel's own action (`actions.threads` /
// `.messages` / `.reply`); for email those are `inbox.conversations.list`, `.get` and
// `inbox.reply.draft`, and the adapter maps `threadId` to `conversationId` and `body` to `text`.
// `threads` without a channel merges the first page of every active channel, newest first; an
// inactive channel is listed with why and not queried. `link` and `unlink` with { channel } run the
// channel's `actions.linkPerson` / `.unlinkPerson` (Telegram, WhatsApp; email has none: a mail
// thread follows its address). `resolve_review`, `close`, `edit_draft` and `draft_status` are channel-free
// core actions (a held email match; a drafted message waiting for approval, of any channel).
import { ZtrError } from '@ztr/sdk';
import type { Adapter, AdapterCtx, Operation } from '../tools-workflow.js';

const LIST = 'inbox.channels.list';

export const INBOX_OPERATIONS: Record<string, Operation> = {
  channels: { action: LIST, summary: 'Every channel (email first) with its state and how many threads wait for an answer.' },
  threads: { action: LIST, summary: 'Threads: { channel?, status?, cursor? }. Without a channel: the first page of every active channel, newest first; a channel with more has nextCursor in channels: pass it as cursor, with that channel.' },
  messages: { action: LIST, summary: 'One thread\'s messages: { channel, threadId }.' },
  reply: { action: LIST, summary: 'Answer a thread: { channel, threadId, body }. This SENDS the message, unless the approval mode is ask_every: show the person the exact text and get a yes first.' },
  link: { action: LIST, summary: 'Link a thread to a contact: { channel, threadId, personId } (Telegram, WhatsApp).' },
  unlink: { action: LIST, summary: 'Unlink a thread from its contact: { channel, threadId }.' },
  resolve_review: {
    action: 'inbox.conversations.resolve_review',
    summary: 'Decide an email that could not be matched to a thread with certainty: { conversationId, decision: "is_reply" | "not_related" }.',
  },
  close: { action: 'inbox.conversations.close', summary: 'Close an email thread that needs no answer from here (answered somewhere else, or nothing left to say): { conversationId }. A new message opens it again.' },
  edit_draft: { action: 'dispatch.edit_draft', summary: 'Change a drafted message before it is approved: { dispatchId, ... }.' },
  draft_status: { action: 'dispatch.get', summary: 'A drafted message and its state (waiting, sent, failed): { dispatchId }.' },
};

/** Operations that run one core action whatever the channel. */
const CHANNEL_FREE = new Set(['resolve_review', 'close', 'edit_draft', 'draft_status']);

interface ChannelRow {
  id: string;
  channel: string;
  state: string;
  readOnly: boolean;
  actions: { threads: string; messages: string; reply?: string; linkPerson?: string; unlinkPerson?: string };
}

async function listChannels(ctx: AdapterCtx): Promise<ChannelRow[]> {
  const out = (await ctx.run(LIST, {})) as { channels?: ChannelRow[] };
  return out.channels ?? [];
}

const isEmail = (c: ChannelRow) => c.id === 'email';

/** Email's actions take a conversation id and `text`; tool channels take `threadId` and `body`. */
function emailInput(input: Record<string, unknown>): Record<string, unknown> {
  const { threadId, body, ...rest } = input;
  const out: Record<string, unknown> = { ...rest };
  if (threadId !== undefined && out.conversationId === undefined) out.conversationId = threadId;
  if (body !== undefined && out.text === undefined) out.text = body;
  return out;
}

function inactive(c: ChannelRow): ZtrError {
  return new ZtrError('tool_inactive', `the ${c.id} channel is not active (state ${c.state}); connect its tool first`, {
    channel: c.id,
    state: c.state,
  });
}

function timeOf(v: unknown): number {
  const t = v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isNaN(t) ? 0 : t;
}

/** The rows of a channel's first page, each naming its channel. */
function rowsOf(c: ChannelRow, out: unknown): Array<Record<string, unknown>> {
  const o = (out ?? {}) as { threads?: unknown; conversations?: unknown };
  const rows = Array.isArray(o.threads) ? o.threads : Array.isArray(o.conversations) ? o.conversations : [];
  return rows.map((r) => ({ ...(r as Record<string, unknown>), channel: c.id }));
}

async function mergedThreads(ctx: AdapterCtx, input: Record<string, unknown>) {
  const channels = await listChannels(ctx);
  const threads: Array<Record<string, unknown>> = [];
  const seen: Array<{ channel: string; state: string; queried: boolean; nextCursor?: string; why?: string }> = [];
  for (const c of channels) {
    if (c.state !== 'active') {
      seen.push({ channel: c.id, state: c.state, queried: false, why: `not active (${c.state}): connect its tool first` });
      continue;
    }
    const filter = isEmail(c) ? emailInput({ ...input }) : { ...input };
    try {
      const page = await ctx.run(c.actions.threads, filter);
      threads.push(...rowsOf(c, page));
      const { nextCursor } = (page ?? {}) as { nextCursor?: unknown };
      seen.push({ channel: c.id, state: c.state, queried: true, ...(typeof nextCursor === 'string' ? { nextCursor } : {}) });
    } catch (err) {
      // Only the error code: provider text never reaches the result.
      const code = err instanceof ZtrError ? err.code : 'unavailable';
      seen.push({ channel: c.id, state: c.state, queried: false, why: `could not be read (${code})` });
    }
  }
  threads.sort((a, b) => timeOf(b.lastMessageAt) - timeOf(a.lastMessageAt));
  return { threads, channels: seen };
}

export const inboxAdapter: Adapter = async (ctx, operation, input) => {
  if (operation === 'channels') return { output: await ctx.run(LIST, {}), actionId: LIST };
  if (CHANNEL_FREE.has(operation)) {
    const actionId = INBOX_OPERATIONS[operation]!.action;
    return { output: await ctx.run(actionId, input), actionId, hintKey: actionId };
  }
  const { channel, ...rest } = input;
  if (operation === 'threads' && channel === undefined) return { output: await mergedThreads(ctx, rest), actionId: 'inbox.threads' };
  if (typeof channel !== 'string') {
    throw new ZtrError('invalid_input', `inbox ${operation} needs { channel }: see inbox { operation: "channels" }`, { fields: ['channel'] });
  }
  // A channel is named by its inbox id ("calls") or its channel ("voice").
  const all = await listChannels(ctx);
  const c = all.find((x) => x.id === channel) ?? all.find((x) => x.channel === channel) ?? null;
  if (!c) throw new ZtrError('not_found', `inbox channel "${channel}" not found`);
  if (c.state !== 'active') throw inactive(c);
  const actionId =
    operation === 'threads'
      ? c.actions.threads
      : operation === 'messages'
        ? c.actions.messages
        : operation === 'link'
          ? c.actions.linkPerson
          : operation === 'unlink'
            ? c.actions.unlinkPerson
            : c.actions.reply;
  if (!actionId) {
    const what = operation === 'link' || operation === 'unlink' ? `no ${operation} (its threads follow the address)` : 'no reply';
    throw new ZtrError('invalid_input', `the ${c.id} channel has ${what}`, { fields: ['channel'] });
  }
  const args = isEmail(c) ? emailInput(rest) : rest;
  return { output: await ctx.run(actionId, args), actionId, hintKey: operation === 'reply' ? actionId : `inbox.${operation}` };
};
