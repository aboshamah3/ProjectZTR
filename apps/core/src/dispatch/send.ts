// Two-phase send. This is the ONLY file that calls `transport.send`. Owner mail
// (`sendOwnerMail`, below) is the one send here that is not a dispatch; it calls `transport.sendToOwner`.
//
// Phase 1 (one transaction): lock the dispatch, check its approval binding, re-run the gate at
// `execute` (blocked → cancelled; quiet hours, a full, paused, unhealthy or DNS-failing mailbox →
// kept `approved` and re-enqueued for later), reserve
// mailbox capacity under `SELECT … FOR UPDATE` on the channel_account row, and mark the dispatch
// `sending` with a 120 s lease and its deterministic Message-ID. Commit.
// Phase 2: call the transport. Phase 3 (one transaction): record the outcome.
// The `dispatch.sweep` job (every 5 min) hands `sending` dispatches whose lease ran out to
// reconciliation, so a crashed sender is never resent blind.
import { and, asc, eq, isNull, lte, or } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, withWorkspace, type Tx } from '@ztr/db';
import { capDayStart, evaluateGate, frequencyCapReason, loadPolicySettings, lockPersonSends } from '../gate/gate.js';
import { countAccountSends } from '../gate/caps.js';
import { startOfLocalDay } from '../gate/quiet-hours.js';
import { redact } from '../credentials/redact.js';
import { emitEvent } from '../registry/events.js';
import { reserve, settle } from '../usage/reserve.js';
import { pauseLaunch } from '../campaigns/launch.js';
import { QUEUES } from '../jobs/queues.js';
import { subscribe } from '../jobs/outbox-relay.js';
import { isNotOwnerAddress, NOT_OWNER_ADDRESS, NOT_OWNER_ADDRESS_MESSAGE, ownerSignInAddress } from '../email/owner-mail.js';
import { registerWorker, type WorkerDeps } from '../jobs/register-worker.js';
import { enqueueWith } from '../jobs/boss.js';
import type { Db } from '@ztr/db';
import {
  cancelDispatch,
  currentBinding,
  insertPendingApproval,
  lockDispatch,
  onDispatchApprovalDecided,
  type Dispatch,
  type Rendered,
} from './create.js';
import { holdForReview, reconcileDispatch, recordAccepted, type DispatchDeps } from './reconcile.js';
import {
  dispatchChannel,
  gateTransport,
  launchCover,
  rendersMessage,
  type LaunchCover,
  toolChannelTransports,
  toolTransportError,
  noChannelTransport,
  type ChannelTransportResolver,
} from './channel.js';
import { CHANNEL_TOOL, type Channel, type NonEmailChannel } from '../gate/channels.js';
import type { ToolRuntime } from '../tools/install.js';
import {
  NOT_CONFIGURED,
  classifySendError,
  messageIdFor,
  noTransport,
  notConfigured,
  provesNotCharged,
  type ChannelAccount,
  type TransportResolver,
} from './transport.js';

export type { DispatchDeps } from './reconcile.js';

export const LEASE_MS = 120_000;
export const MAX_ATTEMPTS = 5;
/** Wait before asking the provider about an unknown outcome. */
export const RECONCILE_DELAY_MS = 60_000;
/**
 * Retry delay when the mailbox is paused, disconnected, failing SMTP or failing DNS at `execute`.
 * `mailboxes.resume` and a healthy `mailboxes.check` also re-enqueue the waiting dispatches.
 */
export const ACCOUNT_RETRY_MS = 3600_000;
/** `unavailable` (server unreachable) retries stop this long after the first one: `stale_retry`. */
export const STALE_RETRY_MS = 24 * 3600_000;
/** `hold_reason` of a dispatch failed after `STALE_RETRY_MS` of `unavailable` retries. */
export const STALE_RETRY = 'stale_retry';
/** A lease must have been expired this long before the sweep takes it (a scheduled reconcile goes first). */
export const SWEEP_GRACE_MS = 5 * 60_000;
/** At most this many orphaned dispatches are reconciled per workspace per sweep. */
export const SWEEP_BATCH = 100;

/** Gate reasons that only mean "not now" at `execute`: the dispatch stays `approved` and waits. */
const DEFERRABLE_AT_EXECUTE = new Set(['quiet_hours', 'account_cap', 'account_unhealthy', 'dns_failed']);
const MAILBOX_NOT_READY = new Set(['account_unhealthy', 'dns_failed']);

/**
 * Backoff after a `throttled`/`unavailable` failure: 30 s, 60 s, 120 s, … capped at 30 min.
 * `throttled` fails the dispatch after `MAX_ATTEMPTS`; `unavailable` (server unreachable) keeps retrying.
 */
export function backoffMs(attempt: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 30 * 60_000);
}

export interface DispatchPayload {
  workspaceId: string;
  dispatchId: string;
}

type Plan =
  | { kind: 'skip' }
  | { kind: 'reconcile' }
  | {
      kind: 'send';
      account: ChannelAccount;
      to: string;
      rendered: Rendered;
      messageId: string;
    }
  | {
      kind: 'send_channel';
      channel: NonEmailChannel;
      to: string;
      rendered: Rendered;
      idempotencyKey: string;
    };

const nowOf = (deps: Pick<DispatchDeps, 'clock'>) => deps.clock?.now() ?? new Date();

/** Start of the next local day in `tz` (DST-safe: hops 36 h from today's start, then floors). */
function nextLocalDay(at: Date, tz: string): Date {
  return startOfLocalDay(new Date(startOfLocalDay(at, tz).getTime() + 36 * 3600_000), tz);
}

async function defer(
  deps: DispatchDeps,
  tx: Tx,
  row: Dispatch,
  until: Date,
  reasons: { code: string; message?: string; unblock?: string }[],
): Promise<void> {
  await emitEvent(tx, row.workspaceId, {
    type: 'dispatch.deferred',
    actor: 'system',
    entityType: 'dispatch',
    entityId: row.id,
    payload: { dispatchId: row.id, deferUntil: until.toISOString(), reasons: reasons.map((r) => r.code) },
  });
  if (deps.enqueue) {
    await deps.enqueue(tx, QUEUES.dispatchSend, { workspaceId: row.workspaceId, dispatchId: row.id }, { startAfter: until });
  }
}

async function phaseOne(deps: DispatchDeps, workspaceId: string, dispatchId: string): Promise<Plan> {
  return withWorkspace(deps.db, workspaceId, async (tx) => {
    const now = nowOf(deps);
    let row: Dispatch;
    try {
      row = await lockDispatch(tx, dispatchId);
    } catch (err) {
      if (err instanceof ZtrError && err.code === 'not_found') return { kind: 'skip' };
      throw err;
    }
    if (row.state === 'sending') {
      const live = row.leaseOwner !== null && row.leaseUntil !== null && row.leaseUntil.getTime() > now.getTime();
      return live ? { kind: 'skip' } : { kind: 'reconcile' };
    }
    if (row.state !== 'approved') return { kind: 'skip' };

    // The approval must still bind to exactly this content, recipient and account.
    const [approval] = row.approvalId
      ? await tx.select().from(schema.approval).where(eq(schema.approval.id, row.approvalId))
      : [];
    if (!approval || approval.status !== 'approved' || approval.bindingHash !== currentBinding(row)) {
      if (approval && approval.status !== 'void') {
        await tx.update(schema.approval).set({ status: 'void' }).where(eq(schema.approval.id, approval.id));
      }
      await tx.update(schema.dispatch).set({ state: 'pending_approval' }).where(eq(schema.dispatch.id, row.id));
      return { kind: 'skip' };
    }

    // Non-email dispatches (provider `<channel>:<toolId>`) take their own path, through the same
    // gate; a provider naming no known channel is never sent.
    const channel = dispatchChannel(row.provider);
    if (channel === null) {
      await cancelDispatch(tx, row.id, `blocked: unknown channel provider "${row.provider}"`, 'system');
      return { kind: 'skip' };
    }
    if (channel !== 'email') return phaseOneChannel(deps, tx, row, channel, now);

    if (!row.personId || !row.contactPointId || !row.channelAccountId) {
      await cancelDispatch(tx, row.id, 'the person, recipient or mailbox no longer exists', 'system');
      return { kind: 'skip' };
    }
    if (!(await recheckLaunch(deps, tx, row, 'email', now))) return { kind: 'skip' };

    const gate = await evaluateGate(tx, 'execute', {
      personId: row.personId,
      contactPointId: row.contactPointId,
      channel: 'email',
      purpose: row.purpose as 'marketing' | 'service' | 'requested_reply',
      channelAccountId: row.channelAccountId,
      sendingTool: 'email',
      at: now,
      ...(row.maxCostMicros !== null ? { costMicros: row.maxCostMicros } : {}),
    });
    const settings = await loadPolicySettings(tx);
    if (!gate.allowed) {
      const deferrable = gate.reasons.every((r) => DEFERRABLE_AT_EXECUTE.has(r.code));
      if (!deferrable) {
        const blocking = gate.reasons.filter((r) => !DEFERRABLE_AT_EXECUTE.has(r.code));
        await cancelDispatch(tx, row.id, `blocked: ${blocking.map((r) => r.code).join(', ')}`, 'system');
        await emitEvent(tx, workspaceId, {
          type: 'dispatch.blocked',
          actor: 'system',
          entityType: 'dispatch',
          entityId: row.id,
          payload: { dispatchId: row.id, reasons: blocking },
        });
        return { kind: 'skip' };
      }
      let until = gate.deferUntil ?? now;
      if (gate.reasons.some((r) => r.code === 'account_cap')) {
        const next = nextLocalDay(now, settings.timezone);
        if (next > until) until = next;
      }
      if (gate.reasons.some((r) => MAILBOX_NOT_READY.has(r.code))) {
        const retry = new Date(now.getTime() + ACCOUNT_RETRY_MS);
        if (retry > until) until = retry;
      }
      await defer(deps, tx, row, until, gate.reasons);
      return { kind: 'skip' };
    }

    // Reserve mailbox capacity: the account row lock serialises concurrent reservations, and the
    // count (taken after the lock) includes every committed `sending` reservation.
    const [account] = await tx
      .select()
      .from(schema.channelAccount)
      .where(eq(schema.channelAccount.id, row.channelAccountId))
      .for('update');
    if (!account) {
      await cancelDispatch(tx, row.id, 'the mailbox no longer exists', 'system');
      return { kind: 'skip' };
    }
    const used = await countAccountSends(tx, account.id, capDayStart(now, settings));
    if (used >= account.dailyCap) {
      await defer(deps, tx, row, nextLocalDay(now, settings.timezone), [
        { code: 'account_cap', message: 'daily cap reached at reservation', unblock: '' },
      ]);
      return { kind: 'skip' };
    }
    // Recount the messages to this person under the account lock; the person's lock (always taken
    // after the account lock) also serialises sends to one person from two mailboxes.
    await lockPersonSends(tx, row.personId);
    const capped = await frequencyCapReason(tx, row.personId, now, 'email');
    if (capped) {
      await cancelDispatch(tx, row.id, `blocked: ${capped.code}`, 'system');
      await emitEvent(tx, workspaceId, {
        type: 'dispatch.blocked',
        actor: 'system',
        entityType: 'dispatch',
        entityId: row.id,
        payload: { dispatchId: row.id, reasons: [capped] },
      });
      return { kind: 'skip' };
    }

    const [cp] = await tx.select().from(schema.contactPoint).where(eq(schema.contactPoint.id, row.contactPointId));
    if (!cp) {
      await cancelDispatch(tx, row.id, 'the recipient no longer exists', 'system');
      return { kind: 'skip' };
    }

    const messageId = messageIdFor(row.id, account.address);
    await tx
      .update(schema.dispatch)
      .set({
        state: 'sending',
        leaseUntil: new Date(now.getTime() + LEASE_MS),
        leaseOwner: deps.leaseOwner ?? `worker:${process.pid}`,
        idempotencyKey: messageId,
        attempts: row.attempts + 1,
      })
      .where(eq(schema.dispatch.id, row.id));
    return {
      kind: 'send',
      account,
      to: cp.valueCanonical,
      rendered: (row.rendered ?? { subject: '', text: '' }) as Rendered,
      messageId,
    };
  });
}

/** Gate reasons that only mean "not now" at `execute` for a non-email dispatch (there is no mailbox). */
const CHANNEL_DEFERRABLE_AT_EXECUTE = new Set(['quiet_hours']);

/**
 * Phase 1 for a non-email dispatch, inside `phaseOne`'s transaction (the dispatch is locked and
 * its approval binding checked): resolve the channel's tool transport, re-run the gate at
 * `execute` with the channel and that transport (its preflight runs), recount the messages to the
 * person under their lock, and take the send lease.
 */
function channelMessage(row: Dispatch): { body: string; subject?: string } {
  const r = (row.rendered ?? { subject: '', text: '' }) as Rendered;
  return { body: r.text, ...(r.subject ? { subject: r.subject } : {}) };
}

/** A campaign launch step: a gate block skips that step for the person instead of stopping the campaign. */
const isLaunchStep = (row: Dispatch) => row.approvedByLaunchId !== null || row.operationId.startsWith('launch:');

/** How long a dispatch of a paused launch waits before it looks again (resume then just continues). */
export const LAUNCH_PAUSED_RETRY_MS = 15 * 60_000;

/**
 * A dispatch approved by its launch (any channel, email included) is sent only while that still
 * holds (`launchCover`: launch approved/running and approved by a person, recipient included, the
 * stored message unchanged and equal to this dispatch, and for email the same mailbox). A paused
 * launch defers it (it stays `approved`, so a resume just continues); a cancelled or finished
 * launch cancels it; any other change takes the launch's approval away and the message waits for
 * its own, which a person decides.
 */
async function recheckLaunch(deps: DispatchDeps, tx: Tx, row: Dispatch, channel: Channel, now: Date): Promise<boolean> {
  if (row.approvedByLaunchId === null) return true;
  const step = row.operationId.split(':');
  const position = Number(step[3]);
  const c: LaunchCover =
    row.personId && step[0] === 'launch' && Number.isInteger(position)
      ? await launchCover(tx, row.approvedByLaunchId, row.personId, position, channel)
      : { ok: false, reason: 'not_a_launch_step' };
  const sameSender = !c.ok || channel !== 'email' || c.message.senderRef === null || c.message.senderRef === row.channelAccountId;
  const same = c.ok && sameSender && c.message.contentHash === row.contentHash && rendersMessage((row.rendered ?? { subject: '', text: '' }) as Rendered, c.message);
  if (same) return true;
  const reason = c.ok ? 'launch_message_changed' : c.reason;
  if (!c.ok && c.status === 'paused') {
    await defer(deps, tx, row, new Date(now.getTime() + LAUNCH_PAUSED_RETRY_MS), [{ code: 'launch_paused' }]);
    return false;
  }
  if (!c.ok && (c.status === 'cancelled' || c.status === 'finished')) {
    await cancelDispatch(tx, row.id, `launch: ${reason}`, 'system');
    return false;
  }
  if (row.approvalId) await tx.update(schema.approval).set({ status: 'void' }).where(eq(schema.approval.id, row.approvalId));
  // The new ticket shows what the connected tool charges now; without that tool, core's own figure.
  const price = channel === 'email' ? undefined : await (deps.channelTransports ?? noChannelTransport)(tx, row.workspaceId, channel).then((t) => t.priceMicros, () => undefined);
  const approvalId = await insertPendingApproval(tx, row, 'system', now, price);
  await tx
    .update(schema.dispatch)
    .set({ state: 'pending_approval', approvalId, approvedByLaunchId: null, holdReason: `launch: ${reason}` })
    .where(eq(schema.dispatch.id, row.id));
  return false;
}

async function phaseOneChannel(deps: DispatchDeps, tx: Tx, row: Dispatch, channel: NonEmailChannel, now: Date): Promise<Plan> {
  if (!row.personId || !row.contactPointId) {
    await cancelDispatch(tx, row.id, 'the person or recipient no longer exists', 'system');
    return { kind: 'skip' };
  }
  if (!(await recheckLaunch(deps, tx, row, channel, now))) return { kind: 'skip' };
  let transport;
  try {
    transport = await (deps.channelTransports ?? noChannelTransport)(tx, row.workspaceId, channel);
  } catch (err) {
    const failure = classifySendError(err);
    if (failure.kind !== 'not_configured') throw err;
    await failDispatch(tx, row, NOT_CONFIGURED, { code: failure.code, reason: NOT_CONFIGURED, attempts: row.attempts, channel });
    return { kind: 'skip' };
  }

  const price = transport.priceMicros ?? 0;
  const maxCost = price > 0 ? price : row.maxCostMicros;
  const gate = await evaluateGate(tx, 'execute', {
    personId: row.personId,
    contactPointId: row.contactPointId,
    channel,
    purpose: row.purpose as 'marketing' | 'service' | 'requested_reply',
    sendingTool: CHANNEL_TOOL[channel],
    at: now,
    transport: gateTransport(transport),
    // The approved text (bound by the approval) goes to the preflight again at execute.
    message: channelMessage(row),
    // A paid message is checked at the server's price (what is reserved at send);
    // a maximum the requester stated only lowers what a ticket shows. The credits of a plan are no money spent.
    ...(maxCost !== null && transport.billing !== 'credits' ? { costMicros: maxCost } : {}),
  });
  if (!gate.allowed) {
    if (gate.reasons.every((r) => CHANNEL_DEFERRABLE_AT_EXECUTE.has(r.code))) {
      await defer(deps, tx, row, gate.deferUntil ?? now, gate.reasons);
      return { kind: 'skip' };
    }
    const blocking = gate.reasons.filter((r) => !CHANNEL_DEFERRABLE_AT_EXECUTE.has(r.code));
    if (price > 0 && blocking.every((r) => r.code === 'budget_exhausted')) {
      // Out of budget is "not now": the message stays approved and its launch pauses (reason budget).
      await refuseForBudget(deps, tx, row, channel, { reason: 'budget_exhausted', remainingMicros: 0, priceMicros: price }, false);
      return { kind: 'skip' };
    }
    if (isLaunchStep(row)) {
      // E.g. a WhatsApp template Meta paused since approval (the transport's preflight): this
      // message fails with the reason, nothing is sent, and the person's campaign goes on.
      await failDispatch(tx, row, `blocked: ${blocking.map((r) => r.code).join(', ')}`, {
        reasons: blocking,
        channel,
        skipStep: true,
        at: 'execute',
        enrollmentId: row.enrollmentId,
      });
      return { kind: 'skip' };
    }
    await cancelDispatch(tx, row.id, `blocked: ${blocking.map((r) => r.code).join(', ')}`, 'system');
    await emitEvent(tx, row.workspaceId, {
      type: 'dispatch.blocked',
      actor: 'system',
      entityType: 'dispatch',
      entityId: row.id,
      payload: { dispatchId: row.id, reasons: blocking, channel },
    });
    return { kind: 'skip' };
  }

  await lockPersonSends(tx, row.personId);
  const capped = await frequencyCapReason(tx, row.personId, now, CHANNEL_TOOL[channel]);
  if (capped) {
    await cancelDispatch(tx, row.id, `blocked: ${capped.code}`, 'system');
    await emitEvent(tx, row.workspaceId, {
      type: 'dispatch.blocked',
      actor: 'system',
      entityType: 'dispatch',
      entityId: row.id,
      payload: { dispatchId: row.id, reasons: [capped], channel },
    });
    return { kind: 'skip' };
  }

  const [cp] = await tx.select().from(schema.contactPoint).where(eq(schema.contactPoint.id, row.contactPointId));
  if (!cp) {
    await cancelDispatch(tx, row.id, 'the recipient no longer exists', 'system');
    return { kind: 'skip' };
  }
  // Stable per dispatch, so a provider that dedupes on it never delivers one dispatch twice.
  const idempotencyKey = `dispatch:${row.id}`;
  await tx
    .update(schema.dispatch)
    .set({
      state: 'sending',
      leaseUntil: new Date(now.getTime() + LEASE_MS),
      leaseOwner: deps.leaseOwner ?? `worker:${process.pid}`,
      idempotencyKey,
      attempts: row.attempts + 1,
    })
    .where(eq(schema.dispatch.id, row.id));
  return {
    kind: 'send_channel',
    channel,
    to: cp.valueCanonical,
    rendered: (row.rendered ?? { subject: '', text: '' }) as Rendered,
    idempotencyKey,
  };
}

/** Why a paid message was not sent: the cap its reservation would pass. */
interface BudgetRefusal {
  reason: string;
  remainingMicros: number;
  priceMicros: number;
}

/**
 * A paid message whose reservation was refused (or whose gate check at execute found no budget):
 * nothing was sent, so the dispatch stays (or goes back to) `approved`, the attempt not counted. A launch's message pauses its launch
 * with reason `budget` (`campaign_launch.paused` once: pausing a paused launch emits nothing);
 * resuming it after the cap is raised sends from this message on. A single message is retried
 * after the UTC day turns.
 */
async function refuseForBudget(deps: DispatchDeps, tx: Tx, row: Dispatch, channel: string, b: BudgetRefusal, leased = true): Promise<void> {
  if (leased) {
    await tx
      .update(schema.dispatch)
      .set({ state: 'approved', leaseUntil: null, leaseOwner: null, attempts: Math.max(0, row.attempts - 1) })
      .where(eq(schema.dispatch.id, row.id));
  }
  await emitEvent(tx, row.workspaceId, {
    type: 'dispatch.deferred',
    actor: 'system',
    entityType: 'dispatch',
    entityId: row.id,
    payload: { dispatchId: row.id, reasons: ['budget'], budgetReason: b.reason, priceMicros: b.priceMicros, remainingMicros: b.remainingMicros, channel },
  });
  if (row.approvedByLaunchId !== null) {
    const [l] = await tx.select({ status: schema.campaignLaunch.status }).from(schema.campaignLaunch).where(eq(schema.campaignLaunch.id, row.approvedByLaunchId));
    if (l && (l.status === 'running' || l.status === 'approved')) await pauseLaunch(tx, row.approvedByLaunchId, 'system', 'budget');
    return;
  }
  if (deps.enqueue) {
    const now = nowOf(deps);
    const nextDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    await deps.enqueue(tx, QUEUES.dispatchSend, { workspaceId: row.workspaceId, dispatchId: row.id }, { startAfter: nextDay });
  }
}

/** Longest reason of a provider that is kept on a dispatch. */
const REASON_MAX = 500;

/** `what`, then the provider's own reason: on one line, without stored secrets, cut when it is very long. */
function withReason(what: string, message: string): string {
  const why = String(redact(message)).replace(/\s+/g, ' ').trim();
  if (why === '') return what;
  return `${what}: ${why.length > REASON_MAX ? `${why.slice(0, REASON_MAX)}…` : why}`;
}

/**
 * Phases 2 and 3 for a non-email dispatch: call the tool transport, then record the outcome.
 * Throttled/unavailable → back to `approved` with backoff (failed after `MAX_ATTEMPTS`);
 * not_configured → failed; a refusal → held for review; an unknown outcome → held for review
 * (tool transports cannot be asked about a message, so a human decides; never a blind resend).
 */
async function sendChannelDispatch(
  deps: DispatchDeps,
  workspaceId: string,
  dispatchId: string,
  plan: Extract<Plan, { kind: 'send_channel' }>,
): Promise<void> {
  let outcome: { ok: true; providerRef: string } | { ok: false; err: unknown } | { ok: false; budget: BudgetRefusal };
  try {
    outcome = await withWorkspace(deps.db, workspaceId, async (tx) => {
      const bound = await (deps.channelTransports ?? noChannelTransport)(tx, workspaceId, plan.channel);
      const transport = bound.transport;
      // A paid message reserves the server's price first, on its own committed
      // connection; a refused reservation sends nothing (the launch is paused below).
      const price = bound.priceMicros ?? 0;
      let reservationId: string | null = null;
      if (price > 0) {
        const r = await reserve(deps.db, workspaceId, { kind: 'send', micros: price, toolId: bound.toolId, provider: bound.providerId, billing: bound.billing ?? 'money' });
        if (!r.ok) return { ok: false as const, budget: { reason: r.reason, remainingMicros: r.remainingMicros, priceMicros: price } };
        reservationId = r.reservationId;
      }
      const call = bound.open();
      let free = false;
      try {
        const r = await transport.send(
          call.ctx,
          { to: plan.to, ...(plan.rendered.subject ? { subject: plan.rendered.subject } : {}), body: plan.rendered.text },
          { idempotencyKey: plan.idempotencyKey },
        );
        return { ok: true as const, providerRef: r.externalId };
      } catch (e) {
        const err = toolTransportError(e);
        free = provesNotCharged(err);
        return { ok: false as const, err };
      } finally {
        if (reservationId !== null) {
          // Settled with what the provider reported, else at the price. Zero only when the message
          // certainly did not go out: an outcome that is not known may have been billed.
          const rep = call.reported?.() ?? { costMicros: 0, units: {} };
          await settle(deps.db, workspaceId, reservationId, {
            kind: 'provider',
            toolId: bound.toolId,
            provider: bound.providerId,
            units: rep.units,
            costMicros: rep.costMicros > 0 ? rep.costMicros : free ? 0 : price,
          });
        } else await call.settle();
      }
    });
  } catch (err) {
    outcome = { ok: false, err };
  }

  await withWorkspace(deps.db, workspaceId, async (tx) => {
    const now = nowOf(deps);
    const row = await lockDispatch(tx, dispatchId);
    if (outcome.ok) {
      await recordAccepted(tx, row, outcome.providerRef, now, 'system');
      return;
    }
    if (row.state !== 'sending' || row.idempotencyKey !== plan.idempotencyKey) return;
    if ('budget' in outcome) {
      await refuseForBudget(deps, tx, row, plan.channel, outcome.budget);
      return;
    }
    const failure = classifySendError(outcome.err);
    if (failure.kind === 'not_configured') {
      await failDispatch(tx, row, NOT_CONFIGURED, { code: failure.code, reason: NOT_CONFIGURED, attempts: row.attempts, channel: plan.channel });
      return;
    }
    if (failure.kind === 'retryable') {
      if (row.attempts >= MAX_ATTEMPTS) {
        await failDispatch(tx, row, withReason(`provider ${failure.code} after ${row.attempts} attempts`, failure.message), {
          code: failure.code,
          attempts: row.attempts,
          channel: plan.channel,
        });
        return;
      }
      await tx
        .update(schema.dispatch)
        .set({ state: 'approved', leaseUntil: null, leaseOwner: null })
        .where(eq(schema.dispatch.id, row.id));
      if (deps.enqueue) {
        await deps.enqueue(tx, QUEUES.dispatchSend, { workspaceId, dispatchId: row.id }, { startAfter: new Date(now.getTime() + backoffMs(row.attempts)) });
      }
      return;
    }
    if (failure.kind === 'rejected') {
      await holdForReview(tx, row, withReason(`provider refused the message (${failure.code})`, failure.message), 'system');
      return;
    }
    await holdForReview(tx, row, `outcome unknown: the ${plan.channel} transport cannot look up sent messages`, 'system');
  });
}

/**
 * Worker for `QUEUES.dispatchSend`. Sends an `approved` dispatch at most once per attempt and
 * records the outcome; a `sending` dispatch whose lease expired goes to `reconcileDispatch`.
 */
export async function sendDispatch(deps: DispatchDeps, workspaceId: string, dispatchId: string): Promise<void> {
  const plan = await phaseOne(deps, workspaceId, dispatchId);
  if (plan.kind === 'skip') return;
  if (plan.kind === 'reconcile') return reconcileDispatch(deps, workspaceId, dispatchId);
  if (plan.kind === 'send_channel') return sendChannelDispatch(deps, workspaceId, dispatchId, plan);

  let outcome: { ok: true; providerRef: string } | { ok: false; err: unknown };
  try {
    const transport = await (deps.transport ?? noTransport)(plan.account);
    const r = await transport.send({
      account: plan.account,
      to: plan.to,
      subject: plan.rendered.subject,
      text: plan.rendered.text,
      ...(plan.rendered.html !== undefined ? { html: plan.rendered.html } : {}),
      headers: { 'Message-ID': plan.messageId },
      messageId: plan.messageId,
    });
    outcome = { ok: true, providerRef: r.providerRef };
  } catch (err) {
    outcome = { ok: false, err };
  }

  await withWorkspace(deps.db, workspaceId, async (tx) => {
    const now = nowOf(deps);
    const row = await lockDispatch(tx, dispatchId);
    if (outcome.ok) {
      // The provider accepted the bytes: that is the truth even if the lease ran out meanwhile.
      // The mailbox is locked first, as in phase 1: recording the message refers to it, and two sends from one
      // mailbox that end together would otherwise wait for each other.
      await markSmtpReachable(tx, plan.account.id, true, now);
      await recordAccepted(tx, row, outcome.providerRef, now, 'system');
      return;
    }
    // Only the holder of this attempt may settle a failure.
    if (row.state !== 'sending' || row.idempotencyKey !== plan.messageId) return;
    const failure = classifySendError(outcome.err);
    if (failure.kind === 'not_configured') {
      // No transport or no connection settings: waiting never fixes that, so fail now (no retry
      // loop) and let Today say that no sending account is connected.
      await markSendNotConfigured(tx, plan.account.id, now, failure.message);
      await failDispatch(tx, row, NOT_CONFIGURED, { code: failure.code, reason: NOT_CONFIGURED, attempts: row.attempts });
      return;
    }
    if (failure.kind === 'retryable') {
      // `unavailable` means the mail server could not be reached, so it never saw the message:
      // the mailbox shows unhealthy in Today and the dispatch keeps waiting (backoff capped at
      // 30 min) instead of spending its attempts and failing during an outage, for 24 h at most.
      const outage = failure.code === 'unavailable';
      if (outage) await markSmtpReachable(tx, plan.account.id, false, now, failure.message);
      const retrySince = outage ? (row.retrySince ?? now) : row.retrySince;
      if (outage && now.getTime() - retrySince!.getTime() >= STALE_RETRY_MS) {
        await failDispatch(tx, row, STALE_RETRY, { code: failure.code, reason: STALE_RETRY, attempts: row.attempts });
        return;
      }
      if (!outage && row.attempts >= MAX_ATTEMPTS) {
        await tx
          .update(schema.dispatch)
          .set({
            state: 'failed',
            leaseUntil: null,
            leaseOwner: null,
            holdReason: withReason(`provider ${failure.code} after ${row.attempts} attempts`, failure.message),
          })
          .where(eq(schema.dispatch.id, row.id));
        await emitEvent(tx, workspaceId, {
          type: 'dispatch.failed',
          actor: 'system',
          entityType: 'dispatch',
          entityId: row.id,
          payload: { dispatchId: row.id, code: failure.code, attempts: row.attempts },
        });
        return;
      }
      await tx
        .update(schema.dispatch)
        .set({ state: 'approved', leaseUntil: null, leaseOwner: null, retrySince })
        .where(eq(schema.dispatch.id, row.id));
      if (deps.enqueue) {
        await deps.enqueue(
          tx,
          QUEUES.dispatchSend,
          { workspaceId, dispatchId: row.id },
          { startAfter: new Date(now.getTime() + backoffMs(row.attempts)) },
        );
      }
      return;
    }
    if (failure.kind === 'rejected') {
      await holdForReview(tx, row, withReason(`provider refused the message (${failure.code})`, failure.message), 'system');
      return;
    }
    // Unknown outcome: release the lease and ask the provider later. Never resend blindly.
    await tx
      .update(schema.dispatch)
      .set({ leaseOwner: null, leaseUntil: now })
      .where(eq(schema.dispatch.id, row.id));
    if (deps.enqueue) {
      await deps.enqueue(
        tx,
        QUEUES.dispatchReconcile,
        { workspaceId, dispatchId: row.id },
        { startAfter: new Date(now.getTime() + RECONCILE_DELAY_MS) },
      );
    }
  });
}

/** Marks a locked `sending` dispatch `failed` with `hold_reason` = `reason` and emits `dispatch.failed`. */
async function failDispatch(tx: Tx, row: Dispatch, reason: string, payload: Record<string, unknown>): Promise<void> {
  await tx
    .update(schema.dispatch)
    .set({ state: 'failed', leaseUntil: null, leaseOwner: null, holdReason: reason })
    .where(eq(schema.dispatch.id, row.id));
  await emitEvent(tx, row.workspaceId, {
    type: 'dispatch.failed',
    actor: 'system',
    entityType: 'dispatch',
    entityId: row.id,
    payload: { dispatchId: row.id, ...payload },
  });
}

/**
 * Records on the mailbox that nothing is set up to send from it (`health.smtpSend` =
 * `not_configured`), which Today shows as "No sending account is connected". A later accepted
 * send clears it.
 */
async function markSendNotConfigured(tx: Tx, accountId: string, now: Date, why: string): Promise<void> {
  const [acc] = await tx
    .select({ health: schema.channelAccount.health })
    .from(schema.channelAccount)
    .where(eq(schema.channelAccount.id, accountId))
    .for('update');
  if (!acc) return;
  const prev = (acc.health ?? {}) as Record<string, unknown>;
  const health = { ...prev, smtpSend: NOT_CONFIGURED, lastError: why, checkedAt: now.toISOString() };
  await tx.update(schema.channelAccount).set({ health, updatedAt: now }).where(eq(schema.channelAccount.id, accountId));
}

/**
 * Records whether the mailbox's mail server answered the last send (`health.smtpSend`), which
 * Today lists as unhealthy. It does not block the gate: the next attempt is the health probe.
 */
async function markSmtpReachable(tx: Tx, accountId: string, ok: boolean, now: Date, why?: string): Promise<void> {
  const [acc] = await tx
    .select({ health: schema.channelAccount.health })
    .from(schema.channelAccount)
    .where(eq(schema.channelAccount.id, accountId))
    .for('update');
  if (!acc) return;
  const prev = (acc.health ?? {}) as Record<string, unknown>;
  if (ok && prev.smtpSend !== 'unreachable' && prev.smtpSend !== NOT_CONFIGURED) return;
  const health = ok
    ? { ...prev, smtpSend: 'ok', smtpUnreachableSince: null }
    : {
        ...prev,
        smtpSend: 'unreachable',
        smtpUnreachableSince: prev.smtpSend === 'unreachable' ? (prev.smtpUnreachableSince ?? now.toISOString()) : now.toISOString(),
        lastError: why ?? null,
        checkedAt: now.toISOString(),
      };
  await tx.update(schema.channelAccount).set({ health, updatedAt: now }).where(eq(schema.channelAccount.id, accountId));
}

// ---------------------------------------------------------------------------------------------------------------
// Owner mail: an email to a workspace owner about their workspace (today: email notifications), not outreach to a
// person. It goes only to the current sign-in address of an owner of that workspace (`ownerSignInAddress` in
// email/owner-mail.ts), read here before a place is taken and again by the transport's `sendToOwner` before it
// connects. It has no person and no contact point, so the person-level gate (erasure, suppression,
// permission, frequency cap) does not apply; the mailbox-level part does, here, under the same channel_account row
// lock as a dispatch reservation: the mailbox must not be paused, disconnected, waiting for a new sign-in or failing
// its SMTP check, its DNS must not be failing, and its daily cap must have room. A sent (or uncertain) mail counts
// toward that cap (`countAccountSends` reads `notification_delivery.channel_account_id` / `reserved_at`); a definite
// failure releases the reservation.
// Routes: only `mailbox` today (oldest connected mailbox that passes the checks). A non-mailbox email provider
// (an API sender) would be another `OwnerMailRoute` kind picked in `pickOwnerMailRoute`, behind this same entry point.
// ---------------------------------------------------------------------------------------------------------------

export interface OwnerMail {
  workspaceId: string;
  /** The notification delivery this mail carries: the reservation's row and the Message-ID seed. */
  deliveryId: string;
  /** Whom the caller means. Refused (`not_owner_address`) unless it is an owner's sign-in address now. */
  to: string;
  subject: string;
  text: string;
}

export type OwnerMailRoute = { kind: 'mailbox'; channelAccountId: string };

export type OwnerMailRefusal = 'not_owner_address' | 'not_configured' | 'no_mailbox' | 'account_unhealthy' | 'dns_failed' | 'account_cap';

export type OwnerMailResult =
  | { status: 'sent'; route: OwnerMailRoute }
  | { status: 'uncertain'; route: OwnerMailRoute }
  /** Nothing was sent and no place is taken: not an owner's address, or no route passed the checks. */
  | { status: 'refused'; code: OwnerMailRefusal; reason: string }
  /** The route refused the message; its reservation was released. */
  | { status: 'failed'; route: OwnerMailRoute; reason: string };

export interface OwnerMailDeps {
  db: Db;
  /** Mail transports by mailbox kind (the app's `message.send@1` resolver). */
  transport?: TransportResolver;
  clock?: { now(): Date };
}

/** Why a mailbox may not send right now (the gate's `account_unhealthy` / `dns_failed`), or null. */
function mailboxNotReady(a: ChannelAccount): { code: 'account_unhealthy' | 'dns_failed'; reason: string } | null {
  if (a.status === 'paused') return { code: 'account_unhealthy', reason: 'the mailbox is paused' };
  if (a.status === 'disconnected') return { code: 'account_unhealthy', reason: 'the mailbox is disconnected' };
  if (a.status === 'needs_reauth') return { code: 'account_unhealthy', reason: 'the mailbox must be reconnected' };
  const health = a.health as { smtp?: string; dns?: { mx?: boolean; spf?: string } } | null | undefined;
  if (health?.smtp === 'failed') return { code: 'account_unhealthy', reason: 'the mailbox failed its last SMTP check' };
  if (health?.dns && (health.dns.mx === false || health.dns.spf === 'missing')) {
    return { code: 'dns_failed', reason: "the mailbox's domain fails its DNS check" };
  }
  return null;
}

type OwnerMailPick = { route: OwnerMailRoute; account: ChannelAccount } | { code: OwnerMailRefusal; reason: string };

/**
 * Picks and reserves the route, in one transaction: the oldest mailbox that is ready, locked `FOR UPDATE`, with room
 * under its daily cap (counted after the lock); the reservation is stamped on the delivery before commit. When none
 * passes, the oldest mailbox's reason is returned. An address that is not an owner's takes no place at all.
 */
async function pickOwnerMailRoute(deps: OwnerMailDeps, mail: OwnerMail, now: Date): Promise<OwnerMailPick> {
  return withWorkspace(deps.db, mail.workspaceId, async (tx) => {
    if (!(await ownerSignInAddress(tx, mail.workspaceId, mail.to))) return { code: NOT_OWNER_ADDRESS, reason: NOT_OWNER_ADDRESS_MESSAGE };
    const ca = schema.channelAccount;
    const all = await tx.select().from(ca).orderBy(asc(ca.createdAt), asc(ca.id));
    if (all.length === 0) return { code: 'no_mailbox', reason: 'no mailbox is connected' };
    const settings = await loadPolicySettings(tx);
    const dayStart = capDayStart(now, settings);
    let first: { code: OwnerMailRefusal; reason: string } | null = null;
    for (const candidate of all) {
      const [account] = await tx.select().from(ca).where(eq(ca.id, candidate.id)).for('update');
      if (!account) continue;
      const notReady = mailboxNotReady(account);
      if (notReady) {
        first ??= notReady;
        continue;
      }
      const used = await countAccountSends(tx, account.id, dayStart);
      if (used >= account.dailyCap) {
        first ??= { code: 'account_cap', reason: `the mailbox reached its daily cap (${account.dailyCap})` };
        continue;
      }
      const nd = schema.notificationDelivery;
      await tx.update(nd).set({ channelAccountId: account.id, reservedAt: now }).where(eq(nd.id, mail.deliveryId));
      return { route: { kind: 'mailbox', channelAccountId: account.id }, account };
    }
    return first ?? { code: 'no_mailbox', reason: 'no mailbox is connected' };
  });
}

/**
 * Sends one owner mail: picks and reserves a route (see above), sends through it outside any transaction, and on a
 * definite failure releases the reservation. `outcome_unknown` from the transport is `uncertain` (kept counted).
 */
export async function sendOwnerMail(deps: OwnerMailDeps, mail: OwnerMail): Promise<OwnerMailResult> {
  if (!deps.transport) return { status: 'refused', code: 'not_configured', reason: 'no mail transport is configured' };
  const now = deps.clock?.now() ?? new Date();
  const pick = await pickOwnerMailRoute(deps, mail, now);
  if (!('route' in pick)) return { status: 'refused', code: pick.code, reason: pick.reason };
  const { route, account } = pick;
  try {
    const transport = await deps.transport(account);
    if (!transport.sendToOwner) throw notConfigured(`the transport of ${account.kind} mailboxes cannot send owner mail`);
    const messageId = messageIdFor(mail.deliveryId, account.address);
    await transport.sendToOwner({ account, to: mail.to, subject: mail.subject, text: mail.text, messageId });
    return { status: 'sent', route };
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'outcome_unknown') return { status: 'uncertain', route };
    await withWorkspace(deps.db, mail.workspaceId, async (tx) => {
      const nd = schema.notificationDelivery;
      await tx
        .update(nd)
        .set({ channelAccountId: null, reservedAt: null })
        .where(and(eq(nd.id, mail.deliveryId), eq(nd.channelAccountId, account.id)));
    });
    // No longer an owner since the place was taken.
    if (isNotOwnerAddress(err)) return { status: 'refused', code: NOT_OWNER_ADDRESS, reason: NOT_OWNER_ADDRESS_MESSAGE };
    return { status: 'failed', route, reason: 'the mailbox did not accept the message' };
  }
}

/**
 * Re-enqueues every `approved` dispatch of a mailbox (after `mailboxes.resume` or a healthy
 * `mailboxes.check`), so sends deferred while it was paused or unhealthy go out now rather than
 * at their next hourly retry. Duplicate jobs are harmless: `phaseOne` skips non-`approved` rows.
 */
export async function requeueMailboxDispatches(
  tx: Tx,
  workspaceId: string,
  channelAccountId: string,
  enqueue: NonNullable<DispatchDeps['enqueue']>,
): Promise<number> {
  const d = schema.dispatch;
  const rows = await tx
    .select({ id: d.id })
    .from(d)
    .where(and(eq(d.channelAccountId, channelAccountId), eq(d.state, 'approved')));
  for (const r of rows) await enqueue(tx, QUEUES.dispatchSend, { workspaceId, dispatchId: r.id });
  return rows.length;
}

/**
 * One `dispatch.sweep` run: in every workspace, hands each `sending` dispatch whose lease expired
 * at least `SWEEP_GRACE_MS` ago to `reconcileDispatch` (ask the provider by Message-ID; never a
 * blind resend). Returns how many it reconciled.
 */
export async function sweepDispatches(deps: DispatchDeps, now: Date = nowOf(deps)): Promise<number> {
  const cutoff = new Date(now.getTime() - SWEEP_GRACE_MS);
  const workspaces = await deps.db.select({ id: schema.organization.id }).from(schema.organization);
  const sweepDeps: DispatchDeps = { ...deps, clock: { now: () => now } };
  let n = 0;
  for (const { id: workspaceId } of workspaces) {
    const d = schema.dispatch;
    const rows = await withWorkspace(deps.db, workspaceId, (tx) =>
      tx
        .select({ id: d.id })
        .from(d)
        .where(and(eq(d.state, 'sending'), or(isNull(d.leaseUntil), lte(d.leaseUntil, cutoff))))
        .limit(SWEEP_BATCH),
    );
    for (const r of rows) {
      try {
        await reconcileDispatch(sweepDeps, workspaceId, r.id);
        n++;
      } catch (err) {
        console.error(`[dispatch.sweep] reconcile of ${r.id} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return n;
}

export interface DispatchWorkerDeps extends WorkerDeps {
  db: Db;
  clock?: { now(): Date };
  transport?: TransportResolver;
  /** Non-email transports; defaults to the channel tools' `message.send@1` when `tools` is set. */
  channelTransports?: ChannelTransportResolver;
  modules?: ToolRuntime;
}

/**
 * Registers the `dispatchSend` and `dispatchReconcile` workers, the `dispatch.sweep` job (every
 * 5 min), and the `approval.decided`
 * subscriber that moves an approved dispatch on, plus the `mailbox.resumed`/`mailbox.checked`
 * subscribers that re-enqueue sends waiting on that mailbox. Returns a function that undoes them.
 */
export async function registerDispatchWorkers(deps: DispatchWorkerDeps): Promise<() => Promise<void>> {
  const enqueue = enqueueWith(deps.boss);
  const d: DispatchDeps = {
    db: deps.db,
    enqueue,
    ...(deps.transport ? { transport: deps.transport } : {}),
    ...(deps.clock ? { clock: deps.clock } : {}),
  };
  const channelTransports =
    deps.channelTransports ??
    (deps.modules ? toolChannelTransports({ modules: deps.modules, ...(deps.clock ? { clock: deps.clock } : {}) }) : undefined);
  if (channelTransports) d.channelTransports = channelTransports;
  const offApproval = subscribe('approval.decided', (tx, event) =>
    onDispatchApprovalDecided(tx, (event.payload ?? {}) as { approvalId?: string; kind?: string; status?: string }, enqueue),
  );
  const onMailbox = (requireActive: boolean) => async (tx: Tx, event: { workspaceId: string; payload: unknown }) => {
    const p = (event.payload ?? {}) as { id?: string; status?: string };
    if (!p.id || (requireActive && p.status !== 'active')) return;
    await requeueMailboxDispatches(tx, event.workspaceId, p.id, enqueue);
  };
  const offResumed = subscribe('mailbox.resumed', onMailbox(false));
  const offChecked = subscribe('mailbox.checked', onMailbox(true));
  const off = () => {
    offApproval();
    offResumed();
    offChecked();
  };
  await registerWorker<DispatchPayload>(deps, QUEUES.dispatchSend, (p) => sendDispatch(d, p.workspaceId, p.dispatchId));
  await registerWorker<DispatchPayload>(deps, QUEUES.dispatchReconcile, (p) =>
    reconcileDispatch(d, p.workspaceId, p.dispatchId),
  );
  // System queue: the scheduled job carries no workspace; the sweep visits every workspace.
  await deps.boss.work(QUEUES.dispatchSweep, { batchSize: 1 }, async () => {
    await sweepDispatches(d);
  });
  await deps.boss.schedule(QUEUES.dispatchSweep, '*/5 * * * *', {});
  return async () => {
    off();
    await deps.boss.offWork(QUEUES.dispatchSend);
    await deps.boss.offWork(QUEUES.dispatchReconcile);
    await deps.boss.offWork(QUEUES.dispatchSweep);
  };
}
