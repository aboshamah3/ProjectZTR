// Inbox: conversation listing, review resolution, manual reply drafts.
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, lt, sql, type SQL } from 'drizzle-orm';
import { ZtrError, type Principal } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { isUuid } from '../registry/approval.js';
import { emitEvent } from '../registry/events.js';
import { personAliases } from '../permission/ledger.js';
import { transition } from '../campaigns/enrollment.js';
import { createDispatch } from '../dispatch/create.js';
import type { EnqueueInTx } from '../registry/execute.js';

const c = schema.conversation;
const m = schema.message;

export interface ConversationRow {
  id: string;
  personId: string | null;
  personName: string | null;
  channelAccountId: string | null;
  subject: string | null;
  status: 'open' | 'closed';
  needsReview: boolean;
  lastMessageAt: Date | null;
  lastDirection: 'in' | 'out' | null;
  lastClassification: string | null;
  /** Whether a reply can be drafted here, else the reason shown in its place. */
  canReply: CanReply;
  /** The mailboxes a reply may go out from (the thread's own, else every active one). */
  replyFrom: { id: string; address: string }[];
}

export type CanReply = { ok: true } | { ok: false; reason: string };

/** Display name of an installed tool (a sequencing provider), or null when it cannot be read. */
export type ToolNameOf = (toolId: string) => Promise<string | null>;

/** The reason for an email thread nobody can answer yet. */
export function noMailboxReason(provider: string | null): string {
  return provider
    ? `This reply came in through ${provider}. Connect a mailbox to answer from here.`
    : 'Connect a mailbox to answer from here.';
}
export const NO_PERSON_REASON = 'This conversation is not linked to a contact yet.';

export interface ListFilters {
  status?: 'open' | 'closed';
  needsReview?: boolean;
  classification?: string;
  limit: number;
  cursor?: string;
}

const messageOrder = sql`coalesce(${m.receivedAt}, ${m.createdAt})`;

/** Conversations, most recent activity first, with the latest message's direction and class. */
export async function listConversations(tx: Tx, f: ListFilters, toolName?: ToolNameOf): Promise<{ conversations: ConversationRow[]; nextCursor: string | null }> {
  const where: SQL[] = [];
  if (f.status) where.push(eq(c.status, f.status));
  if (f.needsReview !== undefined) where.push(eq(c.needsReview, f.needsReview));
  if (f.classification) {
    where.push(sql`exists (select 1 from ${m} where ${m.conversationId} = ${c.id} and ${m.classification} = ${f.classification})`);
  }
  if (f.cursor) {
    const at = new Date(f.cursor);
    if (Number.isNaN(at.getTime())) throw new ZtrError('invalid_input', 'invalid cursor', { fields: ['cursor'] });
    where.push(lt(sql`coalesce(${c.lastMessageAt}, ${c.createdAt})`, at));
  }
  const rows = await tx
    .select()
    .from(c)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(sql`coalesce(${c.lastMessageAt}, ${c.createdAt})`), desc(c.id))
    .limit(f.limit + 1);
  const page = rows.slice(0, f.limit);
  const out = await decorate(tx, page, toolName);
  const last = page[page.length - 1];
  const nextCursor = rows.length > f.limit && last ? (last.lastMessageAt ?? last.createdAt).toISOString() : null;
  return { conversations: out, nextCursor };
}

async function decorate(tx: Tx, rows: (typeof c.$inferSelect)[], toolName?: ToolNameOf): Promise<ConversationRow[]> {
  if (rows.length === 0) return [];
  const replies = await replyOptions(tx, rows, toolName);
  const ids = rows.map((r) => r.id);
  const last = await tx
    .selectDistinctOn([m.conversationId], { conversationId: m.conversationId, direction: m.direction, classification: m.classification })
    .from(m)
    .where(inArray(m.conversationId, ids))
    // On a full tie (a sequencer sync threads the sent copy and its reply in one transaction, at one
    // timestamp) the reply is the later message.
    .orderBy(m.conversationId, desc(messageOrder), desc(m.createdAt), desc(sql`${m.direction} = 'in'`));
  const lastBy = new Map(last.map((l) => [l.conversationId, l]));
  const personIds = [...new Set(rows.map((r) => r.personId).filter((x): x is string => !!x))];
  const people = personIds.length
    ? await tx.select({ id: schema.person.id, name: schema.person.displayName }).from(schema.person).where(inArray(schema.person.id, personIds))
    : [];
  const nameBy = new Map(people.map((p) => [p.id, p.name]));
  return rows.map((r) => ({
    id: r.id,
    personId: r.personId,
    personName: r.personId ? (nameBy.get(r.personId) ?? null) : null,
    channelAccountId: r.channelAccountId,
    subject: r.subject,
    status: r.status,
    needsReview: r.needsReview,
    lastMessageAt: r.lastMessageAt,
    lastDirection: lastBy.get(r.id)?.direction ?? null,
    lastClassification: lastBy.get(r.id)?.classification ?? null,
    ...replies.get(r.id)!,
  }));
}

/**
 * Where each conversation can be answered from. A thread with its own mailbox answers from it. A
 * thread without one (a sequencing provider delivered it) may answer from any active mailbox the
 * caller picks; with none connected it names the provider that delivered it (the tool on the sent
 * step's delegated dispatch).
 */
async function replyOptions(
  tx: Tx,
  rows: (typeof c.$inferSelect)[],
  toolName?: ToolNameOf,
): Promise<Map<string, Pick<ConversationRow, 'canReply' | 'replyFrom'>>> {
  const a = schema.channelAccount;
  const boxes = await tx.select({ id: a.id, address: a.address, status: a.status }).from(a).orderBy(asc(a.createdAt), asc(a.id));
  const boxBy = new Map(boxes.map((b) => [b.id, b]));
  const active = boxes.filter((b) => b.status === 'active').map((b) => ({ id: b.id, address: b.address }));

  const orphan = rows.filter((r) => !r.channelAccountId).map((r) => r.id);
  const providerBy = new Map<string, string>();
  if (orphan.length && !active.length) {
    const d = schema.dispatch;
    const found = await tx
      .selectDistinctOn([m.conversationId], { conversationId: m.conversationId, toolId: d.sequencerToolId })
      .from(m)
      .innerJoin(d, eq(d.id, m.dispatchId))
      .where(and(inArray(m.conversationId, orphan), eq(m.direction, 'out'), sql`${d.sequencerToolId} is not null`))
      .orderBy(m.conversationId, asc(m.createdAt));
    const names = new Map<string, string>();
    for (const f of found) {
      const id = f.toolId!;
      if (!names.has(id)) names.set(id, (await toolName?.(id).catch(() => null)) ?? id);
      providerBy.set(f.conversationId, names.get(id)!);
    }
  }

  const out = new Map<string, Pick<ConversationRow, 'canReply' | 'replyFrom'>>();
  for (const r of rows) {
    if (!r.personId) {
      out.set(r.id, { canReply: { ok: false, reason: NO_PERSON_REASON }, replyFrom: [] });
    } else if (r.channelAccountId) {
      const own = boxBy.get(r.channelAccountId);
      out.set(r.id, { canReply: { ok: true }, replyFrom: own ? [{ id: own.id, address: own.address }] : [] });
    } else if (active.length) {
      out.set(r.id, { canReply: { ok: true }, replyFrom: active });
    } else {
      out.set(r.id, { canReply: { ok: false, reason: noMailboxReason(providerBy.get(r.id) ?? null) }, replyFrom: [] });
    }
  }
  return out;
}

async function loadConversation(tx: Tx, id: string, lock = false): Promise<typeof c.$inferSelect> {
  const notFound = () => new ZtrError('not_found', `conversation "${id}" not found`);
  if (!isUuid(id)) throw notFound();
  const q = tx.select().from(c).where(eq(c.id, id));
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw notFound();
  return row;
}

export async function getConversation(tx: Tx, id: string, toolName?: ToolNameOf) {
  const conv = await loadConversation(tx, id);
  const [view] = await decorate(tx, [conv], toolName);
  const messages = await tx
    .select({
      id: m.id,
      direction: m.direction,
      subject: m.subject,
      bodyText: m.bodyText,
      classification: m.classification,
      classifiedBy: m.classifiedBy,
      dispatchId: m.dispatchId,
      at: sql<Date>`coalesce(${m.receivedAt}, ${m.createdAt})`.mapWith((v) => new Date(v as string)),
    })
    .from(m)
    .where(eq(m.conversationId, id))
    .orderBy(asc(messageOrder), asc(m.createdAt), asc(sql`${m.direction} = 'in'`));
  return { ...view!, messages };
}

export async function closeConversation(tx: Tx, id: string, actor: string) {
  const conv = await loadConversation(tx, id, true);
  if (conv.status !== 'closed') {
    await tx.update(c).set({ status: 'closed' }).where(eq(c.id, id));
    await emitEvent(tx, conv.workspaceId, {
      type: 'conversation.closed',
      actor,
      entityType: 'conversation',
      entityId: id,
      payload: { conversationId: id, personId: conv.personId },
    });
  }
  return { conversationId: id, status: 'closed' as const };
}

/**
 * A human decides an uncertain thread match. `is_reply` ends the person's live enrollments
 * (`exited_reply`); `not_related` resumes the ones paused for this thread.
 */
export async function resolveReview(
  tx: Tx,
  i: { conversationId: string; decision: 'is_reply' | 'not_related' },
  actor: string,
  now: Date,
) {
  const conv = await loadConversation(tx, i.conversationId, true);
  if (!conv.needsReview) throw new ZtrError('conflict', 'this conversation is not waiting for review');
  let affected = 0;
  if (conv.personId) {
    const ids = await personAliases(tx, conv.personId);
    const e = schema.enrollment;
    const live = await tx
      .select()
      .from(e)
      .where(and(inArray(e.personId, ids), inArray(e.state, i.decision === 'is_reply' ? ['active', 'paused'] : ['paused'])));
    for (const en of live) {
      if (i.decision === 'not_related' && en.pausedReason !== 'uncertain_thread') continue;
      const to =
        i.decision === 'is_reply'
          ? ({ state: 'exited_reply', nextRunAt: null, pausedReason: null, expectedTransition: null } as const)
          : ({ state: 'active', nextRunAt: now, pausedReason: null } as const);
      if (!(await transition(tx, en.id, { state: en.state, version: en.version }, to))) continue;
      affected++;
      await emitEvent(tx, conv.workspaceId, {
        type: i.decision === 'is_reply' ? 'enrollment.exited' : 'enrollment.resumed',
        actor,
        entityType: 'enrollment',
        entityId: en.id,
        payload: { enrollmentId: en.id, personId: conv.personId, state: to.state, conversationId: conv.id },
      });
    }
  }
  const [latestIn] = await tx
    .select({ id: m.id, classification: m.classification })
    .from(m)
    .where(and(eq(m.conversationId, conv.id), eq(m.direction, 'in')))
    .orderBy(desc(messageOrder), desc(m.createdAt))
    .limit(1);
  await tx.update(c).set({ needsReview: false }).where(eq(c.id, conv.id));
  if (i.decision === 'is_reply') {
    await emitEvent(tx, conv.workspaceId, {
      type: 'reply.received',
      actor,
      entityType: 'conversation',
      entityId: conv.id,
      payload: { personId: conv.personId, conversationId: conv.id, messageId: latestIn?.id ?? null, classification: latestIn?.classification ?? 'reply', reviewed: true },
    });
  }
  await emitEvent(tx, conv.workspaceId, {
    type: 'conversation.review_resolved',
    actor,
    entityType: 'conversation',
    entityId: conv.id,
    payload: { conversationId: conv.id, decision: i.decision, enrollments: affected },
  });
  return { conversationId: conv.id, decision: i.decision, enrollmentsAffected: affected };
}

/** A manual reply: a dispatch in `pending_approval` (or `approved` under an auto-send limit). */
export async function draftReply(
  tx: Tx,
  i: { conversationId: string; text: string; idempotencyKey?: string | undefined; mailboxId?: string | undefined },
  principal: Principal,
  opts: { now: Date; enqueue?: EnqueueInTx },
) {
  const t = await replyTarget(tx, i.conversationId, i.mailboxId);
  // One reply per submission: the caller's idempotency key (kept across its retries) names the
  // operation, so the same words sent again later are a second reply. Without a key, the text.
  const operationId = i.idempotencyKey
    ? `reply:${t.conversationId}:k:${createHash('sha256').update(i.idempotencyKey).digest('hex').slice(0, 24)}`
    : `reply:${t.conversationId}:${createHash('sha256').update(i.text).digest('hex').slice(0, 24)}`;

  const r = await createDispatch(
    tx,
    {
      operationId,
      personId: t.personId,
      contactPointId: t.contactPointId,
      channelAccountId: t.channelAccountId,
      purpose: t.purpose,
      rendered: { subject: t.subject, text: i.text },
    },
    principal,
    { now: opts.now, ...(opts.enqueue ? { enqueue: opts.enqueue } : {}) },
  );
  const [row] = await tx.select({ approvalId: schema.dispatch.approvalId }).from(schema.dispatch).where(eq(schema.dispatch.id, r.dispatchId));
  return { conversationId: t.conversationId, dispatchId: r.dispatchId, state: r.state, approvalId: row?.approvalId ?? null };
}

/**
 * Who and from where a reply in `conversationId` goes: the person, the address the thread is with
 * (else the person's primary email), the mailbox and the `Re:` subject. Reads only.
 *
 * A thread with its own mailbox answers from it (`mailboxId`, if given, must be that one). A thread
 * without one (a sequencing provider delivered it) answers only from a `mailboxId` the caller picks,
 * which must be an active mailbox of the workspace.
 */
export async function replyTarget(tx: Tx, conversationId: string, mailboxId?: string) {
  const conv = await loadConversation(tx, conversationId);
  if (!conv.personId) throw new ZtrError('conflict', 'this conversation has no person to reply to');
  let channelAccountId = conv.channelAccountId;
  if (channelAccountId) {
    if (mailboxId !== undefined && mailboxId !== channelAccountId) {
      throw new ZtrError('invalid_input', 'this conversation is answered from its own mailbox', { fields: ['mailboxId'] });
    }
  } else {
    if (mailboxId === undefined) throw new ZtrError('conflict', 'this conversation has no mailbox to reply from');
    const a = schema.channelAccount;
    const [box] = isUuid(mailboxId) ? await tx.select({ id: a.id, status: a.status }).from(a).where(eq(a.id, mailboxId)) : [];
    if (!box) throw new ZtrError('invalid_input', `mailbox "${mailboxId}" not found`, { fields: ['mailboxId'] });
    if (box.status !== 'active') throw new ZtrError('conflict', 'that mailbox is not connected; reconnect it or pick another');
    channelAccountId = box.id;
  }

  // Reply to the address the thread is with; fall back to the person's primary email.
  const parts = await tx
    .select({ id: schema.contactPoint.id, role: schema.participant.role })
    .from(schema.participant)
    .innerJoin(schema.contactPoint, eq(schema.contactPoint.id, schema.participant.contactPointId))
    .where(and(eq(schema.participant.conversationId, conv.id), eq(schema.contactPoint.kind, 'email')))
    .orderBy(asc(schema.participant.createdAt));
  let contactPointId = (parts.find((p) => p.role === 'from') ?? parts[0])?.id;
  if (!contactPointId) {
    const ids = await personAliases(tx, conv.personId);
    const [cp] = await tx
      .select({ id: schema.contactPoint.id })
      .from(schema.contactPoint)
      .where(and(inArray(schema.contactPoint.personId, ids), eq(schema.contactPoint.kind, 'email')))
      .orderBy(asc(schema.contactPoint.createdAt))
      .limit(1);
    contactPointId = cp?.id;
  }
  if (!contactPointId) throw new ZtrError('conflict', 'the person has no email address to reply to');

  const [lastIn] = await tx
    .select({ subject: m.subject })
    .from(m)
    .where(eq(m.conversationId, conv.id))
    .orderBy(desc(messageOrder), desc(m.createdAt))
    .limit(1);
  const base = (lastIn?.subject ?? conv.subject ?? '(no subject)').trim();
  const subject = /^re:/i.test(base) ? base : `Re: ${base}`;
  return {
    conversationId: conv.id,
    personId: conv.personId,
    contactPointId,
    channelAccountId,
    purpose: 'requested_reply' as const,
    subject: subject.slice(0, 998),
  };
}
