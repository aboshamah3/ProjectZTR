import { z } from 'zod';
import { defineAction, type ActionDef } from '@ztr/sdk';
import { eq } from 'drizzle-orm';
import { closeConversation, draftReply, getConversation, listConversations, resolveReview, type ToolNameOf } from '../inbox/inbox.js';
import { ZtrError, type ActionCtx } from '@ztr/sdk';
import { schema, type Db, type Tx } from '@ztr/db';
import { readInstalledManifest, toolDir, toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';
import { draftMessage } from '../ai/draft.js';
import { registerDispatchTicketSpend } from '../registry/approval.js';
import { personAliases } from '../permission/ledger.js';

const DISPATCH_STATES_VIEW = schema.DISPATCH_STATES;

const Status = z.enum(['open', 'closed']);

export const ConversationView = z.object({
  id: z.string(),
  personId: z.string().nullable(),
  personName: z.string().nullable(),
  channelAccountId: z.string().nullable(),
  subject: z.string().nullable(),
  status: Status,
  needsReview: z.boolean(),
  lastMessageAt: z.date().nullable(),
  lastDirection: z.enum(['in', 'out']).nullable(),
  lastClassification: z.string().nullable(),
  /** Whether a reply can be drafted here; otherwise the reason to show instead of a reply box. */
  canReply: z.union([z.object({ ok: z.literal(true) }), z.object({ ok: z.literal(false), reason: z.string() })]),
  /** Mailboxes a reply may go out from: the thread's own, else (a provider delivered it) every active one. */
  replyFrom: z.array(z.object({ id: z.string(), address: z.string() })),
});
export const ConversationListInput = z.object({
  status: Status.optional(),
  needsReview: z.boolean().optional(),
  classification: z.string().min(1).max(50).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});
export const ConversationListOutput = z.object({ conversations: z.array(ConversationView), nextCursor: z.string().nullable() });
export const ConversationIdInput = z.object({ conversationId: z.string() });
export const ConversationGetOutput = ConversationView.extend({
  messages: z.array(
    z.object({
      id: z.string(),
      direction: z.enum(['in', 'out']),
      subject: z.string().nullable(),
      bodyText: z.string().nullable(),
      classification: z.string().nullable(),
      classifiedBy: z.enum(['rule', 'ai']).nullable(),
      dispatchId: z.string().nullable(),
      at: z.date(),
    }),
  ),
});
export const ConversationResolveInput = z.object({ conversationId: z.string(), decision: z.enum(['is_reply', 'not_related']) });
export const ConversationResolveOutput = z.object({
  conversationId: z.string(),
  decision: z.enum(['is_reply', 'not_related']),
  enrollmentsAffected: z.number(),
});
export const ConversationCloseOutput = z.object({ conversationId: z.string(), status: z.literal('closed') });
export const ReplyDraftInput = z.object({
  conversationId: z.string(),
  /** Required unless `useAi` is set. */
  text: z.string().min(1).max(200_000).optional(),
  /** Let the AI draft the reply from the offer, the person's permitted facts and the thread. */
  useAi: z.boolean().optional(),
  /**
   * The mailbox to answer from, for a thread a sequencing provider delivered (it has no mailbox of
   * its own); one of the conversation's `replyFrom`. A thread with its own mailbox answers from it.
   */
  mailboxId: z.string().optional(),
  /**
   * The person the caller means to answer: when given, the conversation's person
   * (after merges) must be this one, else `conflict` (reason `recipient_mismatch`) and nothing is drafted.
   */
  personId: z.string().optional(),
});
export const ReplyDraftOutput = z.object({
  conversationId: z.string(),
  dispatchId: z.string(),
  state: z.enum(DISPATCH_STATES_VIEW),
  /** The approval ticket a person decides before the reply is sent (null under an auto-send limit). */
  approvalId: z.string().nullable(),
  /** AI drafts only: what the draft was grounded in, and copy-lint advice. */
  groundedIn: z.array(z.string()).optional(),
  lint: z.array(z.object({ code: z.string(), message: z.string() })).optional(),
});

async function approvalOf(tx: Tx, dispatchId: string): Promise<string | null> {
  const [row] = await tx.select({ approvalId: schema.dispatch.approvalId }).from(schema.dispatch).where(eq(schema.dispatch.id, dispatchId));
  return row?.approvalId ?? null;
}

async function replyDraft(ctx: ActionCtx, input: z.output<typeof ReplyDraftInput>, deps: InboxActionDeps) {
  if (input.personId !== undefined) {
    const conv = await getConversation(ctx.tx, input.conversationId);
    const same = conv.personId !== null && (conv.personId === input.personId || (await personAliases(ctx.tx, conv.personId)).includes(input.personId));
    if (!same) {
      throw new ZtrError('conflict', 'this conversation is with someone else than the person this message is for; nothing was drafted', { reason: 'recipient_mismatch' });
    }
  }
  const enqueue = (_tx: unknown, queue: string, payload: object, o?: { startAfter?: Date; singletonKey?: string }) => ctx.enqueue(queue, payload, o);
  if (input.useAi) {
    const conv = await getConversation(ctx.tx, input.conversationId);
    if (!conv.personId) throw new ZtrError('conflict', 'this conversation has no person to reply to');
    // The AI path answers from the thread's own mailbox only; a provider-delivered thread is answered by hand.
    if (!conv.channelAccountId && input.mailboxId !== undefined) {
      throw new ZtrError('conflict', 'an AI draft needs a thread with its own mailbox; write this reply instead');
    }
    const r = await draftMessage(ctx.tx, {
      personId: conv.personId,
      conversationId: conv.id,
      principal: ctx.principal,
      now: ctx.now(),
      enqueue,
      ...(deps.db ? { usageDb: deps.db } : {}),
    });
    return {
      conversationId: conv.id,
      dispatchId: r.dispatchId,
      state: r.state,
      approvalId: await approvalOf(ctx.tx, r.dispatchId),
      groundedIn: r.groundedIn,
      lint: r.lint,
    };
  }
  if (!input.text) throw new ZtrError('invalid_input', 'text is required unless useAi is set', { fields: ['text'] });
  return draftReply(
    ctx.tx,
    { conversationId: input.conversationId, text: input.text, idempotencyKey: ctx.idempotencyKey, mailboxId: input.mailboxId },
    ctx.principal,
    { now: ctx.now(), enqueue },
  );
}

export interface InboxActionDeps {
  /** The app's db: an AI draft's model usage commits on it, outside the action's transaction. */
  db?: Db;
  /** Where installed tool files live (default: the process runtime). */
  modules?: ToolRuntime;
  /** Display name of an installed tool (default: its installed manifest's name). Tests pass their own. */
  toolName?: ToolNameOf;
}

/** The installed manifest's name of a tool; null when its files cannot be read (the caller shows the id). */
function installedToolName(tx: Tx, deps: InboxActionDeps): ToolNameOf {
  return async (toolId) => {
    const t = schema.toolInstall;
    const [row] = await tx.select({ version: t.version }).from(t).where(eq(t.toolId, toolId));
    if (!row) return null;
    try {
      const rt = deps.modules ?? toolRuntimeFromEnv();
      return (await readInstalledManifest(toolDir(rt, toolId, row.version))).name;
    } catch {
      return null;
    }
  };
}

/** `inbox.conversations.*` and `inbox.reply.draft`. */
export function inboxActions(deps: InboxActionDeps = {}): ActionDef<any, any>[] {
  const replyDraftAction = defineAction({
    id: 'inbox.reply.draft',
    version: 1,
    title: 'Draft a reply',
    description:
      'Answers in a conversation (purpose requested_reply). With text, an owner\'s assistant SENDS it with this call, unless the approval mode is ask_every: show the person the exact text and get a yes first. For everybody else, and in ask_every, it waits as a dispatch for an approval. useAi: true has the AI draft it (created by an AI run, so a human must approve). A thread a sequencing provider delivered has no mailbox of its own: pass mailboxId (one of the conversation\'s replyFrom) to answer from it. Returns state (approved: it goes out now; pending_approval: a person decides approvalId first).',
    input: ReplyDraftInput,
    output: ReplyDraftOutput,
    effects: ['write', 'spend'],
    permissions: ['messages:draft'],
    idempotent: false,
    handler: (ctx, input) => replyDraft(ctx, input, deps),
  });
  // The reply's dispatch ticket shows its cost (an AI draft's own cost included, already
  // spent, bounded by the per-run AI limit) and a person approves it once; no spend ticket first.
  registerDispatchTicketSpend(replyDraftAction);
  return [
    defineAction({
      id: 'inbox.conversations.list',
      version: 1,
      title: 'List conversations',
      description:
        'Lists email conversations, most recent first, with the latest message direction and classification, canReply (or the reason a reply is not possible) and replyFrom (the mailboxes that may answer). Filters: status, needsReview, classification. Cursor-paginated.',
      input: ConversationListInput,
      output: ConversationListOutput,
      effects: ['read'],
      permissions: ['messages:read'],
      idempotent: true,
      mcp: 'pinned',
      handler: (ctx, input) => listConversations(ctx.tx, input, deps.toolName ?? installedToolName(ctx.tx, deps)),
    }),
    defineAction({
      id: 'inbox.conversations.get',
      version: 1,
      title: 'Get conversation',
      description: 'Returns one conversation with its messages in order, each with direction, classification and who classified it (rule or ai), plus canReply and replyFrom.',
      input: ConversationIdInput,
      output: ConversationGetOutput,
      effects: ['read'],
      permissions: ['messages:read'],
      idempotent: true,
      handler: (ctx, input) => getConversation(ctx.tx, input.conversationId, deps.toolName ?? installedToolName(ctx.tx, deps)),
    }),
    replyDraftAction,
    defineAction({
      id: 'inbox.conversations.resolve_review',
      version: 1,
      title: 'Resolve a reply review',
      description:
        'Decides an uncertain thread match. is_reply ends the person\'s live enrollments; not_related resumes the ones paused for this thread.',
      input: ConversationResolveInput,
      output: ConversationResolveOutput,
      effects: ['write'],
      permissions: ['messages:draft'],
      idempotent: false,
      handler: (ctx, input) => resolveReview(ctx.tx, input, ctx.principal.id, ctx.now()),
    }),
    defineAction({
      id: 'inbox.conversations.close',
      version: 1,
      title: 'Close conversation',
      description: 'Marks a conversation closed.',
      input: ConversationIdInput,
      output: ConversationCloseOutput,
      effects: ['write'],
      permissions: ['messages:draft'],
      idempotent: true,
      handler: (ctx, input) => closeConversation(ctx.tx, input.conversationId, ctx.principal.id),
    }),
  ];
}
