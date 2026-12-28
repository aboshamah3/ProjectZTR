// `dashboard.decisions`: the Dashboard's "Needs your review" queue in one read (UI revamp, plan
// section 4 "Pending decisions"). Everything a collapsed row and its inline expansion show, merged
// and de-duplicated across pending approvals, unanswered replies, uncertain thread matches, held
// messages, meetings waiting for a deal, manual tasks due and connection problems that block work.
// Never filtered by a date range. Deciding still goes through the existing actions; each item lists
// the ones this caller may run (`actions`), so a screen shows only what the server will accept.
import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ActionDef, Principal } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { executeAction, type ExecuteDeps } from '../registry/execute.js';
import { authorize } from '../registry/authorize.js';
import { approvedMaxMicros, isHumanSession, isUuid } from '../registry/approval.js';
import { approvalSummary, usdAtMost } from '../registry/approval-summary.js';
import { isOwnerAssistant, loadLimits, mayApproveInChat } from '../usage/limits.js';
import { dispatchChannel } from '../dispatch/channel.js';
import { buildToday } from '../inbox/today.js';
import { loadIndex, type ToolRuntime } from '../tools/install.js';

// ---- wire types --------------------------------------------------------------------------------

export const DecisionsInput = z
  .object({
    limit: z.number().int().min(1).max(50).default(3),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

const ACTION_KEYS = [
  'approve',
  'reject',
  'edit',
  'open',
  'reply',
  'close',
  'is_reply',
  'not_related',
  'assign_deal',
  'done',
  'skip',
  'mark_sent',
  'retry',
  'cancel',
  'check',
  'reconnect',
] as const;

export const DecisionAction = z.object({
  key: z.enum(ACTION_KEYS),
  label: z.string(),
  /** The existing action that does it. */
  actionId: z.string(),
  /** Its input; the screen adds what the person chooses (edited copy, a deal id). */
  input: z.record(z.string(), z.unknown()),
  /** `approve_tool`: an owner assistant decides only through the MCP `approve` tool (with the bindingHash). */
  via: z.enum(['action', 'approve_tool']),
});

const PersonRef = z.object({
  id: z.string(),
  /** Null without people:read. */
  name: z.string().nullable(),
  company: z.string().nullable(),
  /** The address the message goes to or came from (email, phone, handle); null without people:read. */
  address: z.string().nullable(),
});

const Channel = z.enum(['email', 'whatsapp', 'telegram', 'voice', 'linkedin']);
const Iso = z.string();

const TicketFacts = {
  approvalId: z.string(),
  /** What `approvals.decide` (as `bindingHash`) and the MCP `approve` tool need; null when the caller may not see the ticket. */
  bindingHash: z.string().nullable(),
  expiresAt: Iso.nullable(),
  /** The caller may not see this ticket's content (not its requester, no approvals:decide): only its title. */
  redacted: z.boolean(),
  /**
   * The caller requested this ticket, so core refuses their decision ("the requester cannot decide
   * their own approval") and the item carries no approve or reject: someone else has to decide it.
   * (A person in the web app may still confirm a message they drafted themselves: false then.)
   */
  requestedByYou: z.boolean(),
};

const MessageApprovalDetail = z.object({
  kind: z.literal('message_approval'),
  ...TicketFacts,
  /** `dispatch`: a drafted message waiting for approval (editable); `action`: a reply proposed by a key, drafted only once approved. */
  source: z.enum(['dispatch', 'action']),
  dispatchId: z.string().nullable(),
  conversationId: z.string().nullable(),
  channel: Channel.nullable(),
  recipient: PersonRef.nullable(),
  sender: z.object({ address: z.string().nullable(), name: z.string().nullable(), toolId: z.string().nullable() }).nullable(),
  /** The inbound message this answers, when it answers one. */
  inReplyTo: z.object({ subject: z.string().nullable(), text: z.string().nullable(), receivedAt: Iso.nullable() }).nullable(),
  proposed: z.object({ subject: z.string().nullable(), text: z.string().nullable() }),
  /** The most it can cost (non-email channels); null when free or unknown. */
  maxMicros: z.number().nullable(),
});

const PaidApprovalDetail = z.object({
  kind: z.literal('paid_approval'),
  ...TicketFacts,
  actionId: z.string().nullable(),
  /** The action's own title, as the ticket stored it ("Start a search"). */
  actionTitle: z.string().nullable(),
  provider: z.object({ toolId: z.string().nullable(), providerId: z.string().nullable(), label: z.string().nullable() }),
  /** What the run fetches and why it costs what it does, in the tool's own words (the ticket's cost basis). */
  what: z.string().nullable(),
  /** Records or people at most, when the cost basis states it. */
  maxRecords: z.number().int().nullable(),
  currency: z.literal('USD'),
  /** Null when the ticket has no cost ceiling. */
  maxMicros: z.number().nullable(),
  /** False: no maximum cost; the screen asks for clarification instead of offering Approve. */
  costCeiling: z.boolean(),
  costNote: z.string().nullable(),
  /** One approval covers one run of the action with the stored input. */
  scope: z.literal('one_run'),
});

const ActionApprovalDetail = z.object({
  kind: z.literal('action_approval'),
  ...TicketFacts,
  actionId: z.string().nullable(),
  title: z.string(),
  /** A launch: how many people it sends to. */
  recipients: z.number().int().nullable(),
  maxMicros: z.number().nullable(),
  basis: z.string().nullable(),
  costNote: z.string().nullable(),
  /** A launch: who sends it ("email from a@x.com"), else null. */
  sender: z.string().nullable().optional(),
  /** A launch: the start of its first message, as one of the people gets it. Null for a reader who may not see contacts. */
  message: z.object({ subject: z.string().nullable(), text: z.string() }).nullable().optional(),
});

const ReplyDetail = z.object({
  kind: z.literal('reply'),
  conversationId: z.string(),
  person: PersonRef.nullable(),
  subject: z.string().nullable(),
  /** The latest inbound message; null without messages:read. */
  message: z.object({ text: z.string().nullable(), receivedAt: Iso.nullable(), positive: z.boolean() }).nullable(),
});

const UnmatchedReplyDetail = z.object({
  kind: z.literal('unmatched_reply'),
  conversationId: z.string(),
  subject: z.string().nullable(),
  message: z.object({ text: z.string().nullable(), receivedAt: Iso.nullable(), from: z.string().nullable() }).nullable(),
  /** Who it may be from. Resolving confirms or rejects the thread's own match; it does not pick another person. */
  candidates: z.array(z.object({ personId: z.string(), name: z.string().nullable(), why: z.string() })),
  /** Live outreach to the person paused until someone decides. */
  pausedEnrollments: z.number().int(),
});

const MeetingDetail = z.object({
  kind: z.literal('meeting_needs_deal'),
  bookingId: z.string(),
  startsAt: Iso,
  attendee: z.string().nullable(),
  candidates: z.array(z.object({ dealId: z.string(), title: z.string() })),
});

const HeldDetail = z.object({
  kind: z.literal('held_message'),
  dispatchId: z.string(),
  channel: Channel.nullable(),
  recipient: PersonRef.nullable(),
  subject: z.string().nullable(),
  text: z.string().nullable(),
  reason: z.string(),
});

const TaskDetail = z.object({
  kind: z.literal('manual_task'),
  taskId: z.string(),
  toolId: z.string(),
  /** invite, message, callback, …: the tool's task kind. */
  task: z.string(),
  person: PersonRef.nullable(),
  note: z.string().nullable(),
  dueAt: Iso,
});

const ConnectionDetail = z.object({
  kind: z.literal('blocking_connection'),
  target: z.discriminatedUnion('type', [
    z.object({ type: z.literal('mailbox'), mailboxId: z.string(), address: z.string() }),
    z.object({ type: z.literal('tool'), toolId: z.string(), providerId: z.string().nullable(), label: z.string() }),
  ]),
  problem: z.string(),
  /** The work it blocks, in plain words. Never empty. */
  affects: z.array(z.string()),
  /** Where its settings row is (Settings, Tools & keys). */
  settings: z.object({ toolId: z.string().nullable(), providerId: z.string().nullable(), mailboxId: z.string().nullable() }),
});

export const DecisionDetail = z.discriminatedUnion('kind', [
  MessageApprovalDetail,
  PaidApprovalDetail,
  ActionApprovalDetail,
  ReplyDetail,
  UnmatchedReplyDetail,
  MeetingDetail,
  HeldDetail,
  TaskDetail,
  ConnectionDetail,
]);

export const DecisionItem = z.object({
  /** Stable: approval:<id>, reply:<conversationId>, review:<conversationId>, held:<dispatchId>, meeting:<bookingId>, task:<taskId>, connection:mailbox:<id>, connection:tool:<toolId>[:<providerId>]. */
  id: z.string(),
  kind: z.enum([
    'message_approval',
    'paid_approval',
    'action_approval',
    'reply',
    'unmatched_reply',
    'meeting_needs_deal',
    'held_message',
    'manual_task',
    'blocking_connection',
  ]),
  /** A person waiting for an answer, or work that is stopped: listed first. */
  urgent: z.boolean(),
  title: z.string(),
  subtitle: z.string(),
  /** Since when it has been waiting (ISO). */
  since: Iso,
  actions: z.array(DecisionAction),
  detail: DecisionDetail,
});

export const DecisionsOutput = z.object({
  items: z.array(DecisionItem),
  /** Every pending decision, all pages. */
  total: z.number().int(),
  offset: z.number().int(),
  limit: z.number().int(),
  /** Pass as offset for the next page; null at the end. */
  nextOffset: z.number().int().nullable(),
});

export type DecisionsOut = z.infer<typeof DecisionsOutput>;
type Item = z.infer<typeof DecisionItem>;
type Action = z.infer<typeof DecisionAction>;
type Person = z.infer<typeof PersonRef>;

// ---- collection ----------------------------------------------------------------------------------

const CAP = 200;
const REPLY_OPERATION = /^reply:([0-9a-f-]{36}):/i;
const OPEN_DISPATCH = ['pending_approval', 'approved', 'sending', 'held_review'] as const;

type ApprovalRow = typeof schema.approval.$inferSelect;
type DispatchRow = typeof schema.dispatch.$inferSelect;

type Candidate =
  | { id: string; kind: 'approval'; urgent: boolean; since: Date; row: ApprovalRow; dispatch: DispatchRow | null; conversationId: string | null }
  | { id: string; kind: 'reply'; urgent: true; since: Date; conversationId: string }
  | { id: string; kind: 'review'; urgent: true; since: Date; conversationId: string }
  | { id: string; kind: 'held'; urgent: true; since: Date; dispatchId: string }
  | { id: string; kind: 'meeting'; urgent: false; since: Date; bookingId: string; attendee: string | null; deals: { dealId: string; title: string }[] }
  | { id: string; kind: 'task'; urgent: false; since: Date; task: TaskRowView }
  | { id: string; kind: 'connection'; urgent: true; since: Date; conn: Blocking };

interface TaskRowView {
  id: string;
  personId: string;
  personName: string | null;
  kind: string;
  dueAt: Date | string;
  note: string | null;
}

interface Blocking {
  target: { type: 'mailbox'; mailboxId: string; address: string; status: string; smtpSend: string | null } | { type: 'tool'; toolId: string; providerId: string | null };
  problem: string;
  affects: string[];
}

export interface DecisionsDeps {
  deps: ExecuteDeps & { modules?: ToolRuntime };
  tx: Tx;
  principal: Principal;
  now: Date;
}

/** Runs a tool's read for this caller in a savepoint; nothing when the tool is absent, inactive or refuses. */
async function toolRead<O>(d: DecisionsDeps, id: string, input: unknown): Promise<O | null> {
  if (!d.deps.registry.get(id)) return null;
  try {
    return await d.tx.transaction((sp) => executeAction(d.deps, id, input, d.principal, { tx: sp, nested: true }) as Promise<O>);
  } catch {
    return null;
  }
}

async function pendingApprovals(tx: Tx, now: Date) {
  const a = schema.approval;
  return tx
    .select()
    .from(a)
    .where(and(eq(a.status, 'pending'), or(isNull(a.expiresAt), gt(a.expiresAt, now))))
    .orderBy(asc(a.createdAt))
    .limit(CAP);
}

const isMailboxFailing = (m: { status: string; health: unknown }) => {
  const smtp = (m.health as { smtpSend?: string } | null)?.smtpSend;
  return m.status === 'disconnected' || m.status === 'needs_reauth' || smtp === 'unreachable' || smtp === 'not_configured';
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Connection problems that stop work now. A failing mailbox or tool that nothing uses is left out. */
async function blockingConnections(tx: Tx): Promise<{ id: string; since: Date; conn: Blocking }[]> {
  const out: { id: string; since: Date; conn: Blocking }[] = [];
  const launches = await tx
    .select({ id: schema.campaignLaunch.id, senders: schema.campaignLaunch.senders, campaign: schema.campaign.name })
    .from(schema.campaignLaunch)
    .innerJoin(schema.campaign, eq(schema.campaign.id, schema.campaignLaunch.campaignId))
    .where(inArray(schema.campaignLaunch.status, ['approved', 'running']));
  type S = { via?: string; toolId?: string; providerId?: string; accountIds?: unknown };
  const sendersOf = (l: (typeof launches)[number]) => (Array.isArray(l.senders) ? (l.senders as S[]) : []);

  const boxes = (await tx.select().from(schema.channelAccount)).filter(isMailboxFailing);
  for (const m of boxes) {
    const affects: string[] = [];
    const [n] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.dispatch)
      .where(and(eq(schema.dispatch.channelAccountId, m.id), inArray(schema.dispatch.state, [...OPEN_DISPATCH])));
    if ((n?.n ?? 0) > 0) affects.push(`${plural(n!.n, 'message', 'messages')} waiting to be sent from it`);
    for (const l of launches) {
      if (sendersOf(l).some((s) => s.via === 'mailbox' && Array.isArray(s.accountIds) && s.accountIds.includes(m.id))) affects.push(`Campaign "${l.campaign}" sends from it`);
    }
    if (affects.length === 0) continue;
    const smtp = (m.health as { smtpSend?: string } | null)?.smtpSend ?? null;
    const problem =
      m.status === 'needs_reauth'
        ? `Its ${m.kind === 'microsoft' ? 'Microsoft' : 'Google'} sign-in expired or was revoked`
        : m.status === 'disconnected'
          ? 'It is disconnected'
          : smtp === 'not_configured'
            ? 'It has no sending settings'
            : 'It cannot reach its mail server';
    out.push({ id: `connection:mailbox:${m.id}`, since: m.updatedAt, conn: { target: { type: 'mailbox', mailboxId: m.id, address: m.address, status: m.status, smtpSend: smtp }, problem, affects } });
  }

  const installs = await tx.select().from(schema.toolInstall);
  const conns = await tx.select().from(schema.toolConnection);
  for (const t of installs) {
    const mine = conns.filter((c) => c.toolId === t.toolId);
    const anyActive = mine.some((c) => c.state === 'active');
    const failedProviders = new Set(mine.filter((c) => c.state === 'failed').map((c) => c.providerId));
    const wholeTool = t.state === 'paused' || t.state === 'needs_key' || (!anyActive && failedProviders.size > 0);
    if (!wholeTool && failedProviders.size === 0) continue;
    // Per provider (a launch that names it) and for the whole tool (everything else that uses it).
    const byProvider = new Map<string | null, string[]>();
    const add = (p: string | null, what: string) => byProvider.set(p, [...(byProvider.get(p) ?? []), what]);
    for (const l of launches) {
      for (const s of sendersOf(l)) {
        if (s.via !== 'tool' || s.toolId !== t.toolId) continue;
        if (wholeTool) add(null, `Campaign "${l.campaign}" sends through it`);
        else if (s.providerId && failedProviders.has(s.providerId)) add(s.providerId, `Campaign "${l.campaign}" sends through it`);
      }
    }
    if (wholeTool) {
      const d = schema.dispatch;
      const [msgs] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(d)
        .where(
          or(
            and(sql`split_part(${d.provider}, ':', 2) = ${t.toolId}`, inArray(d.state, [...OPEN_DISPATCH])),
            and(eq(d.sequencerToolId, t.toolId), eq(d.state, 'delegated')),
          ),
        );
      if ((msgs?.n ?? 0) > 0) add(null, `${plural(msgs!.n, 'message', 'messages')} waiting to be sent through it`);
      const [jobs] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.toolJob)
        .where(and(eq(schema.toolJob.toolId, t.toolId), inArray(schema.toolJob.state, ['queued', 'running'])));
      if ((jobs?.n ?? 0) > 0) add(null, `${plural(jobs!.n, 'scheduled or running job', 'scheduled or running jobs')}`);
    }
    for (const [providerId, affects] of byProvider) {
      const c = providerId ? mine.find((x) => x.providerId === providerId) : undefined;
      const problem =
        t.state === 'needs_key'
          ? 'Its key is missing'
          : t.state === 'paused'
            ? (t.reason ? `It is paused: ${t.reason}` : 'It is paused')
            : (c?.lastMessage ?? mine.find((x) => x.state === 'failed')?.lastMessage ?? 'Its connection check failed');
      out.push({
        id: providerId ? `connection:tool:${t.toolId}:${providerId}` : `connection:tool:${t.toolId}`,
        since: c?.updatedAt ?? t.updatedAt,
        conn: { target: { type: 'tool', toolId: t.toolId, providerId: providerId ?? t.providerId ?? null }, problem, affects },
      });
    }
  }
  return out;
}

async function collect(d: DecisionsDeps): Promise<Candidate[]> {
  const { tx, now } = d;
  const out: Candidate[] = [];

  const approvals = await pendingApprovals(tx, now);
  const dispatchIds = approvals
    .map((a) => (a.kind === 'dispatch' ? (a.input as { dispatchId?: unknown } | null)?.dispatchId : undefined))
    .filter((x): x is string => typeof x === 'string' && isUuid(x));
  const dispatches = dispatchIds.length ? await tx.select().from(schema.dispatch).where(inArray(schema.dispatch.id, dispatchIds)) : [];
  const dispatchBy = new Map(dispatches.map((x) => [x.id, x]));
  for (const a of approvals) {
    const did = a.kind === 'dispatch' ? (a.input as { dispatchId?: unknown } | null)?.dispatchId : undefined;
    const dispatch = typeof did === 'string' ? (dispatchBy.get(did) ?? null) : null;
    // A dispatch ticket whose dispatch moved on (sent, cancelled, re-ticketed) waits for nothing.
    if (a.kind === 'dispatch' && (!dispatch || dispatch.approvalId !== a.id || dispatch.state !== 'pending_approval')) continue;
    const conv = dispatch
      ? (REPLY_OPERATION.exec(dispatch.operationId)?.[1] ?? null)
      : a.actionId === 'inbox.reply.draft'
        ? ((a.input as { conversationId?: unknown } | null)?.conversationId as string | undefined) ?? null
        : null;
    out.push({ id: `approval:${a.id}`, kind: 'approval', urgent: conv !== null, since: a.createdAt, row: a, dispatch, conversationId: typeof conv === 'string' ? conv : null });
  }

  const today = await buildToday(tx, now, { replyLimit: CAP });
  for (const r of today.replies) out.push({ id: r.id, kind: 'reply', urgent: true, since: new Date(r.since!), conversationId: r.id.slice('reply:'.length) });
  for (const r of today.reviews) out.push({ id: r.id, kind: 'review', urgent: true, since: new Date(r.since!), conversationId: r.id.slice('review:'.length) });
  for (const h of today.held) out.push({ id: h.id, kind: 'held', urgent: true, since: new Date(h.since!), dispatchId: h.id.slice('held:'.length) });

  const pending = await toolRead<{ rows: { bookingId: string; startsAt: Date | string; attendee: string; dealId: string; dealTitle: string }[] }>(d, 'booking.pending_deals', { limit: 50 });
  const meetings = new Map<string, Extract<Candidate, { kind: 'meeting' }>>();
  for (const r of pending?.rows ?? []) {
    const m = meetings.get(r.bookingId) ?? { id: `meeting:${r.bookingId}`, kind: 'meeting' as const, urgent: false as const, since: new Date(r.startsAt), bookingId: r.bookingId, attendee: r.attendee || null, deals: [] };
    m.deals.push({ dealId: r.dealId, title: r.dealTitle });
    meetings.set(r.bookingId, m);
  }
  out.push(...meetings.values());

  const tasks = await toolRead<{ items: TaskRowView[] }>(d, 'linkedin_outreach.tasks_due', { limit: 50 });
  for (const t of tasks?.items ?? []) out.push({ id: `task:${t.id}`, kind: 'task', urgent: false, since: new Date(t.dueAt), task: t });

  for (const c of await blockingConnections(tx)) out.push({ id: c.id, kind: 'connection', urgent: true, since: c.since, conn: c.conn });

  // De-duplicate: one row per thing waiting. A held message is the dispatch's current state, so it
  // replaces an approval of the same dispatch; a reply approval shows the reply it answers, so it
  // replaces that conversation's reply row.
  const held = new Set(out.filter((c) => c.kind === 'held').map((c) => (c as { dispatchId: string }).dispatchId));
  const answered = new Set(out.filter((c) => c.kind === 'approval' && c.conversationId).map((c) => (c as { conversationId: string }).conversationId));
  const seen = new Set<string>();
  return out.filter((c) => {
    if (seen.has(c.id)) return false;
    seen.add(c.id);
    if (c.kind === 'approval' && c.dispatch && held.has(c.dispatch.id)) return false;
    if (c.kind === 'reply' && answered.has(c.conversationId)) return false;
    return true;
  });
}

/** Urgent first (a person waiting, work stopped), then the oldest; the id breaks ties. */
export function orderDecisions<T extends { id: string; urgent: boolean; since: Date }>(xs: T[]): T[] {
  return [...xs].sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.since.getTime() - b.since.getTime() || a.id.localeCompare(b.id));
}

// ---- hydration (only the page) -------------------------------------------------------------------

interface Access {
  names: boolean;
  messages: boolean;
  decide: boolean;
}

async function people(tx: Tx, ids: string[], access: Access): Promise<Map<string, Person>> {
  const out = new Map<string, Person>();
  const uniq = [...new Set(ids.filter(isUuid))];
  if (!uniq.length) return out;
  if (!access.names) {
    for (const id of uniq) out.set(id, { id, name: null, company: null, address: null });
    return out;
  }
  const rows = await tx.execute<{ id: string; name: string | null; company: string | null; email: string | null }>(sql`
    select p.id, p.display_name as name,
      (select o.name from affiliation a join organization_record o on o.id = a.organization_id
        where a.person_id = p.id order by a.is_primary desc, a.ended_at is not null, a.created_at limit 1) as company,
      (select c.value_raw from contact_point c where c.person_id = p.id and c.kind = 'email' order by c.created_at limit 1) as email
    from person p where p.id in (${sql.join(uniq.map((id) => sql`${id}::uuid`), sql`, `)})`);
  for (const r of rows.rows) out.set(r.id, { id: r.id, name: r.name, company: r.company, address: r.email });
  return out;
}

async function latestInbound(tx: Tx, conversationIds: string[]) {
  const ids = [...new Set(conversationIds.filter(isUuid))];
  if (!ids.length) return new Map<string, { subject: string | null; text: string | null; receivedAt: Date | null; classification: string | null; from: string | null }>();
  const m = schema.message;
  const rows = await tx
    .selectDistinctOn([m.conversationId], { conversationId: m.conversationId, subject: m.subject, text: m.bodyText, receivedAt: m.receivedAt, createdAt: m.createdAt, classification: m.classification })
    .from(m)
    .where(and(inArray(m.conversationId, ids), eq(m.direction, 'in')))
    .orderBy(m.conversationId, desc(m.createdAt));
  const from = await tx
    .select({ conversationId: schema.participant.conversationId, value: schema.contactPoint.valueRaw })
    .from(schema.participant)
    .innerJoin(schema.contactPoint, eq(schema.contactPoint.id, schema.participant.contactPointId))
    .where(and(inArray(schema.participant.conversationId, ids), eq(schema.participant.role, 'from')));
  const fromBy = new Map(from.map((f) => [f.conversationId, f.value]));
  return new Map(rows.map((r) => [r.conversationId, { subject: r.subject, text: r.text, receivedAt: r.receivedAt ?? r.createdAt, classification: r.classification, from: fromBy.get(r.conversationId) ?? null }]));
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
/** A maximum of 0 (nothing that costs money) is no amount to agree to. */
const approveLabel = (maxMicros: number) => (maxMicros > 0 ? `Approve up to ${usdAtMost(maxMicros)}` : 'Approve');
const humanize = (id: string) => id.split(/[-_]/).map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w)).join(' ');

/** "up to 1,200 records", "Up to 50 people", "one record": the count the tool's own cost basis states. */
export function recordsFromBasis(basis: string | null): number | null {
  if (!basis) return null;
  if (/^one (record|person)\b/i.test(basis)) return 1;
  const m = /\bup to ([\d,]+) (records?|people|persons?|contacts?|emails?|results?)\b/i.exec(basis);
  return m ? Number(m[1]!.replace(/,/g, '')) : null;
}

const TASK_TITLE: Record<string, string> = { invite: 'Send a LinkedIn invite to', message: 'Send a LinkedIn message to', callback: 'Call back', follow_up: 'Follow up with' };

export async function decisions(d: DecisionsDeps, input: { limit: number; offset: number }): Promise<DecisionsOut> {
  const { tx, principal: p, deps } = d;
  const ordered = orderDecisions(await collect(d));
  const pageRows = ordered.slice(input.offset, input.offset + input.limit);
  const access: Access = { names: p.permissions.has('people:read'), messages: p.permissions.has('messages:read'), decide: p.permissions.has('approvals:decide') };

  const may = (actionId: string): boolean => {
    const def = deps.registry.get(actionId) as ActionDef<any, any> | undefined;
    if (!def) return false;
    try {
      authorize(def, p);
      return true;
    } catch {
      return false;
    }
  };
  const act = (key: Action['key'], label: string, actionId: string, input: Record<string, unknown>, via: Action['via'] = 'action'): Action => ({ key, label, actionId, input, via });
  const chatApprovals = isOwnerAssistant(p) && pageRows.some((c) => c.kind === 'approval') ? (await loadLimits(tx)).chatApprovals : false;
  /** The requester of a ticket may not decide it (mirrors assertDecisionAuthority). */
  const ownRequest = (row: ApprovalRow): boolean => {
    // The owner's assistant decides through the approve tool, where this rule does not apply.
    if (isOwnerAssistant(p)) return false;
    const ownDispatchInWeb = row.kind === 'dispatch' && p.kind === 'user' && p.via === 'web';
    return p.id === row.requestedBy && !ownDispatchInWeb;
  };
  /** How this caller may decide a ticket (mirrors assertDecisionAuthority), or null. */
  const decideVia = (row: ApprovalRow): Action['via'] | null => {
    if (!may('approvals.decide')) return null;
    if (isOwnerAssistant(p)) return chatApprovals && mayApproveInChat(p) ? 'approve_tool' : null;
    if (ownRequest(row)) return null;
    return p.kind === 'user' ? 'action' : null;
  };

  // Batch lookups for the page.
  const personIds: string[] = [];
  const convIds: string[] = [];
  const heldIds: string[] = [];
  for (const c of pageRows) {
    if (c.kind === 'approval') {
      if (c.dispatch?.personId) personIds.push(c.dispatch.personId);
      if (c.conversationId) convIds.push(c.conversationId);
    }
    if (c.kind === 'reply' || c.kind === 'review') convIds.push(c.conversationId);
    if (c.kind === 'held') heldIds.push(c.dispatchId);
    if (c.kind === 'task') personIds.push(c.task.personId);
  }
  const convs = convIds.length ? await tx.select().from(schema.conversation).where(inArray(schema.conversation.id, [...new Set(convIds.filter(isUuid))])) : [];
  const convBy = new Map(convs.map((c) => [c.id, c]));
  for (const c of convs) if (c.personId) personIds.push(c.personId);
  const helds = heldIds.length ? await tx.select().from(schema.dispatch).where(inArray(schema.dispatch.id, heldIds.filter(isUuid))) : [];
  const heldBy = new Map(helds.map((h) => [h.id, h]));
  for (const h of helds) if (h.personId) personIds.push(h.personId);
  const peopleBy = await people(tx, personIds, access);
  const inbound = await latestInbound(tx, convIds);
  const accountIds = [...new Set([...pageRows.flatMap((c) => (c.kind === 'approval' && c.dispatch?.channelAccountId ? [c.dispatch.channelAccountId] : [])), ...convs.flatMap((c) => (c.channelAccountId ? [c.channelAccountId] : []))])];
  const accounts = accountIds.length ? await tx.select().from(schema.channelAccount).where(inArray(schema.channelAccount.id, accountIds)) : [];
  const accountBy = new Map(accounts.map((a) => [a.id, a]));
  const cpIds = [...new Set([...pageRows.flatMap((c) => (c.kind === 'approval' && c.dispatch?.contactPointId ? [c.dispatch.contactPointId] : [])), ...helds.flatMap((h) => (h.contactPointId ? [h.contactPointId] : []))])];
  const cps = access.names && cpIds.length ? await tx.select({ id: schema.contactPoint.id, value: schema.contactPoint.valueRaw }).from(schema.contactPoint).where(inArray(schema.contactPoint.id, cpIds)) : [];
  const cpBy = new Map(cps.map((c) => [c.id, c.value]));

  let labels: { tools: Map<string, { name: string; providers: Map<string, string> }> } | null = null;
  const toolLabels = async () => {
    if (labels) return labels;
    labels = { tools: new Map() };
    if (deps.modules) {
      try {
        const { index } = await loadIndex(deps.modules);
        for (const t of index.tools) labels.tools.set(t.id, { name: t.name, providers: new Map(t.providers.map((x) => [x.id, x.name])) });
      } catch {
        // Labels fall back to the ids.
      }
    }
    return labels;
  };
  const toolName = async (toolId: string) => (await toolLabels()).tools.get(toolId)?.name ?? humanize(toolId);
  const providerName = async (toolId: string, providerId: string) => (await toolLabels()).tools.get(toolId)?.providers.get(providerId) ?? humanize(providerId);

  const who = (x: Person | null | undefined) => x?.name ?? (access.names ? 'someone' : 'a contact');
  const withCompany = (x: Person | null | undefined, rest: string[]) => [x?.company ?? null, ...rest].filter((s): s is string => !!s).join(' · ');

  const items: Item[] = [];
  for (const c of pageRows) {
    const base = { id: c.id, urgent: c.urgent, since: c.since.toISOString() };
    if (c.kind === 'approval') {
      const row = c.row;
      const preview = (row.preview ?? {}) as Record<string, unknown>;
      const sees = p.id === row.requestedBy || access.decide;
      const facts = { approvalId: row.id, bindingHash: sees ? row.bindingHash : null, expiresAt: iso(row.expiresAt), redacted: !sees, requestedByYou: ownRequest(row) };
      const via = decideVia(row);
      const effects = (deps.registry.get(row.actionId ?? '')?.effects ?? (Array.isArray(preview.effects) ? preview.effects : [])) as string[];
      const decideInput = (decision: 'approve' | 'reject') => ({ approvalId: row.id, decision, ...(sees ? { bindingHash: row.bindingHash } : {}) });
      const isMessage = row.kind === 'dispatch' || row.actionId === 'inbox.reply.draft';
      if (isMessage) {
        const dsp = c.dispatch;
        const conv = c.conversationId ? convBy.get(c.conversationId) : undefined;
        const personId = dsp?.personId ?? conv?.personId ?? null;
        const person = personId ? (peopleBy.get(personId) ?? null) : null;
        const recipient = person ? { ...person, address: dsp?.contactPointId ? (cpBy.get(dsp.contactPointId) ?? person.address) : person.address } : null;
        const channel = dsp ? dispatchChannel(dsp.provider) : 'email';
        const accountId = dsp?.channelAccountId ?? conv?.channelAccountId ?? null;
        const acc = accountId ? accountBy.get(accountId) : undefined;
        const toolId = dsp && channel && channel !== 'email' ? dsp.provider.slice(dsp.provider.indexOf(':') + 1) : null;
        const rendered = (dsp?.rendered ?? null) as { subject?: string | null; text?: string } | null;
        const proposedText = dsp ? (rendered?.text ?? null) : typeof (row.input as { text?: unknown } | null)?.text === 'string' ? ((row.input as { text: string }).text) : null;
        const proposedSubject = dsp ? (rendered?.subject ?? (typeof preview.subject === 'string' ? preview.subject : null)) : (conv?.subject ? `Re: ${conv.subject.replace(/^re:\s*/i, '')}` : null);
        const inb = c.conversationId ? inbound.get(c.conversationId) : undefined;
        const actions: Action[] = [];
        if (dsp && may('dispatch.edit_draft')) actions.push(act('edit', 'Edit', 'dispatch.edit_draft', { dispatchId: dsp.id }));
        if (via) {
          actions.push(act('approve', 'Approve & send', 'approvals.decide', decideInput('approve'), via));
          actions.push(act('reject', 'Decline', 'approvals.decide', decideInput('reject'), via));
        }
        const answering = c.conversationId !== null;
        items.push({
          ...base,
          kind: 'message_approval',
          title: sees ? `${answering ? 'Reply to' : 'Message to'} ${who(person)}` : (typeof preview.title === 'string' ? preview.title : 'A message waits for approval'),
          subtitle: sees ? withCompany(person, [channel ? humanize(channel) : null, proposedSubject].filter((s): s is string => !!s)) : 'Waiting for someone who may approve it',
          actions,
          detail: {
            kind: 'message_approval',
            ...facts,
            source: dsp ? 'dispatch' : 'action',
            dispatchId: dsp?.id ?? null,
            conversationId: c.conversationId,
            channel: sees ? (channel ?? null) : null,
            recipient: sees ? recipient : null,
            sender: sees && (acc || toolId) ? { address: acc?.address ?? null, name: acc?.displayName ?? null, toolId } : null,
            inReplyTo: sees && inb && access.messages ? { subject: inb.subject, text: inb.text, receivedAt: iso(inb.receivedAt) } : null,
            proposed: sees ? { subject: proposedSubject, text: proposedText } : { subject: null, text: null },
            maxMicros: sees ? (approvedMaxMicros(row.preview) ?? null) : null,
          },
        });
        continue;
      }
      const summary = await approvalSummary(tx, { kind: row.kind, actionId: row.actionId, input: row.input, preview: row.preview });
      const cost = preview.cost as { maxMicros?: number; basis?: string } | null | undefined;
      const maxMicros = approvedMaxMicros(row.preview) ?? null;
      if (effects.includes('spend') && row.actionId !== 'campaigns.launches.submit') {
        const def = deps.registry.get(row.actionId ?? '');
        const toolId = def?.toolId ?? null;
        const providerId = typeof (row.input as { providerId?: unknown } | null)?.providerId === 'string' ? ((row.input as { providerId: string }).providerId) : null;
        let installProvider: string | null = null;
        if (toolId && !providerId) {
          const [ti] = await tx.select({ providerId: schema.toolInstall.providerId }).from(schema.toolInstall).where(eq(schema.toolInstall.toolId, toolId)).limit(1);
          installProvider = ti?.providerId ?? null;
        }
        const prov = providerId ?? installProvider;
        const label = toolId ? (prov ? `${await toolName(toolId)} (${await providerName(toolId, prov)})` : await toolName(toolId)) : null;
        const basis = typeof cost?.basis === 'string' ? cost.basis : null;
        const ceiling = maxMicros !== null;
        const actions: Action[] = [];
        // A paid request with no estimate has no maximum; a person (web or CLI) may approve
        // it, and only a spending limit that is on can stop it. An assistant in chat still may not
        // (registry/approval.ts refuses it), so it is not offered to one.
        const uncapped = !ceiling && isHumanSession(p);
        const limited = !ceiling && (await loadLimits(tx)).spendingLimit.enabled;
        if (via && ceiling) actions.push(act('approve', approveLabel(maxMicros!), 'approvals.decide', decideInput('approve'), via));
        else if (via && uncapped) actions.push(act('approve', limited ? 'Approve within your spending limit' : 'Approve with no maximum cost', 'approvals.decide', decideInput('approve'), via));
        if (via) actions.push(act('reject', 'Decline', 'approvals.decide', decideInput('reject'), via));
        items.push({
          ...base,
          kind: 'paid_approval',
          title: summary.title,
          subtitle: sees ? [label, ceiling ? (maxMicros! > 0 ? `up to ${usdAtMost(maxMicros!)}` : 'costs no money') : limited ? 'No maximum cost: only your spending limit stops it' : 'No maximum cost, and no spending limit is on'].filter((s): s is string => !!s).join(' · ') : 'Waiting for someone who may approve it',
          actions,
          detail: {
            kind: 'paid_approval',
            ...facts,
            actionId: row.actionId,
            actionTitle: typeof preview.title === 'string' ? preview.title : null,
            provider: { toolId, providerId: sees ? prov : null, label },
            what: sees ? basis : null,
            maxRecords: sees ? recordsFromBasis(basis) : null,
            currency: 'USD',
            maxMicros: sees ? maxMicros : null,
            costCeiling: ceiling,
            costNote: sees ? (summary.costNote ?? null) : null,
            scope: 'one_run',
          },
        });
        continue;
      }
      // A permission ticket's summary names a person and the evidence: only for a reader who may see both. A ticket
      // that loosens a rule names nobody, and neither does the name of a campaign.
      const title = sees && (access.names || summary.change || summary.launch) ? summary.title : typeof preview.title === 'string' ? preview.title : (row.actionId ?? 'Run an action');
      const actions: Action[] = [];
      if (via && !(effects.includes('spend') && maxMicros === null)) actions.push(act('approve', maxMicros !== null ? approveLabel(maxMicros) : 'Approve', 'approvals.decide', decideInput('approve'), via));
      if (via) actions.push(act('reject', 'Decline', 'approvals.decide', decideInput('reject'), via));
      items.push({
        ...base,
        kind: 'action_approval',
        title,
        subtitle: sees
          ? [sees && access.names ? (summary.launch?.message?.subject ?? null) : null, summary.recipients !== undefined ? plural(summary.recipients, 'recipient', 'recipients') : null, maxMicros !== null && maxMicros > 0 ? `up to ${usdAtMost(maxMicros)}` : null].filter((s): s is string => !!s).join(' · ') || 'Waiting for your decision'
          : 'Waiting for someone who may approve it',
        actions,
        detail: {
          kind: 'action_approval',
          ...facts,
          actionId: row.actionId,
          title,
          recipients: sees ? (summary.recipients ?? null) : null,
          // A launch's reviewed maximum when its ticket carries none (the approval card shows it).
          maxMicros: sees ? (maxMicros ?? summary.maxMicros) : null,
          basis: sees ? summary.basis : null,
          costNote: sees ? (summary.costNote ?? null) : null,
          sender: sees ? (summary.sender ?? null) : null,
          ...(summary.launch ? { message: sees && access.names ? summary.launch.message : null } : {}),
        },
      });
      continue;
    }
    if (c.kind === 'reply') {
      const conv = convBy.get(c.conversationId);
      const person = conv?.personId ? (peopleBy.get(conv.personId) ?? null) : null;
      const inb = inbound.get(c.conversationId);
      const actions: Action[] = [];
      if (may('inbox.conversations.get')) actions.push(act('open', 'Open conversation', 'inbox.conversations.get', { conversationId: c.conversationId }));
      if (may('inbox.reply.draft')) actions.push(act('reply', 'Reply', 'inbox.reply.draft', { conversationId: c.conversationId }));
      if (may('inbox.conversations.close')) actions.push(act('close', 'Close', 'inbox.conversations.close', { conversationId: c.conversationId }));
      items.push({
        ...base,
        kind: 'reply',
        title: `Reply from ${who(person)}`,
        subtitle: withCompany(person, access.messages && conv?.subject ? [conv.subject] : ['Waiting for an answer']),
        actions,
        detail: {
          kind: 'reply',
          conversationId: c.conversationId,
          person,
          subject: access.messages ? (conv?.subject ?? inb?.subject ?? null) : null,
          message: access.messages && inb ? { text: inb.text, receivedAt: iso(inb.receivedAt), positive: inb.classification === 'positive' } : null,
        },
      });
      continue;
    }
    if (c.kind === 'review') {
      const conv = convBy.get(c.conversationId);
      const person = conv?.personId ? (peopleBy.get(conv.personId) ?? null) : null;
      const inb = inbound.get(c.conversationId);
      let paused = 0;
      if (conv?.personId) {
        const [n] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(schema.enrollment)
          .where(and(eq(schema.enrollment.personId, conv.personId), eq(schema.enrollment.state, 'paused'), eq(schema.enrollment.pausedReason, 'uncertain_thread')));
        paused = n?.n ?? 0;
      }
      const actions: Action[] = [];
      if (may('inbox.conversations.resolve_review')) {
        actions.push(act('is_reply', 'It is a reply', 'inbox.conversations.resolve_review', { conversationId: c.conversationId, decision: 'is_reply' }));
        actions.push(act('not_related', 'Not related', 'inbox.conversations.resolve_review', { conversationId: c.conversationId, decision: 'not_related' }));
      }
      items.push({
        ...base,
        kind: 'unmatched_reply',
        title: person ? `Is this a reply from ${who(person)}?` : 'Is this a reply?',
        subtitle: paused > 0 ? 'Outreach to them is paused until you decide' : 'It could not be matched to a thread with certainty',
        actions,
        detail: {
          kind: 'unmatched_reply',
          conversationId: c.conversationId,
          subject: access.messages ? (conv?.subject ?? inb?.subject ?? null) : null,
          message: access.messages && inb ? { text: inb.text, receivedAt: iso(inb.receivedAt), from: access.names ? inb.from : null } : null,
          candidates: person ? [{ personId: person.id, name: person.name, why: 'The sender\'s address belongs to them, but the message did not answer a thread we sent' }] : [],
          pausedEnrollments: paused,
        },
      });
      continue;
    }
    if (c.kind === 'held') {
      const h = heldBy.get(c.dispatchId);
      const person = h?.personId ? (peopleBy.get(h.personId) ?? null) : null;
      const recipient = person ? { ...person, address: h?.contactPointId ? (cpBy.get(h.contactPointId) ?? person.address) : person.address } : null;
      const rendered = (h?.rendered ?? null) as { subject?: string | null; text?: string } | null;
      const actions: Action[] = [];
      if (p.kind === 'user' && may('dispatch.resolve_held')) {
        actions.push(act('mark_sent', 'It was sent', 'dispatch.resolve_held', { dispatchId: c.dispatchId, decision: 'mark_sent' }));
        actions.push(act('retry', 'Send again', 'dispatch.resolve_held', { dispatchId: c.dispatchId, decision: 'retry' }));
        actions.push(act('cancel', 'Cancel', 'dispatch.resolve_held', { dispatchId: c.dispatchId, decision: 'cancel' }));
      }
      items.push({
        ...base,
        kind: 'held_message',
        title: `Message to ${who(person)} may not have gone out`,
        subtitle: 'Check the mailbox before sending it again',
        actions,
        detail: {
          kind: 'held_message',
          dispatchId: c.dispatchId,
          channel: h ? dispatchChannel(h.provider) : null,
          recipient,
          subject: access.messages ? (rendered?.subject ?? null) : null,
          text: access.messages ? (rendered?.text ?? null) : null,
          reason: h?.holdReason ?? 'The outcome of this send is unknown; check the mailbox before retrying.',
        },
      });
      continue;
    }
    if (c.kind === 'meeting') {
      const actions: Action[] = may('booking.assign_deal') ? [act('assign_deal', 'This deal', 'booking.assign_deal', { bookingId: c.bookingId })] : [];
      items.push({
        ...base,
        kind: 'meeting_needs_deal',
        title: `Which deal is the meeting with ${access.names && c.attendee ? c.attendee : 'a contact'} for?`,
        subtitle: `${plural(c.deals.length, 'open deal', 'open deals')} could match`,
        actions,
        detail: { kind: 'meeting_needs_deal', bookingId: c.bookingId, startsAt: c.since.toISOString(), attendee: access.names ? c.attendee : null, candidates: c.deals },
      });
      continue;
    }
    if (c.kind === 'task') {
      const t = c.task;
      const person = peopleBy.get(t.personId) ?? { id: t.personId, name: access.names ? t.personName : null, company: null, address: null };
      const actions: Action[] = [];
      if (may('linkedin_outreach.task_complete')) {
        actions.push(act('done', 'Done', 'linkedin_outreach.task_complete', { taskId: t.id, outcome: 'done' }));
        actions.push(act('skip', 'Skip', 'linkedin_outreach.task_complete', { taskId: t.id, outcome: 'skipped' }));
      }
      items.push({
        ...base,
        kind: 'manual_task',
        title: `${TASK_TITLE[t.kind] ?? `${humanize(t.kind)}:`} ${who(person)}`,
        subtitle: withCompany(person, [t.note ?? 'Due now']),
        actions,
        detail: { kind: 'manual_task', taskId: t.id, toolId: 'linkedin-outreach', task: t.kind, person, note: t.note, dueAt: c.since.toISOString() },
      });
      continue;
    }
    const b = c.conn;
    const actions: Action[] = [];
    if (b.target.type === 'mailbox') {
      const tg = b.target;
      if (tg.status === 'needs_reauth' && may('mailboxes.oauth_start')) {
        const kind = accountBy.get(tg.mailboxId)?.kind;
        actions.push(act('reconnect', 'Reconnect', 'mailboxes.oauth_start', kind === 'microsoft' ? { provider: 'microsoft', address: tg.address } : { provider: 'google' }));
      } else if (may('mailboxes.check')) actions.push(act('check', 'Check connection', 'mailboxes.check', { id: tg.mailboxId }));
      items.push({
        ...base,
        kind: 'blocking_connection',
        title: `Mailbox ${tg.address} needs attention`,
        subtitle: `${b.problem}. ${b.affects[0]}${b.affects.length > 1 ? ` and ${b.affects.length - 1} more` : ''}`,
        actions,
        detail: { kind: 'blocking_connection', target: { type: 'mailbox', mailboxId: tg.mailboxId, address: tg.address }, problem: b.problem, affects: b.affects, settings: { toolId: null, providerId: null, mailboxId: tg.mailboxId } },
      });
      continue;
    }
    const tg = b.target;
    const label = tg.providerId ? `${await toolName(tg.toolId)} (${await providerName(tg.toolId, tg.providerId)})` : await toolName(tg.toolId);
    if (may('tools.check')) actions.push(act('check', 'Check connection', 'tools.check', { id: tg.toolId, ...(tg.providerId ? { providerId: tg.providerId } : {}) }));
    items.push({
      ...base,
      kind: 'blocking_connection',
      title: `${label} needs attention`,
      subtitle: `${b.problem}. ${b.affects[0]}${b.affects.length > 1 ? ` and ${b.affects.length - 1} more` : ''}`,
      actions,
      detail: { kind: 'blocking_connection', target: { type: 'tool', toolId: tg.toolId, providerId: tg.providerId, label }, problem: b.problem, affects: b.affects, settings: { toolId: tg.toolId, providerId: tg.providerId, mailboxId: null } },
    });
  }

  const end = input.offset + pageRows.length;
  return { items, total: ordered.length, offset: input.offset, limit: input.limit, nextOffset: end < ordered.length ? end : null };
}
