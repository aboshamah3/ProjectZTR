// Host operations a sequencing tool calls (through the hidden `sequence.*` core actions) to
// report what the sequencer did with delegated dispatches: sent / bounced / failed, local
// cancellation of remaining steps, and replies into the unified inbox.
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { isUuid } from '../registry/approval.js';
import { LIVE_STATES, transition } from '../campaigns/enrollment.js';
import { DELEGATED_PROVIDER, delegateRefFor } from './delegate.js';
import { recordPermission } from '../permission/ledger.js';
import type { ParsedMail } from 'mailparser';
import { classifyByRules } from '../email/classify-rules.js';

type Dispatch = typeof schema.dispatch.$inferSelect;
export type DelegatedOutcome = 'accepted' | 'bounced' | 'failed' | 'cancelled';

const d = schema.dispatch;

/** Allowed outcome moves: out of `delegated` to any outcome, and a bounce after acceptance. */
function canMove(from: Dispatch['state'], to: DelegatedOutcome): boolean {
  if (from === 'delegated') return true;
  return from === 'accepted' && to === 'bounced';
}

async function loadStepDispatch(tx: Tx, i: { campaignId: string; enrolmentId: string; stepIndex: number }, lock = true): Promise<Dispatch> {
  const notFound = () =>
    new ZtrError('not_found', `no delegated dispatch for enrolment "${i.enrolmentId}" step ${i.stepIndex} of campaign "${i.campaignId}"`);
  if (!isUuid(i.enrolmentId)) throw notFound();
  const q = tx
    .select()
    .from(d)
    .where(and(eq(d.enrollmentId, i.enrolmentId), eq(d.delegateRef, delegateRefFor(i.campaignId, i.stepIndex))));
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw notFound();
  return row;
}

/**
 * The rule classification of a delegated reply, from the same rules as an inbound email reply
 * (email/classify-rules.ts). The sequencer passes subject and body only, no headers, so only the
 * text rules can match; anything else is a plain `reply`, which the AI classifier then refines.
 */
export function delegatedReplyClass(message: { subject?: string; text?: string; html?: string }): string {
  const mail = {
    subject: message.subject,
    text: message.text,
    html: message.html ?? false,
    headers: new Map(),
    headerLines: [],
    attachments: [],
  } as unknown as ParsedMail;
  return classifyByRules(mail) ?? 'reply';
}

/** The conversation a delegated dispatch belongs to; created (with the sent copy) on first use. */
async function threadFor(tx: Tx, dispatch: Dispatch, at: Date, rfcMessageId?: string): Promise<string> {
  const m = schema.message;
  const [own] = await tx.select({ conversationId: m.conversationId }).from(m).where(and(eq(m.dispatchId, dispatch.id), eq(m.direction, 'out'))).limit(1);
  if (own) return own.conversationId;
  const rendered = (dispatch.rendered ?? {}) as { subject?: string; text?: string };
  let conversationId: string | undefined;
  if (dispatch.enrollmentId) {
    // Later steps go in the same thread as earlier ones (the sequencer sends in one thread).
    const [sibling] = await tx
      .select({ conversationId: m.conversationId })
      .from(m)
      .innerJoin(d, eq(d.id, m.dispatchId))
      .where(and(eq(d.enrollmentId, dispatch.enrollmentId), eq(m.direction, 'out')))
      .orderBy(asc(m.createdAt))
      .limit(1);
    conversationId = sibling?.conversationId;
  }
  if (!conversationId) {
    const [conv] = await tx
      .insert(schema.conversation)
      .values({
        workspaceId: dispatch.workspaceId,
        personId: dispatch.personId,
        channelAccountId: null,
        subject: rendered.subject ?? null,
        lastMessageAt: at,
      })
      .returning({ id: schema.conversation.id });
    conversationId = conv!.id;
    if (dispatch.contactPointId) {
      await tx
        .insert(schema.participant)
        .values({ workspaceId: dispatch.workspaceId, conversationId, contactPointId: dispatch.contactPointId, role: 'to' })
        .onConflictDoNothing();
    }
  }
  await tx
    .insert(m)
    .values({
      workspaceId: dispatch.workspaceId,
      conversationId,
      direction: 'out',
      rfcMessageId: rfcMessageId ?? null,
      subject: rendered.subject ?? null,
      bodyText: rendered.text ?? null,
      dispatchId: dispatch.id,
      receivedAt: at,
    })
    .onConflictDoNothing();
  return conversationId;
}

export interface DispatchUpdateInput {
  campaignId: string;
  enrolmentId: string;
  stepIndex: number;
  state: DelegatedOutcome;
  at?: Date;
  /** The sequencer's message id for a sent step. */
  messageId?: string;
  /** For `bounced`: a hard bounce (default true; soft bounces are not reported as bounced). */
  hard?: boolean;
  reason?: string;
}

/**
 * Moves the delegated dispatch of (enrolment, step) to its outcome. Idempotent: the same outcome
 * again, or a late event after a terminal state, changes nothing (`changed: false`).
 */
export async function updateDelegatedDispatch(
  tx: Tx,
  i: DispatchUpdateInput,
  actor: string,
  now: Date,
): Promise<{ dispatchId: string; state: Dispatch['state']; changed: boolean }> {
  const row = await loadStepDispatch(tx, i);
  if (row.state === i.state || !canMove(row.state, i.state)) return { dispatchId: row.id, state: row.state, changed: false };
  const at = i.at ?? now;
  await tx
    .update(d)
    .set({ state: i.state, ...(i.messageId && i.state === 'accepted' ? { providerRef: i.messageId } : {}) })
    .where(eq(d.id, row.id));
  const base = { dispatchId: row.id, enrollmentId: row.enrollmentId, personId: row.personId, delegated: true };
  const ws = row.workspaceId;

  if (i.state === 'accepted') {
    await tx.insert(schema.deliveryEvent).values({ workspaceId: ws, dispatchId: row.id, kind: 'accepted', providerRef: i.messageId ?? null, occurredAt: at });
    await threadFor(tx, row, at, i.messageId);
    await emitEvent(tx, ws, { type: 'dispatch.accepted', actor, entityType: 'dispatch', entityId: row.id, payload: base });
    await advanceEnrolment(tx, row, actor);
  } else if (i.state === 'bounced') {
    const hard = i.hard ?? true;
    if (hard && row.contactPointId) {
      // A hard bounce reported by the sequencer marks the address undeliverable (the gate then refuses it).
      await tx.update(schema.contactPoint).set({ verificationState: 'invalid', verifiedAt: at }).where(eq(schema.contactPoint.id, row.contactPointId));
    }
    await tx.insert(schema.deliveryEvent).values({
      workspaceId: ws,
      dispatchId: row.id,
      kind: 'bounced',
      providerRef: row.providerRef,
      occurredAt: at,
      raw: { bounceType: hard ? 'hard' : 'soft', delegated: true },
    });
    await emitEvent(tx, ws, {
      type: 'message.bounced',
      actor,
      entityType: 'dispatch',
      entityId: row.id,
      payload: { ...base, contactPointId: row.contactPointId, hard, bounceType: hard ? 'hard' : 'soft' },
    });
  } else if (i.state === 'failed') {
    await emitEvent(tx, ws, { type: 'dispatch.failed', actor, entityType: 'dispatch', entityId: row.id, payload: { ...base, reason: i.reason ?? 'sequencer_failed' } });
  } else {
    await emitEvent(tx, ws, { type: 'dispatch.cancelled', actor, entityType: 'dispatch', entityId: row.id, payload: { ...base, reason: i.reason ?? 'sequencer_cancelled' } });
  }
  return { dispatchId: row.id, state: i.state, changed: true };
}

/** After a sent step: the enrolment points at it; once no step is left delegated, it completes. */
async function advanceEnrolment(tx: Tx, row: Dispatch, actor: string): Promise<void> {
  if (!row.enrollmentId) return;
  const [e] = await tx.select().from(schema.enrollment).where(eq(schema.enrollment.id, row.enrollmentId));
  if (!e || e.state !== 'active') return;
  const position = Number(row.operationId.split(':').pop());
  const [{ n } = { n: 0 }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(d)
    .where(and(eq(d.enrollmentId, e.id), eq(d.state, 'delegated')));
  if (Number(n) > 0) {
    if (Number.isInteger(position) && position > e.stepPosition) {
      await transition(tx, e.id, { state: e.state, version: e.version }, { stepPosition: position });
    }
    return;
  }
  const ok = await transition(tx, e.id, { state: e.state, version: e.version }, { state: 'completed', nextRunAt: null, expectedTransition: null });
  if (!ok) return;
  await emitEvent(tx, e.workspaceId, {
    type: 'enrollment.completed',
    actor,
    entityType: 'enrollment',
    entityId: e.id,
    payload: { enrollmentId: e.id, personId: e.personId, campaignId: e.campaignId, reason: 'last_step' },
  });
}

/**
 * Cancels every still-`delegated` dispatch of an enrolment (idempotent). With `unsubscribed`
 * (the sequencer reported an unsubscribe) it first records a permission withdrawal for the
 * address the enrolment's steps went to, which suppresses it and emits `permission.withdrawn`.
 */
export async function cancelDelegated(
  tx: Tx,
  i: { enrolmentId: string; reason?: string; unsubscribed?: boolean },
  actor: string,
  now: Date = new Date(),
): Promise<{ cancelled: number; dispatchIds: string[] }> {
  if (!isUuid(i.enrolmentId)) throw new ZtrError('not_found', `enrolment "${i.enrolmentId}" not found`);
  if (i.unsubscribed) await withdrawForEnrolment(tx, i.enrolmentId, actor, now);
  const rows = await tx
    .update(d)
    .set({ state: 'cancelled' })
    .where(and(eq(d.enrollmentId, i.enrolmentId), eq(d.state, 'delegated')))
    .returning({ id: d.id, workspaceId: d.workspaceId, personId: d.personId });
  for (const r of rows) {
    await emitEvent(tx, r.workspaceId, {
      type: 'dispatch.cancelled',
      actor,
      entityType: 'dispatch',
      entityId: r.id,
      payload: { dispatchId: r.id, enrollmentId: i.enrolmentId, personId: r.personId, delegated: true, reason: i.reason ?? 'stopped' },
    });
  }
  return { cancelled: rows.length, dispatchIds: rows.map((r) => r.id) };
}

const PURPOSES = new Set(['marketing', 'service', 'requested_reply']);

/** Permission withdrawal for an unsubscribe the sequencer reported (same shape as an unsubscribe reply). */
async function withdrawForEnrolment(tx: Tx, enrolmentId: string, actor: string, now: Date): Promise<void> {
  const [row] = await tx
    .select({ contactPointId: d.contactPointId, purpose: d.purpose })
    .from(d)
    .where(and(eq(d.enrollmentId, enrolmentId), eq(d.provider, DELEGATED_PROVIDER)))
    .orderBy(asc(d.createdAt))
    .limit(1);
  if (!row?.contactPointId) throw new ZtrError('not_found', `no delegated dispatch for enrolment "${enrolmentId}"`);
  await withdrawAddress(tx, {
    contactPointId: row.contactPointId,
    purpose: row.purpose,
    surface: 'sequencer',
    evidence: { method: 'sequencer_unsubscribe', enrolmentId, at: now.toISOString() },
    payload: { enrollmentId: enrolmentId },
    actor,
    now,
  });
}

/**
 * Records a withdrawal for an email contact point (which suppresses the address) and emits
 * `permission.withdrawn` without a purpose, so every live enrollment for the address ends.
 */
async function withdrawAddress(
  tx: Tx,
  i: {
    contactPointId: string;
    purpose: string;
    surface: 'sequencer' | 'email_reply';
    evidence: Record<string, unknown>;
    payload: Record<string, unknown>;
    actor: string;
    now: Date;
  },
): Promise<void> {
  const [cp] = await tx.select().from(schema.contactPoint).where(eq(schema.contactPoint.id, i.contactPointId));
  if (!cp || cp.kind !== 'email') return;
  const purpose = (PURPOSES.has(i.purpose) ? i.purpose : 'marketing') as 'marketing' | 'service' | 'requested_reply';
  await recordPermission(tx, {
    personId: cp.personId,
    contactPointId: cp.id,
    channel: 'email',
    purpose,
    kind: 'withdraw',
    lawfulBasis: 'consent',
    surface: i.surface,
    evidence: i.evidence,
    occurredAt: i.now,
  });
  await emitEvent(tx, cp.workspaceId, {
    type: 'permission.withdrawn',
    actor: i.actor,
    entityType: 'person',
    entityId: cp.personId,
    // No purpose: an unsubscribe ends every live enrollment for the address.
    payload: { personId: cp.personId, contactPointId: cp.id, channel: 'email', surface: i.surface, ...i.payload },
  });
}

export interface RecordReplyInput {
  campaignId: string;
  enrolmentId: string;
  /** The step replied to; default the latest sent step of the enrolment. */
  stepIndex?: number;
  at?: Date;
  message: { subject?: string; text?: string; html?: string; messageId?: string; inReplyTo?: string };
}

/**
 * Stores an inbound reply (untrusted text, stored as data only) in the conversation of the
 * step's dispatch, emits `reply.received`, ends the enrolment (`exited_reply`) and cancels its
 * remaining delegated steps. An `unsubscribe` reply also withdraws permission for (and suppresses)
 * the address. A repeat (same message id) is a no-op (`duplicate: true`).
 */
export async function recordReply(
  tx: Tx,
  i: RecordReplyInput,
  actor: string,
  now: Date,
): Promise<{ conversationId: string; messageId: string | null; duplicate: boolean }> {
  let dispatch: Dispatch;
  if (i.stepIndex !== undefined) dispatch = await loadStepDispatch(tx, { ...i, stepIndex: i.stepIndex }, false);
  else {
    if (!isUuid(i.enrolmentId)) throw new ZtrError('not_found', `enrolment "${i.enrolmentId}" not found`);
    const [row] = await tx
      .select()
      .from(d)
      .where(and(eq(d.enrollmentId, i.enrolmentId), sql`${d.delegateRef} like ${`${i.campaignId}:%`}`))
      .orderBy(sql`(${d.state} = 'accepted') desc`, desc(d.updatedAt))
      .limit(1);
    if (!row) throw new ZtrError('not_found', `no delegated dispatch for enrolment "${i.enrolmentId}" of campaign "${i.campaignId}"`);
    dispatch = row;
  }
  const at = i.at ?? now;
  const conversationId = await threadFor(tx, dispatch, at);
  const ws = dispatch.workspaceId;
  const rfcMessageId =
    i.message.messageId ??
    `<seq-${createHash('sha256').update(`${i.campaignId}|${i.enrolmentId}|${at.toISOString()}|${i.message.text ?? ''}`).digest('hex').slice(0, 32)}@ztr.invalid>`;
  const classification = delegatedReplyClass(i.message);
  const [stored] = await tx
    .insert(schema.message)
    .values({
      workspaceId: ws,
      conversationId,
      direction: 'in',
      rfcMessageId,
      inReplyTo: i.message.inReplyTo ?? null,
      subject: i.message.subject ?? null,
      bodyText: i.message.text ?? null,
      bodyHtml: i.message.html ?? null,
      classification,
      classifiedBy: 'rule',
      receivedAt: at,
    })
    .onConflictDoNothing()
    .returning({ id: schema.message.id });
  if (!stored) return { conversationId, messageId: null, duplicate: true };
  await tx.update(schema.conversation).set({ lastMessageAt: at, status: 'open' }).where(eq(schema.conversation.id, conversationId));
  await emitEvent(tx, ws, {
    type: 'reply.received',
    actor,
    entityType: 'conversation',
    entityId: conversationId,
    payload: {
      personId: dispatch.personId,
      conversationId,
      messageId: stored.id,
      channelAccountId: null,
      enrollmentId: dispatch.enrollmentId,
      dispatchId: dispatch.id,
      delegated: true,
      classification,
    },
  });
  if (classification === 'unsubscribe' && dispatch.contactPointId) {
    // Same effect as an unsubscribe reply on the mail path: withdraw + suppress the address.
    await withdrawAddress(tx, {
      contactPointId: dispatch.contactPointId,
      purpose: dispatch.purpose,
      surface: 'email_reply',
      evidence: { method: 'sequencer_reply', messageId: stored.id, at: at.toISOString() },
      payload: { messageId: stored.id },
      actor,
      now: at,
    });
  }
  if (dispatch.enrollmentId) {
    const [e] = await tx
      .select()
      .from(schema.enrollment)
      .where(and(eq(schema.enrollment.id, dispatch.enrollmentId), inArray(schema.enrollment.state, [...LIVE_STATES])));
    if (e) {
      const ok = await transition(tx, e.id, { state: e.state, version: e.version }, {
        state: 'exited_reply',
        nextRunAt: null,
        pausedReason: null,
        expectedTransition: null,
      });
      if (ok) {
        await emitEvent(tx, ws, {
          type: 'enrollment.exited',
          actor,
          entityType: 'enrollment',
          entityId: e.id,
          payload: { enrollmentId: e.id, personId: e.personId, state: 'exited_reply', messageId: stored.id },
        });
      }
    }
    await cancelDelegated(tx, { enrolmentId: dispatch.enrollmentId, reason: 'replied' }, actor);
  }
  return { conversationId, messageId: stored.id, duplicate: false };
}
