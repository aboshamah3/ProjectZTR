// Pull-based campaign dispatcher.
//
// No job is ever enqueued per future step. Enrollments carry `next_run_at`; one `accountTick`
// per active mailbox per minute pulls the due ones, bounded by what the mailbox may still send
// today, and turns each email step into a dispatch (which then goes through the gate and the
// two-phase send). When a dispatch is accepted, a subscriber moves the enrollment to its next
// step and sets the next `next_run_at` (waits get 0–20 % jitter).
//
// Every step kind (`advance`): `email` and `wait` as above; `whatsapp_template`,
// `telegram_message` and `call` become a non-email dispatch through the channel tool's
// `message.send@1` transport (approved by the launch when it covers the stored message, else one by
// one; the gate runs at enroll and again at execute); `linkedin_task` adds a task through the
// LinkedIn tool's `task.queue@1` and goes on without waiting; a `skipped` message goes on at once.
// Every step of a reviewed launch is claimed under `launch:<launchId>:<personId>:<stepPosition>`.
import { createHash } from 'node:crypto';
import { and, asc, eq, gt, isNotNull, lte, sql } from 'drizzle-orm';
import type { PgBoss } from 'pg-boss';
import { ZtrError } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { capDayStart, loadPolicySettings } from '../gate/gate.js';
import { countAccountSends } from '../gate/caps.js';
import { systemPrincipal } from '../auth/principal.js';
import { createDispatch } from '../dispatch/create.js';
import {
  createChannelDispatch,
  launchOperationId,
  launchTransportBody,
  toolChannelTransports,
  toolTaskQueues,
  type ChannelTransportResolver,
  type TaskQueueResolver,
} from '../dispatch/channel.js';
import type { NonEmailChannel } from '../gate/channels.js';
import type { ToolRuntime } from '../tools/install.js';
import { syncAccountMailbox, type AccountSyncers } from '../email/imap-sync.js';
import { emitEvent } from '../registry/events.js';
import { canonicalJson } from '../registry/idempotency.js';
import type { EnqueueInTx } from '../registry/execute.js';
import { assertWorkspacePayload, enqueueWith } from '../jobs/boss.js';
import { QUEUES } from '../jobs/queues.js';
import { subscribe } from '../jobs/outbox-relay.js';
import { prepareStep, transition, type Enrollment } from './enrollment.js';
import { loadFrozenStep, stepChannel } from './review.js';

/** Most enrollments one tick claims, whatever the remaining quota. */
export const TICK_BATCH = 5;
/** Upper bound of the random extra added to a wait (fraction of the wait). */
export const WAIT_JITTER = 0.2;
/**
 * How far a gate deferral (quiet hours, frequency or account cap, or a transiently unhealthy or
 * DNS-failing mailbox at creation) pushes the step.
 */
export const DEFER_MS = 3600_000;

const HOUR_MS = 3600_000;
const ACTOR = 'system:dispatcher';
/** Gate reasons that only mean "not now": the step is retried later instead of pausing. */
const DEFERRABLE = new Set(['quiet_hours', 'frequency_cap', 'account_cap', 'account_unhealthy', 'dns_failed']);
/** Dispatch states after which the step counts as sent. */
const SENT = new Set(['accepted', 'delivered', 'bounced']);
/** Dispatch states after which the step will never be sent. */
const DEAD = new Set(['cancelled', 'failed', 'voided']);

export interface DispatcherDeps {
  db: Db;
  /** Enqueues `dispatchSend` for auto-approved dispatches (and reconciliation for the sweeper). */
  enqueue?: EnqueueInTx;
  clock?: { now(): Date };
  /** Random source in [0, 1) for wait jitter (tests pin it). */
  random?: () => number;
  /** Mailbox reply syncs by kind (tests replace them; default: IMAP, Gmail API, Microsoft Graph). */
  syncers?: Partial<AccountSyncers>;
  /** Non-email transports for WhatsApp, Telegram and call steps. Without them those steps wait for a person. */
  channelTransports?: ChannelTransportResolver;
  /** The LinkedIn tool's task queue for `linkedin_task` steps. Without it those steps wait for a person. */
  taskQueue?: TaskQueueResolver;
}

/** Most steps one enrollment runs in one tick (skipped messages and tasks go on at once). */
export const INLINE_STEPS_MAX = 20;

type Step = typeof schema.campaignStep.$inferSelect;

export const operationIdFor = (e: Pick<Enrollment, 'id' | 'campaignVersion' | 'stepPosition'>): string =>
  `${e.id}:${e.campaignVersion}:${e.stepPosition}`;

const expecting = (dispatchId: string) => `dispatch:${dispatchId}`;

/** Hash of a step's templates, matched against `auto_send_limit.template_hash`. */
export function stepTemplateHash(step: Pick<Step, 'subjectTemplate' | 'bodyTemplate'>): string {
  return createHash('sha256')
    .update(canonicalJson({ subject: step.subjectTemplate ?? null, body: step.bodyTemplate ?? null }))
    .digest('hex');
}

/**
 * Today's used capacity of a mailbox: accepted and reserved (`sending`) sends counted by
 * `countAccountSends`, plus dispatches created today that wait for approval or for the send
 * worker (they will take capacity as soon as they are sent).
 */
async function usedToday(tx: Tx, channelAccountId: string, dayStart: Date): Promise<number> {
  const sent = await countAccountSends(tx, channelAccountId, dayStart);
  const res = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from dispatch d
    where d.channel_account_id = ${channelAccountId}::uuid
      and d.state in ('pending_approval', 'approved')
      and d.created_at >= ${dayStart.toISOString()}::timestamptz`);
  return sent + Number(res.rows[0]?.n ?? 0);
}

async function loadStep(tx: Tx, e: Enrollment, position: number): Promise<Step | undefined> {
  const [step] = await tx
    .select()
    .from(schema.campaignStep)
    .where(
      and(
        eq(schema.campaignStep.campaignId, e.campaignId),
        eq(schema.campaignStep.campaignVersion, e.campaignVersion),
        eq(schema.campaignStep.position, position),
      ),
    )
    .limit(1);
  return step;
}

async function complete(tx: Tx, e: Enrollment, why: 'deadline' | 'last_step'): Promise<void> {
  const ok = await transition(tx, e.id, { state: e.state, version: e.version }, {
    state: 'completed',
    nextRunAt: null,
    expectedTransition: null,
  });
  if (!ok) return;
  await emitEvent(tx, e.workspaceId, {
    type: 'enrollment.completed',
    actor: ACTOR,
    entityType: 'enrollment',
    entityId: e.id,
    payload: { enrollmentId: e.id, personId: e.personId, campaignId: e.campaignId, reason: why },
  });
}

async function pause(tx: Tx, e: Enrollment, reason: string): Promise<void> {
  const ok = await transition(tx, e.id, { state: e.state, version: e.version }, {
    state: 'paused',
    pausedReason: reason,
    nextRunAt: null,
    expectedTransition: null,
  });
  if (!ok) return;
  await emitEvent(tx, e.workspaceId, {
    type: 'enrollment.paused',
    actor: ACTOR,
    entityType: 'enrollment',
    entityId: e.id,
    payload: { enrollmentId: e.id, personId: e.personId, reason },
  });
}

/**
 * Moves an enrollment past the step it just sent. The next step is due now when it is an email;
 * a wait is applied at once (position after the wait, `next_run_at` = now + wait + 0–20 %).
 * No next step → `completed`.
 */
export async function advanceAfterSend(tx: Tx, e: Enrollment, now: Date, random: () => number = Math.random): Promise<void> {
  const next = await loadStep(tx, e, e.stepPosition + 1);
  if (!next) return complete(tx, e, 'last_step');
  let stepPosition = next.position;
  let nextRunAt = now;
  if (next.kind === 'wait') {
    const waitMs = (next.waitHours ?? 0) * HOUR_MS;
    const jitter = Math.min(Math.max(random(), 0), 1) * WAIT_JITTER;
    stepPosition = next.position + 1;
    nextRunAt = new Date(now.getTime() + Math.round(waitMs * (1 + jitter)));
  }
  await transition(tx, e.id, { state: e.state, version: e.version }, { stepPosition, nextRunAt, expectedTransition: null });
}

async function bestEmail(tx: Tx, personId: string): Promise<string | null> {
  const [cp] = await tx
    .select({ id: schema.contactPoint.id })
    .from(schema.contactPoint)
    .where(and(eq(schema.contactPoint.personId, personId), eq(schema.contactPoint.kind, 'email')))
    .orderBy(sql`(${schema.contactPoint.verificationState} = 'valid') desc`, asc(schema.contactPoint.createdAt))
    .limit(1);
  return cp?.id ?? null;
}

type StepRun = 'done' | 'continue';

/** The event that tells the launch a recipient skipped a step, and why; nobody is dropped silently. */
async function recipientSkipped(tx: Tx, e: Enrollment, reasons: string[]): Promise<void> {
  if (!e.launchId) return;
  await emitEvent(tx, e.workspaceId, {
    type: 'campaign_launch.recipient_skipped',
    actor: ACTOR,
    entityType: 'campaign_launch',
    entityId: e.launchId,
    payload: { launchId: e.launchId, enrollmentId: e.id, personId: e.personId, stepPosition: e.stepPosition, reasons },
  });
}

/**
 * Runs the enrollment's due step and, while a step goes on at once (a skipped message, a LinkedIn
 * task), the steps after it, at most `INLINE_STEPS_MAX`. Runs inside the tick transaction, on a
 * row the tick locked; every move is a compare-and-set `transition`.
 */
export async function advance(tx: Tx, e: Enrollment, ctx: { deps: DispatcherDeps; now: Date }): Promise<void> {
  let cur: Enrollment | undefined = e;
  for (let n = 0; n < INLINE_STEPS_MAX && cur; n++) {
    if ((await runEnrollment(tx, ctx.deps, cur, ctx.now)) !== 'continue') return;
    [cur] = await tx.select().from(schema.enrollment).where(eq(schema.enrollment.id, cur.id)).limit(1);
    if (!cur || cur.state !== 'active' || !cur.nextRunAt || cur.nextRunAt.getTime() > ctx.now.getTime()) return;
  }
}

/** Handles one claimed enrollment inside the tick transaction. */
async function runEnrollment(tx: Tx, deps: DispatcherDeps, e: Enrollment, now: Date): Promise<StepRun> {
  if (e.deadlineAt && e.deadlineAt.getTime() <= now.getTime()) {
    await complete(tx, e, 'deadline');
    return 'done';
  }
  const step = await loadStep(tx, e, e.stepPosition);
  if (!step) {
    await complete(tx, e, 'last_step');
    return 'done';
  }

  if (step.kind === 'wait') {
    await transition(tx, e.id, { state: e.state, version: e.version }, {
      stepPosition: step.position + 1,
      nextRunAt: new Date(now.getTime() + (step.waitHours ?? 0) * HOUR_MS),
    });
    return 'done';
  }

  const [campaign] = await tx
    .select({ purpose: schema.campaign.purpose, delivery: schema.campaign.delivery })
    .from(schema.campaign)
    .where(eq(schema.campaign.id, e.campaignId))
    .limit(1);
  // A reviewed launch's senders decide who sends (its mailbox enrollments are core's, whatever
  // `campaign.delivery` says); only an enrollment without one keeps the legacy rule: on a
  // `sequencer` campaign the sequencer sends its steps.
  if (campaign?.delivery !== 'native' && !(await reviewedLaunchOf(tx, e.launchId))) return 'done';
  const purpose = (campaign?.purpose as 'marketing' | 'service' | 'requested_reply' | null) ?? 'marketing';

  if (step.kind !== 'email') return runToolStep(tx, deps, e, step, purpose, now);
  await runEmailStep(tx, deps, e, step, purpose, now);
  return 'done';
}

/** True when `launchId` names a reviewed launch (a content hash a person approved). */
async function reviewedLaunchOf(tx: Tx, launchId: string | null): Promise<boolean> {
  if (!launchId) return false;
  const [l] = await tx
    .select({ id: schema.campaignLaunch.id })
    .from(schema.campaignLaunch)
    .where(and(eq(schema.campaignLaunch.id, launchId), isNotNull(schema.campaignLaunch.contentHash)))
    .limit(1);
  return !!l;
}

async function runEmailStep(
  tx: Tx,
  deps: DispatcherDeps,
  e: Enrollment,
  step: Step,
  purpose: 'marketing' | 'service' | 'requested_reply',
  now: Date,
): Promise<void> {
  // A reviewed launch's enrollment sends the stored, approved message and never renders again
  // again; an enrollment without one (no launch, or a launch from before review) keeps the
  // old render path until it finishes.
  const frozen = await loadFrozenStep(tx, e);
  let rendered: { subject: string; text: string };
  let templateHash: string;
  if (frozen.kind === 'legacy') {
    const prepared = await prepareStep(tx, e.id);
    if (prepared.kind !== 'rendered') return; // `review` already paused it for a human
    rendered = { subject: prepared.subject, text: prepared.text };
    templateHash = stepTemplateHash(step);
  } else if (frozen.kind === 'skip') {
    return advanceAfterSend(tx, e, now, deps.random);
  } else if (frozen.kind === 'hold') {
    return pause(tx, e, `launch: ${frozen.reason}`);
  } else {
    if (frozen.senderRef !== null && frozen.senderRef !== e.channelAccountId) return pause(tx, e, 'launch: sender_changed');
    rendered = { subject: frozen.subject ?? '', text: frozen.body };
    templateHash = frozen.contentHash;
  }
  const contactPointId = await bestEmail(tx, e.personId);
  if (!contactPointId) return pause(tx, e, 'no_email');

  let created: { dispatchId: string; state: string };
  try {
    // A savepoint, so a failure inside one creation never poisons the other claims.
    created = await tx.transaction((sp) =>
      createDispatch(
        sp,
        {
          operationId: frozen.kind === 'legacy' ? operationIdFor(e) : launchOperationId(e.launchId!, e.personId, e.stepPosition),
          personId: e.personId,
          contactPointId,
          channelAccountId: e.channelAccountId!,
          enrollmentId: e.id,
          purpose,
          rendered,
          templateHash,
        },
        systemPrincipal(e.workspaceId),
        { now, ...(deps.enqueue ? { enqueue: deps.enqueue } : {}) },
      ),
    );
  } catch (err) {
    if (!(err instanceof ZtrError)) throw err;
    if (err.code === 'blocked_by_policy') {
      const codes = ((err.details as { reasons?: { code: string }[] } | undefined)?.reasons ?? []).map((r) => r.code);
      if (codes.length > 0 && codes.every((c) => DEFERRABLE.has(c))) {
        await transition(tx, e.id, { state: e.state, version: e.version }, { nextRunAt: new Date(now.getTime() + DEFER_MS) });
        return;
      }
      // The gate at send time skipped an approved recipient (unsubscribed or bounced since the
      // approval): nothing is sent to them, and the launch records why.
      if (frozen.kind === 'ready') await recipientSkipped(tx, e, codes);
      return pause(tx, e, `blocked: ${codes.join(', ') || 'policy'}`);
    }
    return pause(tx, e, `dispatch_failed: ${err.code}`);
  }

  // An idempotent repeat may hand back a dispatch that already settled.
  if (SENT.has(created.state)) return advanceAfterSend(tx, e, now, deps.random);
  if (DEAD.has(created.state)) return pause(tx, e, `dispatch_${created.state}`);
  await transition(tx, e.id, { state: e.state, version: e.version }, {
    expectedTransition: expecting(created.dispatchId),
    nextRunAt: null,
  });
}

/**
 * A WhatsApp, Telegram, call or LinkedIn-task step. Only a reviewed launch carries one (its stored
 * message is what goes out); a recipient review skipped moves on at once.
 */
async function runToolStep(
  tx: Tx,
  deps: DispatcherDeps,
  e: Enrollment,
  step: Step,
  purpose: 'marketing' | 'service' | 'requested_reply',
  now: Date,
): Promise<StepRun> {
  const frozen = await loadFrozenStep(tx, e);
  if (frozen.kind === 'skip') {
    await advanceAfterSend(tx, e, now, deps.random);
    return 'continue';
  }
  if (frozen.kind === 'legacy') {
    await pause(tx, e, `step_kind_not_supported:${step.kind}`); // a tool step is only sent from a reviewed launch
    return 'done';
  }
  if (frozen.kind === 'hold') {
    await pause(tx, e, `launch: ${frozen.reason}`);
    return 'done';
  }
  const m = schema.campaignLaunchMessage;
  const [msg] = await tx
    .select()
    .from(m)
    .where(and(eq(m.launchId, e.launchId!), eq(m.personId, e.personId), eq(m.stepPosition, e.stepPosition)))
    .limit(1);
  if (!msg) {
    await pause(tx, e, 'launch: no_reviewed_message');
    return 'done';
  }
  const operationId = launchOperationId(e.launchId!, e.personId, e.stepPosition);

  if (step.kind === 'linkedin_task') return runTaskStep(tx, deps, e, msg, operationId, now);

  const channel = stepChannel(step.kind) as NonEmailChannel | null;
  if (!deps.channelTransports || (channel !== 'whatsapp' && channel !== 'telegram' && channel !== 'voice')) {
    await pause(tx, e, `step_kind_not_supported:${step.kind}`);
    return 'done';
  }
  let created: { dispatchId: string; state: string };
  try {
    created = await tx.transaction((sp) =>
      createChannelDispatch(
        sp,
        {
          operationId,
          personId: e.personId,
          channel,
          purpose,
          text: launchTransportBody(msg),
          payload: msg.payload ?? null,
          enrollmentId: e.id,
          launch: { launchId: e.launchId!, stepPosition: e.stepPosition },
          recordBlocked: true,
        },
        systemPrincipal(e.workspaceId),
        { now, transports: deps.channelTransports!, ...(deps.enqueue ? { enqueue: deps.enqueue } : {}) },
      ),
    );
  } catch (err) {
    if (!(err instanceof ZtrError)) throw err;
    if (err.code === 'blocked_by_policy') {
      // Only "not now" reaches here (quiet hours): try again later.
      await transition(tx, e.id, { state: e.state, version: e.version }, { nextRunAt: new Date(now.getTime() + DEFER_MS) });
      return 'done';
    }
    if (err.code === 'invalid_input') {
      // No contact point for the channel any more: this person skips the step and goes on.
      await recipientSkipped(tx, e, [`no_${channel}_contact`]);
      await advanceAfterSend(tx, e, now, deps.random);
      return 'continue';
    }
    await pause(tx, e, `dispatch_failed: ${err.code}`);
    return 'done';
  }

  if (SENT.has(created.state)) {
    await advanceAfterSend(tx, e, now, deps.random);
    return 'done';
  }
  if (DEAD.has(created.state)) {
    const [row] = await tx.select({ holdReason: schema.dispatch.holdReason }).from(schema.dispatch).where(eq(schema.dispatch.id, created.dispatchId));
    if (created.state === 'failed' && row?.holdReason?.startsWith('blocked:')) {
      // The gate (or the transport's preflight, e.g. a template Meta paused) refused this message:
      // it is recorded failed with the reason, and the campaign goes on.
      await recipientSkipped(tx, e, row.holdReason.slice('blocked:'.length).split(',').map((c) => c.trim()).filter(Boolean));
      await advanceAfterSend(tx, e, now, deps.random);
      return 'continue';
    }
    await pause(tx, e, `dispatch_${created.state}`);
    return 'done';
  }
  await transition(tx, e.id, { state: e.state, version: e.version }, {
    expectedTransition: expecting(created.dispatchId),
    nextRunAt: null,
  });
  return 'done';
}

/** A LinkedIn task step: one task for a person to do by hand, then the campaign goes on (nothing is sent). */
async function runTaskStep(
  tx: Tx,
  deps: DispatcherDeps,
  e: Enrollment,
  msg: typeof schema.campaignLaunchMessage.$inferSelect,
  operationId: string,
  now: Date,
): Promise<StepRun> {
  if (!deps.taskQueue) {
    await pause(tx, e, 'step_kind_not_supported:linkedin_task');
    return 'done';
  }
  const p = (msg.payload ?? {}) as { kind?: unknown; note?: unknown };
  let queued: { taskId: string; toolId: string };
  try {
    // A savepoint: the task (written through the tool store in this transaction) and the move to
    // the next step commit together, so a crash before the commit leaves neither (no second task).
    queued = await tx.transaction(async (sp) => {
      const q = await deps.taskQueue!(sp, e.workspaceId);
      const note = typeof p.note === 'string' && p.note !== '' ? p.note : (msg.body ?? '');
      const r = await q.enqueue({
        personId: e.personId,
        kind: typeof p.kind === 'string' && p.kind !== '' ? p.kind : 'linkedin',
        dueAt: now.toISOString(),
        ...(note ? { note: note.slice(0, 1000) } : {}),
      });
      return { taskId: r.taskId, toolId: q.toolId };
    });
  } catch (err) {
    if (!(err instanceof ZtrError)) throw err;
    await pause(tx, e, `task_failed: ${err.code}`);
    return 'done';
  }
  await emitEvent(tx, e.workspaceId, {
    type: 'campaign_launch.task_queued',
    actor: ACTOR,
    entityType: 'campaign_launch',
    entityId: e.launchId!,
    payload: { launchId: e.launchId, enrollmentId: e.id, personId: e.personId, stepPosition: e.stepPosition, operationId, taskId: queued.taskId, toolId: queued.toolId },
  });
  await advanceAfterSend(tx, e, now, deps.random);
  return 'continue';
}

/**
 * Re-queues reconciliation for this mailbox's `sending` dispatches whose lease ran out while a
 * sender still owned it (the worker died between the send and recording the outcome). The
 * owner is cleared so each orphan is handed to reconciliation once.
 */
export async function sweepExpiredLeases(deps: DispatcherDeps, workspaceId: string, channelAccountId: string, now: Date): Promise<number> {
  if (!deps.enqueue) return 0;
  const enqueue = deps.enqueue;
  return withWorkspace(deps.db, workspaceId, async (tx) => {
    const d = schema.dispatch;
    const rows = await tx
      .select({ id: d.id })
      .from(d)
      .where(and(eq(d.channelAccountId, channelAccountId), eq(d.state, 'sending'), isNotNull(d.leaseOwner), lte(d.leaseUntil, now)))
      .for('update', { skipLocked: true });
    for (const r of rows) {
      await tx.update(d).set({ leaseOwner: null }).where(eq(d.id, r.id));
      await enqueue(tx, QUEUES.dispatchReconcile, { workspaceId, dispatchId: r.id });
    }
    return rows.length;
  });
}

/**
 * One dispatcher tick for one mailbox. Skips unless the account is `active`; claims at most
 * `min(daily_cap − used today, 5)` due enrollments (`FOR UPDATE SKIP LOCKED`, oldest first),
 * syncing the mailbox first when a follow-up (step > 0) is due so a reply stops it.
 */
export async function accountTick(
  deps: DispatcherDeps,
  workspaceId: string,
  channelAccountId: string,
  now: Date,
): Promise<{ claimed: number }> {
  await sweepExpiredLeases(deps, workspaceId, channelAccountId, now);

  const en = schema.enrollment;
  // Native campaigns, and reviewed launches whatever the campaign's legacy `delivery` says (below).
  const due = and(
    eq(en.channelAccountId, channelAccountId),
    eq(en.state, 'active'),
    lte(en.nextRunAt, now),
    // A reviewed launch (content hash set) is claimed whatever `campaign.delivery` says: its senders
    // decide, and a launch a sequencing tool sends has no mailbox on its enrollments, so it is never
    // in a mailbox tick (no double send). Enrollments without one keep the `native`-only rule.
    sql`(exists (select 1 from ${schema.campaign} j where j.id = ${en.campaignId} and j.delivery = 'native')
         or exists (select 1 from ${schema.campaignLaunch} rl where rl.id = ${en.launchId} and rl.content_hash is not null))`,
    // An enrollment of a launch is claimed only while its launch may send: a paused or cancelled
    // launch holds everyone in it, people enrolled before the pause included.
    sql`(${en.launchId} is null or exists (select 1 from ${schema.campaignLaunch} l where l.id = ${en.launchId} and l.status in ('approved', 'running')))`,
  );

  const pre = await withWorkspace(deps.db, workspaceId, async (tx) => {
    const [account] = await tx.select().from(schema.channelAccount).where(eq(schema.channelAccount.id, channelAccountId));
    if (!account || account.status !== 'active') return null;
    const settings = await loadPolicySettings(tx);
    const remaining = account.dailyCap - (await usedToday(tx, channelAccountId, capDayStart(now, settings)));
    if (remaining <= 0) return null;
    const [followUp] = await tx.select({ id: en.id }).from(en).where(and(due, gt(en.stepPosition, 0))).limit(1);
    return { followUpDue: !!followUp, kind: account.kind };
  });
  if (!pre) return { claimed: 0 };

  // Read replies before any follow-up goes out. IMAP is never held open inside a transaction.
  let synced = true;
  if (pre.followUpDue) {
    try {
      // Through the mailbox's own API: Gmail and Microsoft 365 have no IMAP connection.
      await syncAccountMailbox(
        { db: deps.db, ...(deps.clock ? { clock: deps.clock } : {}) },
        workspaceId,
        { id: channelAccountId, kind: pre.kind },
        deps.syncers,
      );
    } catch (err) {
      synced = false;
      console.error(`[dispatcher] mailbox sync of ${channelAccountId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return withWorkspace(deps.db, workspaceId, async (tx) => {
    // The account row lock serialises ticks of one mailbox so two can never overrun its quota.
    const [account] = await tx
      .select()
      .from(schema.channelAccount)
      .where(eq(schema.channelAccount.id, channelAccountId))
      .for('update');
    if (!account || account.status !== 'active') return { claimed: 0 };
    const settings = await loadPolicySettings(tx);
    const remaining = account.dailyCap - (await usedToday(tx, channelAccountId, capDayStart(now, settings)));
    const n = Math.min(remaining, TICK_BATCH);
    if (n <= 0) return { claimed: 0 };
    // Without a fresh sync only first steps may go: a follow-up could reach someone who replied.
    const where = synced ? due : and(due, eq(en.stepPosition, 0));
    const rows = await tx.select().from(en).where(where).orderBy(asc(en.nextRunAt)).limit(n).for('update', { skipLocked: true });
    for (const e of rows) await advance(tx, e, { deps, now });
    return { claimed: rows.length };
  });
}

// ---- Subscribers and workers ----------------------------------------------------------------

async function enrollmentExpecting(tx: Tx, dispatchId: unknown): Promise<Enrollment | null> {
  if (typeof dispatchId !== 'string') return null;
  const en = schema.enrollment;
  const [e] = await tx
    .select()
    .from(en)
    .where(and(eq(en.expectedTransition, expecting(dispatchId)), eq(en.state, 'active')))
    .limit(1);
  return e ?? null;
}

export interface DispatcherSubscriberOpts {
  clock?: { now(): Date };
  random?: () => number;
}

/**
 * `dispatch.accepted` advances the enrollment that waits for that dispatch; `dispatch.cancelled`
 * and `dispatch.failed` pause it for a human. Returns an unsubscribe function.
 */
export function registerDispatcherSubscribers(opts: DispatcherSubscriberOpts = {}): () => void {
  const now = () => opts.clock?.now() ?? new Date();
  const dispatchIdOf = (p: unknown) => (p as { dispatchId?: unknown } | null)?.dispatchId;
  const offs = [
    subscribe('dispatch.accepted', async (tx, event) => {
      const e = await enrollmentExpecting(tx, dispatchIdOf(event.payload));
      if (e) await advanceAfterSend(tx, e, now(), opts.random);
    }),
    ...(['dispatch.cancelled', 'dispatch.failed'] as const).map((topic) =>
      subscribe(topic, async (tx, event) => {
        const e = await enrollmentExpecting(tx, dispatchIdOf(event.payload));
        if (!e) return;
        const p = (event.payload ?? {}) as { skipStep?: unknown; reasons?: { code?: unknown }[] };
        if (topic === 'dispatch.failed' && p.skipStep === true) {
          // A launch step the gate refused at send time: recorded failed, the person goes on.
          const codes = (Array.isArray(p.reasons) ? p.reasons : []).map((r) => String(r?.code ?? '')).filter(Boolean);
          await recipientSkipped(tx, e, codes);
          await advanceAfterSend(tx, e, now(), opts.random);
          return;
        }
        await pause(tx, e, topic === 'dispatch.cancelled' ? 'dispatch_cancelled' : 'dispatch_failed');
      }),
    ),
  ];
  return () => offs.forEach((off) => off());
}

export interface DispatcherWorkerDeps {
  boss: PgBoss;
  db: Db;
  clock?: { now(): Date };
  /** Tool runtime: with it, tool steps reach the channel tools' transports and the LinkedIn task queue. */
  modules?: ToolRuntime;
}

interface TickPayload {
  workspaceId: string;
  channelAccountId: string;
}

/**
 * Registers the subscribers and the `accountTick` worker, and schedules it every minute. The
 * scheduled job carries no workspace and fans out one job per active account
 * (`singletonKey` = account id). Returns a function that undoes it.
 */
export async function registerDispatcher(deps: DispatcherWorkerDeps): Promise<() => Promise<void>> {
  const d: DispatcherDeps = { db: deps.db, enqueue: enqueueWith(deps.boss), ...(deps.clock ? { clock: deps.clock } : {}) };
  if (deps.modules) {
    const router = { modules: deps.modules, ...(deps.clock ? { clock: deps.clock } : {}) };
    d.channelTransports = toolChannelTransports(router);
    d.taskQueue = toolTaskQueues(router);
  }
  const offSubs = registerDispatcherSubscribers(deps.clock ? { clock: deps.clock } : {});
  await deps.boss.work(QUEUES.accountTick, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      const data = (job.data ?? {}) as Partial<TickPayload>;
      if (!data.workspaceId) {
        await fanOutTicks(deps);
        continue;
      }
      assertWorkspacePayload(job.data, QUEUES.accountTick);
      if (typeof data.channelAccountId !== 'string') continue;
      await accountTick(d, data.workspaceId, data.channelAccountId, deps.clock?.now() ?? new Date());
    }
  });
  await deps.boss.schedule(QUEUES.accountTick, '* * * * *', {});
  return async () => {
    offSubs();
    await deps.boss.offWork(QUEUES.accountTick);
  };
}

async function fanOutTicks(deps: DispatcherWorkerDeps): Promise<void> {
  const workspaces = await deps.db.select({ id: schema.organization.id }).from(schema.organization);
  for (const { id: workspaceId } of workspaces) {
    const accounts = await withWorkspace(deps.db, workspaceId, (tx) =>
      tx.select({ id: schema.channelAccount.id }).from(schema.channelAccount).where(eq(schema.channelAccount.status, 'active')),
    );
    for (const a of accounts) {
      await deps.boss.send(QUEUES.accountTick, { workspaceId, channelAccountId: a.id } satisfies TickPayload, {
        singletonKey: a.id,
        singletonSeconds: 60,
      });
    }
  }
}
