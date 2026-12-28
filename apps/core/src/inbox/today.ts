// Today: what needs a human right now, as items with an id, a title, why it
// matters and the actions that resolve it.
import { and, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { schema, type Tx } from '@ztr/db';
import { wizardChecklist } from '../wizard/steps/prepare.js';

export interface TodayAction {
  label: string;
  actionId: string;
  input: Record<string, unknown>;
}
export interface TodayItem {
  id: string;
  title: string;
  why: string;
  actions: TodayAction[];
  /** Since when it has been waiting (ISO): the ticket, the latest message or the held send. Absent for health and setup. */
  since?: string;
}
export interface Today {
  approvals: TodayItem[];
  replies: TodayItem[];
  reviews: TodayItem[];
  held: TodayItem[];
  health: TodayItem[];
  setup: TodayItem[];
}

const LIMIT = 50;
/** Classifications that are not a person waiting for an answer. */
const NOT_A_REPLY = ['bounce_hard', 'bounce_soft', 'out_of_office', 'unsubscribe', 'not_related', 'negative'];

export async function buildToday(tx: Tx, now: Date, opts: { replyLimit?: number } = {}): Promise<Today> {
  const a = schema.approval;
  const pending = await tx
    .select()
    .from(a)
    .where(and(eq(a.status, 'pending'), or(isNull(a.expiresAt), gt(a.expiresAt, now))))
    .orderBy(desc(a.createdAt))
    .limit(LIMIT);
  const approvals: TodayItem[] = pending.map((p) => {
    const preview = (p.preview ?? {}) as { subject?: string | null; title?: unknown };
    if (p.kind !== 'dispatch') {
      // An agent-proposed action is reviewed on the Approvals page (input, scope, samples), never
      // approved in one click from a list.
      const title = typeof preview.title === 'string' && preview.title ? preview.title : (p.actionId ?? 'An action');
      return {
        id: `approval:${p.id}`,
        title,
        why: `Proposed by ${p.requestedBy}; review what it will do on the Approvals page. Nothing happens until someone decides.`,
        actions: [],
        since: p.createdAt.toISOString(),
      };
    }
    return {
      id: `approval:${p.id}`,
      title: `Send "${preview.subject ?? 'message'}"`,
      why: `Requested by ${p.requestedBy}; nothing happens until someone decides.`,
      actions: [
        { label: 'Approve', actionId: 'approvals.decide', input: { approvalId: p.id, decision: 'approve' } },
        { label: 'Reject', actionId: 'approvals.decide', input: { approvalId: p.id, decision: 'reject' } },
      ],
      since: p.createdAt.toISOString(),
    };
  });

  // Conversations whose latest message is an inbound human reply nobody has answered. Review
  // "latest message is an inbound reply" is decided in SQL before the limit, so an
  // older unanswered reply is never pushed out by newer conversations whose last message is ours
  // (a running campaign keeps hundreds of threads open with fresh activity).
  // "Last" is our ingest order (`created_at`), not the sender's Date header (`received_at`): that
  // header has second precision and is sender-controlled, so a reply dated within the same second
  // as (or, with clock skew, before) our outbound row would sort first and drop off Today. The
  // Date header only breaks a tie within one ingest transaction; it stays the displayed time.
  // A full tie happens when a sequencer sync threads the sent copy and the reply to it in one
  // transaction with the event's one timestamp: the reply is then the later message.
  const c = schema.conversation;
  const m = schema.message;
  const waiting = await tx.execute<{ id: string; subject: string | null; last_subject: string | null; classification: string | null; since: Date | string }>(sql`
    select ${c.id} as id, ${c.subject} as subject, lm.subject as last_subject, lm.classification as classification,
           coalesce(${c.lastMessageAt}, ${c.createdAt}) as since
    from ${c}
    join lateral (
      select ${m.direction} as direction, ${m.classification} as classification, ${m.subject} as subject
      from ${m}
      where ${m.conversationId} = ${c.id}
      order by ${m.createdAt} desc, coalesce(${m.receivedAt}, ${m.createdAt}) desc, (${m.direction} = 'in') desc
      limit 1
    ) lm on true
    where ${c.status} = 'open' and ${c.needsReview} = false and lm.direction = 'in'
      and (lm.classification is null or lm.classification not in (${sql.join(NOT_A_REPLY.map((x) => sql`${x}`), sql`, `)}))
    order by coalesce(${c.lastMessageAt}, ${c.createdAt}) desc, ${c.id} desc
    limit ${opts.replyLimit ?? LIMIT}`);
  const replies: TodayItem[] = waiting.rows.map((conv) => ({
    id: `reply:${conv.id}`,
    title: `Reply to "${conv.subject ?? conv.last_subject ?? '(no subject)'}"`,
    why: conv.classification === 'positive' ? 'A positive reply is waiting for an answer.' : 'A reply is waiting for an answer.',
    actions: [
      { label: 'Open conversation', actionId: 'inbox.conversations.get', input: { conversationId: conv.id } },
      { label: 'Close', actionId: 'inbox.conversations.close', input: { conversationId: conv.id } },
    ],
    since: new Date(conv.since).toISOString(),
  }));

  const reviewRows = await tx
    .select()
    .from(schema.conversation)
    .where(eq(schema.conversation.needsReview, true))
    .orderBy(desc(schema.conversation.createdAt))
    .limit(LIMIT);
  const reviews: TodayItem[] = reviewRows.map((r) => ({
    id: `review:${r.id}`,
    title: `Is this a reply? "${r.subject ?? '(no subject)'}"`,
    why: 'The message could not be matched to a thread with certainty; the person\'s outreach is paused until you decide.',
    actions: [
      { label: 'It is a reply', actionId: 'inbox.conversations.resolve_review', input: { conversationId: r.id, decision: 'is_reply' } },
      { label: 'Not related', actionId: 'inbox.conversations.resolve_review', input: { conversationId: r.id, decision: 'not_related' } },
    ],
    since: (r.lastMessageAt ?? r.createdAt).toISOString(),
  }));

  const heldRows = await tx
    .select()
    .from(schema.dispatch)
    .where(eq(schema.dispatch.state, 'held_review'))
    .orderBy(desc(schema.dispatch.createdAt))
    .limit(LIMIT);
  const held: TodayItem[] = heldRows.map((h) => ({
    id: `held:${h.id}`,
    title: `Held message "${(h.rendered as { subject?: string } | null)?.subject ?? h.id}"`,
    why: h.holdReason ?? 'The outcome of this send is unknown; check the mailbox before retrying.',
    actions: [
      { label: 'Mark as sent', actionId: 'dispatch.resolve_held', input: { dispatchId: h.id, decision: 'mark_sent' } },
      { label: 'Retry', actionId: 'dispatch.resolve_held', input: { dispatchId: h.id, decision: 'retry' } },
      { label: 'Cancel', actionId: 'dispatch.resolve_held', input: { dispatchId: h.id, decision: 'cancel' } },
    ],
    since: h.createdAt.toISOString(),
  }));

  const accounts = await tx.select().from(schema.channelAccount);
  const smtpSendOf = (x: (typeof accounts)[number]) => (x.health as { smtpSend?: string } | null)?.smtpSend;
  const health: TodayItem[] = accounts
    .filter(
      (x) =>
        x.status === 'disconnected' ||
        x.status === 'needs_reauth' ||
        smtpSendOf(x) === 'unreachable' ||
        smtpSendOf(x) === 'not_configured',
    )
    .map((x) =>
      x.status === 'needs_reauth'
        ? {
            // The OAuth grant (Gmail, Microsoft 365) expired or was revoked: only a human can sign in again.
            id: `mailbox:${x.id}`,
            title: `Mailbox ${x.address} needs to be reconnected`,
            why: `Its ${x.kind === 'microsoft' ? 'Microsoft' : 'Google'} sign-in expired or was revoked. Sending and reply detection are stopped until you reconnect it.`,
            actions: [
              {
                label: 'Reconnect',
                actionId: 'mailboxes.oauth_start',
                input: x.kind === 'microsoft' ? { provider: 'microsoft', address: x.address } : { provider: 'google' },
              },
            ],
          }
        : x.status === 'disconnected'
        ? {
            id: `mailbox:${x.id}`,
            title: `Mailbox ${x.address} is disconnected`,
            why: 'Sending and reply detection are stopped for this mailbox until it is checked again.',
            actions: [{ label: 'Check connection', actionId: 'mailboxes.check', input: { id: x.id } }],
          }
        : smtpSendOf(x) === 'not_configured'
          ? {
              // Nothing is set up to send from this mailbox (no transport or no connection
              // settings): its sends failed at once instead of retrying.
              id: `mailbox:${x.id}`,
              title: 'No sending account is connected',
              why: `Messages from ${x.address} cannot be sent until a mailbox is connected with its server settings; they failed instead of waiting.`,
              actions: [
                { label: 'Connect mailbox', actionId: 'mailboxes.connect', input: {} },
                { label: 'Check connection', actionId: 'mailboxes.check', input: { id: x.id } },
              ],
            }
          : {
              id: `mailbox:${x.id}`,
              title: `Mailbox ${x.address} cannot reach its mail server`,
              why: 'Approved messages are waiting and retry with backoff for up to 24 hours. Sending resumes when the server answers.',
              actions: [{ label: 'Check connection', actionId: 'mailboxes.check', input: { id: x.id } }],
            },
    );

  const setup: TodayItem[] = [];
  if (!accounts.some((x) => x.status === 'active' || x.status === 'paused')) {
    setup.push({
      id: 'setup:mailbox',
      title: 'Connect a mailbox',
      why: 'Nothing can be sent or received until a mailbox is connected.',
      actions: [{ label: 'Connect mailbox', actionId: 'mailboxes.connect', input: {} }],
    });
  }
  // The checklist the setup wizard leaves behind, without repeating an item above.
  for (const item of await wizardChecklist(tx)) if (!setup.some((s) => s.id === item.id)) setup.push(item);
  return { approvals, replies, reviews, held, health, setup };
}
