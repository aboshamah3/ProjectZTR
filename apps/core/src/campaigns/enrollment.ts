// Enrollment state machine: compare-and-set transitions, gated enrollment, goal exit.
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { ZtrError, type Principal } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { evaluateGate, type GateReason } from '../gate/gate.js';
import { displayFields } from '../people/assertions.js';
import { emitEvent } from '../registry/events.js';
import { subscribe } from '../jobs/outbox-relay.js';
import { MissingVariablesError, renderStep } from './render.js';
import { personAliases } from '../permission/ledger.js';
import { cancelDispatch, OPEN_STATES } from '../dispatch/create.js';
import { cancelDelegated } from '../sequence/host.js';
import { DELEGATED_PROVIDER } from '../sequence/delegate.js';
import { CAMPAIGN_LAUNCH_FINISHED, type CampaignLaunchFinishedPayload } from '../runs/events.js';

export type Enrollment = typeof schema.enrollment.$inferSelect;
export type EnrollmentState = Enrollment['state'];

export const LIVE_STATES = ['active', 'paused'] as const satisfies readonly EnrollmentState[];
export const TERMINAL_STATES = ['completed', 'exited_goal', 'exited_reply', 'exited_unsub', 'exited_bounce', 'failed'] as const satisfies readonly EnrollmentState[];

/** Gate reasons plus the campaign-level reasons that can skip a person at enroll time. */
export type SkipReason = GateReason | 'no_email' | 'person_not_found' | 'already_enrolled' | 'reentry_not_allowed';

/**
 * Compare-and-set: applies `to` (and bumps `version`) only while the row is still at
 * `from.state` / `from.version`. Returns false when another writer got there first.
 */
export async function transition(
  tx: Tx,
  enrollmentId: string,
  from: { state: EnrollmentState; version: number },
  to: Partial<Omit<Enrollment, 'id' | 'workspaceId' | 'version' | 'createdAt'>>,
): Promise<boolean> {
  const rows = await tx
    .update(schema.enrollment)
    .set({ ...to, version: from.version + 1, updatedAt: new Date() })
    .where(
      and(
        eq(schema.enrollment.id, enrollmentId),
        eq(schema.enrollment.state, from.state),
        eq(schema.enrollment.version, from.version),
      ),
    )
    .returning({ id: schema.enrollment.id, workspaceId: schema.enrollment.workspaceId, launchId: schema.enrollment.launchId });
  const row = rows[0];
  if (!row) return false;
  // Whichever path ends a launch's last enrollment (last step, reply, bounce, unsubscribe,
  // goal, removal...) finishes the launch, so the check lives here and not at each call site.
  if (row.launchId && to.state !== undefined && TERMINAL.has(to.state)) await finishLaunchIfDone(tx, row.workspaceId, row.launchId);
  return true;
}

const TERMINAL: ReadonlySet<string> = new Set(TERMINAL_STATES);
const FAILED_ENDS: ReadonlySet<string> = new Set(['failed', 'exited_bounce']);
const LAUNCH_ACTOR = 'system:dispatcher';

/**
 * When every enrollment of a running launch has reached a terminal state, the launch moves
 * `running → finished` and `campaign_launch.finished` is emitted. The compare-and-set on the status makes
 * it happen once, whichever enrollment ends last. `transition()` calls it for every terminal state;
 * code that ends enrollments without `transition()` calls it itself. A running launch without any
 * enrollment (everybody was left out) is done too.
 */
export async function finishLaunchIfDone(tx: Tx, workspaceId: string, launchId: string): Promise<boolean> {
  const en = schema.enrollment;
  const states = await tx.select({ state: en.state, n: sql<number>`count(*)::int` }).from(en).where(eq(en.launchId, launchId)).groupBy(en.state);
  if (states.some((r) => !TERMINAL.has(r.state))) return false;
  const l = schema.campaignLaunch;
  const now = new Date();
  const [moved] = await tx
    .update(l)
    .set({ status: 'finished', finishedAt: now, updatedAt: now })
    .where(and(eq(l.id, launchId), eq(l.status, 'running')))
    .returning({ id: l.id, campaignId: l.campaignId });
  if (!moved) return false;
  const r = schema.campaignLaunchRecipient;
  const [left] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(r)
    .where(and(eq(r.launchId, launchId), inArray(r.state, ['excluded', 'removed'])));
  const payload: CampaignLaunchFinishedPayload = {
    launchId,
    campaignId: moved.campaignId,
    sent: states.filter((s) => !FAILED_ENDS.has(s.state)).reduce((a, s) => a + Number(s.n), 0),
    failed: states.filter((s) => FAILED_ENDS.has(s.state)).reduce((a, s) => a + Number(s.n), 0),
    skipped: Number(left?.n ?? 0),
  };
  await emitEvent(tx, workspaceId, {
    type: CAMPAIGN_LAUNCH_FINISHED,
    actor: LAUNCH_ACTOR,
    entityType: 'campaign_launch',
    entityId: launchId,
    payload,
  });
  return true;
}

export interface EnrollInput {
  campaignId: string;
  personIds: string[];
  channelAccountId: string;
}

export interface EnrollResult {
  enrolled: number;
  enrollmentIds: string[];
  skipped: { personId: string; reasons: SkipReason[] }[];
}

const DAY_MS = 24 * 3600 * 1000;

/**
 * Enrolls people into the active version of a campaign. Each person goes through the policy
 * gate at `enroll`; blocked people are returned with their reasons. A live enrollment blocks
 * a second one; after exit a person may re-enter only when the campaign's `reentry` is
 * `after_exit`.
 */
export async function enroll(
  tx: Tx,
  i: EnrollInput,
  principal: Principal,
  opts: { now?: Date } = {},
): Promise<EnrollResult> {
  const now = opts.now ?? new Date();
  const [campaign] = await tx.select().from(schema.campaign).where(eq(schema.campaign.id, i.campaignId)).limit(1);
  if (!campaign) throw new ZtrError('not_found', `campaign "${i.campaignId}" not found`);
  if (campaign.status !== 'active') throw new ZtrError('conflict', `campaign is ${campaign.status}; activate it before enrolling`);
  const [account] = await tx
    .select({ id: schema.channelAccount.id })
    .from(schema.channelAccount)
    .where(eq(schema.channelAccount.id, i.channelAccountId))
    .limit(1);
  if (!account) throw new ZtrError('not_found', `channel account "${i.channelAccountId}" not found`);
  const steps = await tx
    .select({ position: schema.campaignStep.position })
    .from(schema.campaignStep)
    .where(and(eq(schema.campaignStep.campaignId, campaign.id), eq(schema.campaignStep.campaignVersion, campaign.version)))
    .orderBy(asc(schema.campaignStep.position));
  if (steps.length === 0) throw new ZtrError('conflict', 'campaign has no steps at its active version');

  const result: EnrollResult = { enrolled: 0, enrollmentIds: [], skipped: [] };
  const seen = new Set<string>();
  for (const personId of i.personIds) {
    if (seen.has(personId)) continue;
    seen.add(personId);
    const skip = (...reasons: SkipReason[]) => result.skipped.push({ personId, reasons });

    const [p] = await tx.select({ id: schema.person.id }).from(schema.person).where(eq(schema.person.id, personId)).limit(1);
    if (!p) {
      skip('person_not_found');
      continue;
    }
    const prior = await tx
      .select({ state: schema.enrollment.state })
      .from(schema.enrollment)
      .where(and(eq(schema.enrollment.personId, personId), eq(schema.enrollment.campaignId, campaign.id)));
    if (prior.some((r) => (LIVE_STATES as readonly string[]).includes(r.state))) {
      skip('already_enrolled');
      continue;
    }
    if (prior.length > 0 && campaign.reentry === 'never') {
      skip('reentry_not_allowed');
      continue;
    }
    const [cp] = await tx
      .select({ id: schema.contactPoint.id })
      .from(schema.contactPoint)
      .where(and(eq(schema.contactPoint.personId, personId), eq(schema.contactPoint.kind, 'email')))
      .orderBy(sql`(${schema.contactPoint.verificationState} = 'valid') desc`, asc(schema.contactPoint.createdAt))
      .limit(1);
    if (!cp) {
      skip('no_email');
      continue;
    }
    const gate = await evaluateGate(tx, 'enroll', {
      personId,
      contactPointId: cp.id,
      channel: 'email',
      purpose: (campaign.purpose as 'marketing' | 'service' | 'requested_reply' | null) ?? 'marketing',
      channelAccountId: i.channelAccountId,
      at: now,
    });
    if (!gate.allowed) {
      skip(...gate.reasons.map((r) => r.code));
      continue;
    }
    const [row] = await tx
      .insert(schema.enrollment)
      .values({
        workspaceId: sql`current_setting('app.workspace_id')` as unknown as string,
        personId,
        campaignId: campaign.id,
        campaignVersion: campaign.version,
        channelAccountId: i.channelAccountId,
        state: 'active',
        stepPosition: steps[0]!.position,
        nextRunAt: now,
        deadlineAt: campaign.expiresAfterDays ? new Date(now.getTime() + campaign.expiresAfterDays * DAY_MS) : null,
      })
      .returning({ id: schema.enrollment.id, workspaceId: schema.enrollment.workspaceId });
    await emitEvent(tx, row!.workspaceId, {
      type: 'enrollment.created',
      actor: principal.id,
      entityType: 'enrollment',
      entityId: row!.id,
      payload: { enrollmentId: row!.id, campaignId: campaign.id, campaignVersion: campaign.version, personId },
    });
    result.enrolled++;
    result.enrollmentIds.push(row!.id);
  }
  return result;
}

/** Template values for a person and sender; absent values are left out, never blanked. */
export async function loadStepVars(tx: Tx, personId: string, channelAccountId: string | null): Promise<Record<string, string>> {
  const vars: Record<string, string> = {};
  const fields = await displayFields(tx, 'person', personId);
  const first = fields.first_name?.value;
  if (typeof first === 'string' && first.trim()) vars.first_name = first.trim();
  let company = typeof fields.company?.value === 'string' ? fields.company.value.trim() : '';
  if (!company) {
    const [org] = await tx
      .select({ name: schema.organizationRecord.name })
      .from(schema.affiliation)
      .innerJoin(schema.organizationRecord, eq(schema.organizationRecord.id, schema.affiliation.organizationId))
      .where(eq(schema.affiliation.personId, personId))
      .orderBy(desc(schema.affiliation.isPrimary), desc(schema.affiliation.createdAt))
      .limit(1);
    company = org?.name?.trim() ?? '';
  }
  if (company) vars.company = company;
  if (channelAccountId) {
    const [acc] = await tx
      .select({ displayName: schema.channelAccount.displayName })
      .from(schema.channelAccount)
      .where(eq(schema.channelAccount.id, channelAccountId))
      .limit(1);
    if (acc?.displayName?.trim()) vars.sender_name = acc.displayName.trim();
  }
  return vars;
}

export type PreparedStep =
  | { kind: 'rendered'; subject: string; text: string; stepPosition: number }
  | { kind: 'review'; missing: string[] }
  | { kind: 'none' };

/**
 * Renders the enrollment's current email step. When a variable has no value the enrollment is
 * paused for human review (`paused_reason = needs_review: …`) and nothing is rendered.
 */
export async function prepareStep(tx: Tx, enrollmentId: string): Promise<PreparedStep> {
  const [e] = await tx.select().from(schema.enrollment).where(eq(schema.enrollment.id, enrollmentId)).limit(1);
  if (!e) throw new ZtrError('not_found', `enrollment "${enrollmentId}" not found`);
  if (e.state !== 'active') return { kind: 'none' };
  const [step] = await tx
    .select()
    .from(schema.campaignStep)
    .where(
      and(
        eq(schema.campaignStep.campaignId, e.campaignId),
        eq(schema.campaignStep.campaignVersion, e.campaignVersion),
        eq(schema.campaignStep.position, e.stepPosition),
      ),
    )
    .limit(1);
  if (!step || step.kind !== 'email') return { kind: 'none' };
  const vars = await loadStepVars(tx, e.personId, e.channelAccountId);
  try {
    const out = renderStep(step, vars);
    return { kind: 'rendered', ...out, stepPosition: step.position };
  } catch (err) {
    if (!(err instanceof MissingVariablesError)) throw err;
    const moved = await transition(tx, e.id, { state: e.state, version: e.version }, {
      state: 'paused',
      pausedReason: `needs_review: missing ${err.missing.join(', ')}`,
      nextRunAt: null,
    });
    if (moved) {
      await emitEvent(tx, e.workspaceId, {
        type: 'enrollment.needs_review',
        actor: 'system',
        entityType: 'enrollment',
        entityId: e.id,
        payload: { enrollmentId: e.id, personId: e.personId, missing: err.missing },
      });
    }
    return { kind: 'review', missing: err.missing };
  }
}

/** Ends live enrollments of `personId` whose campaign names `topic` as its `goal_event`. */
export async function exitGoal(tx: Tx, workspaceId: string, personId: string, topic: string): Promise<number> {
  const rows = await tx
    .select({ e: schema.enrollment })
    .from(schema.enrollment)
    .innerJoin(schema.campaign, eq(schema.campaign.id, schema.enrollment.campaignId))
    .where(
      and(
        eq(schema.enrollment.personId, personId),
        inArray(schema.enrollment.state, [...LIVE_STATES]),
        eq(schema.campaign.goalEvent, topic),
      ),
    );
  let n = 0;
  for (const { e } of rows) {
    const ok = await transition(tx, e.id, { state: e.state, version: e.version }, { state: 'exited_goal', nextRunAt: null, pausedReason: null });
    if (!ok) continue;
    n++;
    await emitEvent(tx, workspaceId, {
      type: 'enrollment.exited',
      actor: 'system',
      entityType: 'enrollment',
      entityId: e.id,
      payload: { enrollmentId: e.id, personId, state: 'exited_goal', goalEvent: topic },
    });
  }
  return n;
}

export const GOAL_EVENTS = ['reply.received', 'deal.won'] as const;

/** Subscribes the goal-exit handler to each goal event. Returns an unsubscribe function. */
export function registerCampaignSubscribers(): () => void {
  const offs = GOAL_EVENTS.map((topic) =>
    subscribe(topic, async (tx, event) => {
      const personId = (event.payload as { personId?: unknown } | null)?.personId;
      if (typeof personId !== 'string') return;
      await exitGoal(tx, event.workspaceId, personId, topic);
    }),
  );
  return () => offs.forEach((off) => off());
}

// ---- Stop outreach -----------------------------------------------------------

export type StopReason = 'reply' | 'booked' | 'paid' | 'unsubscribed';

const STOP_STATE: Readonly<Record<StopReason, EnrollmentState>> = {
  reply: 'exited_reply',
  booked: 'exited_goal',
  paid: 'exited_goal',
  unsubscribed: 'exited_unsub',
};

/** Topic of the event that asks the sequencing provider to stop a delegated enrollment (stop-subscriber.ts). */
export const OUTREACH_STOPPED = 'outreach.stopped';

export interface DelegatedStop {
  enrollmentId: string;
  /** The tool whose `sequence.run@1` provider holds the person. */
  toolId: string;
  /** The campaign id at that provider (`delegate_ref` = `<campaignId>:<stepIndex>`). */
  upstreamCampaignId: string;
  /** The prospect's `externalRef` upstream: the enrollment id. */
  externalRef: string;
}

export interface StopResult {
  ended: string[];
  cancelledDispatches: number;
  delegated: DelegatedStop[];
}

/**
 * Stops every remaining step of a person on every channel: ends each live enrollment (any
 * campaign, merged aliases included; `reply` → `exited_reply`, `booked`/`paid` → `exited_goal`,
 * `unsubscribed` → `exited_unsub`), cancels the not-yet-sending dispatches of those enrollments
 * (other dispatches of the person, such as a reply a person drafted, are left alone), cancels
 * their still-delegated steps, and emits one `outreach.stopped` naming each delegated enrollment so
 * the sequencing provider is asked to stop it once. Idempotent: a second call finds nothing live.
 */
export async function stopOutreachFor(
  tx: Tx,
  personId: string,
  reason: StopReason,
  o: { actor?: string; workspaceId?: string; evidence?: Record<string, unknown> } = {},
): Promise<StopResult> {
  const actor = o.actor ?? 'system:outreach';
  const ids = await personAliases(tx, personId);
  const en = schema.enrollment;
  const live = await tx
    .select()
    .from(en)
    .where(and(inArray(en.personId, ids), inArray(en.state, [...LIVE_STATES])));
  const out: StopResult = { ended: [], cancelledDispatches: 0, delegated: [] };
  const state = STOP_STATE[reason];
  for (const e of live) {
    const ok = await transition(tx, e.id, { state: e.state, version: e.version }, {
      state,
      nextRunAt: null,
      pausedReason: null,
      expectedTransition: null,
    });
    if (!ok) continue;
    out.ended.push(e.id);
    await emitEvent(tx, e.workspaceId, {
      type: 'enrollment.exited',
      actor,
      entityType: 'enrollment',
      entityId: e.id,
      payload: { enrollmentId: e.id, personId: e.personId, state, reason, ...(o.evidence ?? {}) },
    });

    const d = schema.dispatch;
    const open = await tx
      .select({ id: d.id })
      .from(d)
      .where(and(eq(d.enrollmentId, e.id), inArray(d.state, [...OPEN_STATES])));
    for (const r of open) if (await cancelDispatch(tx, r.id, `outreach stopped: ${reason}`, actor)) out.cancelledDispatches++;

    const [delegated] = await tx
      .select({ delegateRef: d.delegateRef, toolId: d.sequencerToolId })
      .from(d)
      .where(and(eq(d.enrollmentId, e.id), eq(d.provider, DELEGATED_PROVIDER)))
      .orderBy(desc(d.createdAt))
      .limit(1);
    if (delegated?.delegateRef && delegated.toolId) {
      const c = await cancelDelegated(tx, { enrolmentId: e.id, reason: `outreach stopped: ${reason}` }, actor);
      out.cancelledDispatches += c.cancelled;
      const cut = delegated.delegateRef.lastIndexOf(':');
      out.delegated.push({
        enrollmentId: e.id,
        toolId: delegated.toolId,
        upstreamCampaignId: cut > 0 ? delegated.delegateRef.slice(0, cut) : delegated.delegateRef,
        externalRef: e.id,
      });
    }
  }
  if (out.ended.length > 0) {
    const workspaceId = o.workspaceId ?? live[0]!.workspaceId;
    await emitEvent(tx, workspaceId, {
      type: OUTREACH_STOPPED,
      actor,
      entityType: 'person',
      entityId: personId,
      payload: { personId, reason, enrollmentIds: out.ended, cancelledDispatches: out.cancelledDispatches, delegated: out.delegated },
    });
  }
  return out;
}
