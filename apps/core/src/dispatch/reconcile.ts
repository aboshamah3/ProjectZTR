// Reconciliation for a dispatch whose send outcome is unknown: a transport
// timeout after the bytes may have left, or a `sending` lease that expired (worker crash).
// Never a blind retry: the provider is asked first, and without a lookup a human decides.
import { and, desc, eq } from 'drizzle-orm';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import type { EnqueueInTx } from '../registry/execute.js';
import { QUEUES } from '../jobs/queues.js';
import { lockDispatch, type Dispatch, type Rendered } from './create.js';
import { messageIdFor, noTransport, type TransportResolver } from './transport.js';
import type { ChannelTransportResolver } from './channel.js';

export interface DispatchDeps {
  db: Db;
  /** Transport for an account (capability `message.send@1`). */
  transport?: TransportResolver;
  /** Transport of a non-email channel's tool (`dispatch/channel.ts`); without it no non-email dispatch is sent. */
  channelTransports?: ChannelTransportResolver;
  /** Enqueues follow-up jobs (deferred sends, backoff, reconciliation) in the given transaction. */
  enqueue?: EnqueueInTx;
  clock?: { now(): Date };
  /** Written to `dispatch.lease_owner` while this process holds the send lease. */
  leaseOwner?: string;
}

/** Marker in `hold_reason` of a dispatch that already had its one post-reconciliation retry. */
export const RECONCILE_RETRY_MARK = 'reconcile_retry';

const SENT_STATES: readonly string[] = ['accepted', 'delivered', 'bounced'];

const nowOf = (deps: Pick<DispatchDeps, 'clock'>) => deps.clock?.now() ?? new Date();

/**
 * Records the provider's acceptance: dispatch `accepted` with `provider_ref`, an outbound
 * `message` on the person's conversation, and a `delivery_event`. `row` must be locked. No-op
 * (false) when the dispatch was already recorded as sent.
 */
export async function recordAccepted(
  tx: Tx,
  row: Dispatch,
  providerRef: string | null,
  now: Date,
  actor: string,
): Promise<boolean> {
  if (SENT_STATES.includes(row.state)) return false;
  const rendered = (row.rendered ?? { subject: '', text: '' }) as Rendered;
  const rfcMessageId = row.idempotencyKey ?? messageIdFor(row.id, 'localhost');

  await tx
    .update(schema.dispatch)
    .set({ state: 'accepted', providerRef, leaseUntil: null, leaseOwner: null, holdReason: null })
    .where(eq(schema.dispatch.id, row.id));

  const c = schema.conversation;
  let conversationId: string | undefined;
  if (row.personId) {
    const [conv] = await tx
      .select({ id: c.id })
      .from(c)
      .where(
        and(
          eq(c.personId, row.personId),
          row.channelAccountId ? eq(c.channelAccountId, row.channelAccountId) : undefined,
        ),
      )
      .orderBy(desc(c.lastMessageAt))
      .limit(1);
    conversationId = conv?.id;
  }
  if (!conversationId) {
    const [conv] = await tx
      .insert(c)
      .values({
        workspaceId: row.workspaceId,
        personId: row.personId,
        channelAccountId: row.channelAccountId,
        subject: rendered.subject,
        lastMessageAt: now,
      })
      .returning({ id: c.id });
    conversationId = conv!.id;
  } else {
    await tx.update(c).set({ lastMessageAt: now }).where(eq(c.id, conversationId));
  }
  if (row.contactPointId) {
    await tx
      .insert(schema.participant)
      .values({ workspaceId: row.workspaceId, conversationId, contactPointId: row.contactPointId, role: 'to' })
      .onConflictDoNothing();
  }
  await tx
    .insert(schema.message)
    .values({
      workspaceId: row.workspaceId,
      conversationId,
      direction: 'out',
      rfcMessageId,
      subject: rendered.subject,
      bodyText: rendered.text,
      bodyHtml: rendered.html ?? null,
      dispatchId: row.id,
    })
    .onConflictDoNothing();
  await tx.insert(schema.deliveryEvent).values({
    workspaceId: row.workspaceId,
    dispatchId: row.id,
    kind: 'accepted',
    providerRef,
    occurredAt: now,
  });
  await emitEvent(tx, row.workspaceId, {
    type: 'dispatch.accepted',
    actor,
    entityType: 'dispatch',
    entityId: row.id,
    payload: {
      dispatchId: row.id,
      enrollmentId: row.enrollmentId,
      personId: row.personId,
      channelAccountId: row.channelAccountId,
      conversationId,
    },
  });
  return true;
}

/** Puts a dispatch on hold for a human (`dispatch.resolve_held`). `row` must be locked. */
export async function holdForReview(tx: Tx, row: Dispatch, holdReason: string, actor: string): Promise<void> {
  await tx
    .update(schema.dispatch)
    .set({ state: 'held_review', holdReason, leaseUntil: null, leaseOwner: null })
    .where(eq(schema.dispatch.id, row.id));
  await emitEvent(tx, row.workspaceId, {
    type: 'dispatch.held',
    actor,
    entityType: 'dispatch',
    entityId: row.id,
    payload: { dispatchId: row.id, holdReason },
  });
}

/** A `sending` dispatch that no live sender holds (lease released or expired). */
function isOrphaned(row: Dispatch, now: Date): boolean {
  if (row.state !== 'sending') return false;
  return row.leaseOwner === null || row.leaseUntil === null || row.leaseUntil.getTime() <= now.getTime();
}

/**
 * Settles a `sending` dispatch whose outcome is unknown. `findByMessageId` found → `accepted`;
 * not found and the transport supports lookup → `approved` for one retry (same Message-ID);
 * otherwise → `held_review` with `hold_reason`.
 */
export async function reconcileDispatch(deps: DispatchDeps, workspaceId: string, dispatchId: string): Promise<void> {
  const actor = 'system';
  const snapshot = await withWorkspace(deps.db, workspaceId, async (tx) => {
    const [row] = await tx.select().from(schema.dispatch).where(eq(schema.dispatch.id, dispatchId));
    if (!row || !isOrphaned(row, nowOf(deps))) return null;
    const [account] = row.channelAccountId
      ? await tx.select().from(schema.channelAccount).where(eq(schema.channelAccount.id, row.channelAccountId))
      : [];
    return { row, account: account ?? null };
  });
  if (!snapshot) return;
  const { row, account } = snapshot;
  const messageId = row.idempotencyKey;

  type Verdict = { kind: 'found'; providerRef: string | null } | { kind: 'not_found' } | { kind: 'hold'; reason: string };
  let verdict: Verdict;
  if (!account || !messageId) {
    verdict = { kind: 'hold', reason: 'outcome unknown: the dispatch has no account or message id to look up' };
  } else {
    try {
      const transport = await (deps.transport ?? noTransport)(account);
      if (!transport.findByMessageId) {
        verdict = { kind: 'hold', reason: 'outcome unknown: the transport cannot look up sent messages' };
      } else {
        const r = await transport.findByMessageId(account, messageId);
        verdict = r.found ? { kind: 'found', providerRef: r.providerRef ?? null } : { kind: 'not_found' };
      }
    } catch {
      verdict = { kind: 'hold', reason: 'outcome unknown: looking up the message at the provider failed' };
    }
  }

  await withWorkspace(deps.db, workspaceId, async (tx) => {
    const now = nowOf(deps);
    const cur = await lockDispatch(tx, dispatchId);
    // Someone else settled it, or a new send attempt started meanwhile.
    if (!isOrphaned(cur, now) || cur.idempotencyKey !== messageId) return;
    if (verdict.kind === 'found') {
      await recordAccepted(tx, cur, verdict.providerRef, now, actor);
      return;
    }
    if (verdict.kind === 'hold') {
      await holdForReview(tx, cur, verdict.reason, actor);
      return;
    }
    if (cur.holdReason === RECONCILE_RETRY_MARK) {
      await holdForReview(tx, cur, 'outcome unknown: the provider has no record of the message after one retry', actor);
      return;
    }
    await tx
      .update(schema.dispatch)
      .set({ state: 'approved', leaseUntil: null, leaseOwner: null, holdReason: RECONCILE_RETRY_MARK })
      .where(eq(schema.dispatch.id, cur.id));
    await emitEvent(tx, workspaceId, {
      type: 'dispatch.retry_scheduled',
      actor,
      entityType: 'dispatch',
      entityId: cur.id,
      payload: { dispatchId: cur.id, why: 'not_found_at_provider' },
    });
    if (deps.enqueue) await deps.enqueue(tx, QUEUES.dispatchSend, { workspaceId, dispatchId: cur.id });
  });
}
