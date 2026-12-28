// Delegated dispatch: the second of the two code paths that can make a message
// leave (the first is `dispatch/send.ts`). An enrolment is handed to the active `sequence.run@1`
// provider only after the launch auto-send limit is still valid (`checkAutoSendLimit`) and the person passes
// the full policy gate; each email step then gets one dispatch in `delegated`, carrying the
// rendered text hash, which the sync later moves to accepted / bounced / failed / cancelled.
import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { ZtrError, type ActionCtx, type ProviderCtx, type SequenceLaunchRecipient, type SequenceLaunchStartInput, type SequenceLaunchStartResult, type SequenceProspect, type SequenceRun } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { evaluateGate, loadPolicySettings, type GateReasonEntry } from '../gate/gate.js';
import { effectiveTimeZone } from '../gate/quiet-hours.js';
import { DEFAULT_SENDING_HOURS, effectiveHours, isSendingTool, loadSendingRule, type SendingTool } from '../gate/sending-rules.js';
import type { Purpose } from '../permission/ledger.js';
import { emitEvent } from '../registry/events.js';
import { isUuid } from '../registry/approval.js';
import { capabilityServedBy } from '../tools/served-by.js';
import { LIVE_STATES, finishLaunchIfDone, loadStepVars, transition, type Enrollment } from '../campaigns/enrollment.js';
import {
  bestEmailContact,
  compileCampaign,
  compileLaunchSteps,
  limitHashFor,
  loadCompilable,
  MissingVariablesError,
  renderForPersonDetailed,
  stepTemplatesOf,
  type CompiledStep,
  type RenderedProspect,
  type Unsupported,
} from './compile.js';
import { MESSAGE_LIMIT, handOverLoad, lockHandOvers, passesLimit, type HandOverLoad } from './message-limit.js';
import { deleteMarks, launchMarks, maybeHandedOver, nobodyTaken, stopMarks, writeMarks, type HandoverMark } from './handover.js';

/** Most enrolments one hand-off call takes (the upstream's bulk limit). */
export const DELEGATE_BATCH_MAX = 100;
/** `dispatch.provider` of delegated dispatches. */
export const DELEGATED_PROVIDER = 'sequence.run@1';
/** The tool whose own launch hands people over in batches (`sequence.delegate`), and whose rule holds for them. Every other tool gets a launch (`startDelegatedLaunch`). */
const BATCH_TOOL: SendingTool = 'voyciv';

/** What delegation needs from an `ActionCtx` (tests pass a stub sequencer as `capability`). */
export type DelegateCtx = Pick<ActionCtx, 'tx' | 'workspaceId' | 'now' | 'capability'> & { principal: { id: string } };

/** `operation_id` of a step's dispatch: the same key the native dispatcher uses, so a step can never be sent twice. */
export const delegatedOperationId = (enrolmentId: string, campaignVersion: number, position: number) =>
  `${enrolmentId}:${campaignVersion}:${position}`;
export const delegateRefFor = (campaignId: string, stepIndex: number) => `${campaignId}:${stepIndex}`;

/**
 * Id of the enrolment a `{ personId }` hand-off creates: a name-based (v5-style, sha-256) UUID of
 * (workspace, campaign, person). It is the prospect's `externalRef` upstream, so a retry after the
 * action transaction rolled back (the upstream keeps the prospects, core loses the enrolments)
 * sends the same externalRef and the same idempotency key, and the person is not added twice.
 */
export function delegatedEnrolmentIdFor(workspaceId: string, campaignId: string, personId: string): string {
  return nameBasedId('ztr:delegated-enrolment', workspaceId, campaignId, personId);
}

/**
 * Id of the enrolment an approved launch makes for a person, for the same reason: when the answer of a sequencing
 * tool is lost, core rolls back and the tool keeps the person. The same launch approved again then names the person
 * as before, so the tool's stored answer fits and core knows whom it wrote to.
 */
export function launchEnrolmentIdFor(workspaceId: string, launchId: string, personId: string): string {
  return nameBasedId('ztr:launch-enrolment', workspaceId, launchId, personId);
}

function nameBasedId(...parts: string[]): string {
  const b = createHash('sha256').update(parts.join('\0')).digest();
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.subarray(0, 16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * `addProspects` idempotency key: the enrolment id for one item, else campaign + the sorted
 * enrolment ids. Every id is stable across retries (an existing enrolment, or
 * `delegatedEnrolmentIdFor`), so a retried batch reuses its key.
 */
export function delegateIdempotencyKey(campaignId: string, enrolmentIds: string[]): string {
  if (enrolmentIds.length === 1) return enrolmentIds[0]!;
  return `batch:${createHash('sha256').update(`${campaignId}\0${[...enrolmentIds].sort().join(',')}`).digest('hex')}`;
}
const expecting = (campaignId: string) => `sequence:${campaignId}`;

type AutoSendLimit = typeof schema.autoSendLimit.$inferSelect;
type Campaign = typeof schema.campaign.$inferSelect;

export type AutoSendLimitCheck =
  | { valid: true; hash: string; autoSendLimit: AutoSendLimit; campaign: Campaign; steps: CompiledStep[]; compilable: Awaited<ReturnType<typeof loadCompilable>> }
  | { valid: false; reason: string; hash: string | null; unsupported?: Unsupported[] };

/**
 * Whether `autoSendLimitId` still covers hand-offs for its campaign with these senders: open, not
 * expired, bound to the campaign's live version, and its stored hash equal to `limitHashFor`
 * over the current steps, list, senders, daily cap and maximum people. Any change to what a
 * human approved → `approval_stale`. With `lock`, the auto-send limit row is locked `FOR UPDATE`.
 */
export async function checkAutoSendLimit(
  tx: Tx,
  i: { autoSendLimitId: string; senderIds: string[] },
  now: Date,
  opts: { lock?: boolean } = {},
): Promise<AutoSendLimitCheck> {
  const notFound = () => new ZtrError('not_found', `auto-send limit "${i.autoSendLimitId}" not found`);
  if (!isUuid(i.autoSendLimitId)) throw notFound();
  const q = tx.select().from(schema.autoSendLimit).where(eq(schema.autoSendLimit.id, i.autoSendLimitId));
  const [autoSendLimit] = opts.lock ? await q.for('update') : await q;
  if (!autoSendLimit) throw notFound();
  const invalid = (reason: string, hash: string | null = null, unsupported?: Unsupported[]): AutoSendLimitCheck => ({
    valid: false,
    reason,
    hash,
    ...(unsupported ? { unsupported } : {}),
  });
  if (!autoSendLimit.campaignId || !autoSendLimit.templateHash || autoSendLimit.campaignVersion === null) return invalid('auto_send_limit_not_for_sequence');
  const [campaign] = await tx.select().from(schema.campaign).where(eq(schema.campaign.id, autoSendLimit.campaignId)).limit(1);
  if (!campaign) return invalid('approval_stale');
  // A launch's limit binds the launch's reviewed content hash, not the campaign's
  // templates: it stays valid while it is open and its launch may send. `campaign.delivery` plays
  // no part (the launch names its senders).
  if (autoSendLimit.launchId) return checkLaunchLimit(tx, autoSendLimit, campaign, now);
  if (campaign.delivery !== 'sequencer') return invalid('campaign_not_sequencer');
  if (campaign.version !== autoSendLimit.campaignVersion) return invalid('approval_stale');
  if (autoSendLimit.status !== 'open') return invalid('auto_send_limit_closed');
  if (autoSendLimit.expiresAt && autoSendLimit.expiresAt.getTime() <= now.getTime()) return invalid('auto_send_limit_expired');
  if (campaign.status !== 'active') return invalid('campaign_not_active');
  const compilable = await loadCompilable(tx, campaign.id, campaign.version);
  const compiled = compileCampaign(compilable);
  const hash = limitHashFor({
    campaignVersion: campaign.version,
    stepTemplates: stepTemplatesOf(compilable),
    listId: autoSendLimit.listId ?? '',
    senderIds: i.senderIds,
    dailyCap: autoSendLimit.maxPerDay ?? 0,
    maxPeople: autoSendLimit.maxTotal ?? 0,
  });
  if (compiled.unsupported.length > 0) return invalid('campaign_unsupported', hash, compiled.unsupported);
  if (hash !== autoSendLimit.templateHash) return invalid('approval_stale', hash);
  return { valid: true, hash, autoSendLimit, campaign, steps: compiled.steps, compilable };
}

/** A launch limit is valid while open, unexpired, for the launch's version, and the launch approved, running or paused. */
async function checkLaunchLimit(tx: Tx, autoSendLimit: AutoSendLimit, campaign: Campaign, now: Date): Promise<AutoSendLimitCheck> {
  const hash = autoSendLimit.templateHash;
  const invalid = (reason: string): AutoSendLimitCheck => ({ valid: false, reason, hash });
  const [l] = await tx
    .select({ status: schema.campaignLaunch.status, contentHash: schema.campaignLaunch.contentHash })
    .from(schema.campaignLaunch)
    .where(eq(schema.campaignLaunch.id, autoSendLimit.launchId!))
    .limit(1);
  if (!l || l.contentHash !== hash) return invalid('approval_stale');
  if (autoSendLimit.status !== 'open') return invalid('auto_send_limit_closed');
  if (autoSendLimit.expiresAt && autoSendLimit.expiresAt.getTime() <= now.getTime()) return invalid('auto_send_limit_expired');
  if (!['approved', 'running', 'paused'].includes(l.status)) return invalid(`launch_${l.status}`);
  const compilable = await loadCompilable(tx, campaign.id, autoSendLimit.campaignVersion!);
  return { valid: true, hash: hash!, autoSendLimit, campaign, steps: compileCampaign(compilable).steps, compilable };
}

export type DelegateItem = { enrolmentId: string } | { personId: string };

export interface DelegateItemResult {
  personId: string | null;
  enrolmentId: string | null;
  handedOff: boolean;
  /** The first reason (a gate reason code, or `approval_stale`, `no_email`, …) when not handed off. */
  reason?: string;
  /** Every gate reason when the gate blocked. */
  reasons?: GateReasonEntry[];
  /** True when this enrolment had already been handed off to this campaign (nothing new done). */
  already?: boolean;
  dispatchIds?: string[];
}

export interface DelegateBatchInput {
  campaignId: string;
  autoSendLimitId: string;
  /** The senders the campaign was created with (bound by the auto-send limit hash). */
  senderIds: string[];
  items: DelegateItem[];
}

/** The provider context argument; the capability router builds the real one per provider. */
const ROUTED = {} as ProviderCtx;

async function inContactList(tx: Tx, listId: string | null, personId: string): Promise<boolean> {
  if (!listId) return true;
  // Tested in the database: fetching the snapshot array per person is quadratic for large lists.
  const r = await tx.execute<{ hit: boolean }>(sql`
    select coalesce((select ${personId}::uuid = any(person_ids) from contact_list_snapshot
                      where list_id = ${listId}::uuid order by version desc limit 1), false) as hit`);
  return r.rows[0]?.hit === true;
}

async function delegatedDispatchIds(tx: Tx, enrolmentId: string, campaignId: string): Promise<string[]> {
  const d = schema.dispatch;
  const rows = await tx
    .select({ id: d.id })
    .from(d)
    .where(and(eq(d.enrollmentId, enrolmentId), sql`${d.delegateRef} like ${`${campaignId}:%`}`));
  return rows.map((r) => r.id);
}

interface Candidate {
  idx: number;
  personId: string;
  enrolment: Enrollment | null;
  contactPointId: string;
  render: RenderedProspect;
}

/** What one hand-off (or its dry run) is checked against. */
interface ScreenScope {
  workspaceId: string;
  /** The sequencer campaign; null for a dry run before the campaign exists. */
  campaignId: string | null;
  campaign: Campaign;
  compilable: Awaited<ReturnType<typeof loadCompilable>>;
  listId: string | null;
  maxTotal: number | null;
  purpose: Purpose;
  /** What the campaign sends one person beside the limit of the tool; null without a limit. */
  load: HandOverLoad | null;
  now: Date;
  /** Lock enrolment rows `FOR UPDATE` (hand-off; not for a dry run). */
  lock: boolean;
}

type Screened =
  | { kind: 'skip'; personId: string | null; enrolment: Enrollment | null; enrolmentId?: string; reason: string; reasons?: GateReasonEntry[] }
  | { kind: 'already'; personId: string; enrolment: Enrollment; dispatchIds: string[] }
  | { kind: 'pass'; personId: string; enrolment: Enrollment | null; contactPointId: string; render: RenderedProspect };

/**
 * The per-person checks of a hand-off, in order: enrolment or person exists, not a duplicate in
 * the batch, not already handed off, same campaign and live, in the list, an email address,
 * the policy gate (point `enroll`), the messages per person of the tool, the maximum people, rendering.
 * Shared by `delegateBatch` and `previewDelegation`, so a preview's counts are the hand-off's counts.
 */
async function screenItem(tx: Tx, sc: ScreenScope, state: { used: number; seen: Set<string> }, item: DelegateItem): Promise<Screened> {
  const en = schema.enrollment;
  const { campaign } = sc;
  let enrolment: Enrollment | null = null;
  let personId: string;
  const skip = (reason: string, extra: { reasons?: GateReasonEntry[]; enrolmentId?: string } = {}): Screened => ({
    kind: 'skip',
    personId: personId ?? null,
    enrolment,
    reason,
    ...extra,
  });
  if ('enrolmentId' in item) {
    personId = undefined as unknown as string;
    if (!isUuid(item.enrolmentId)) return { kind: 'skip', personId: null, enrolment: null, reason: 'enrolment_not_found' };
    const q = tx.select().from(en).where(eq(en.id, item.enrolmentId));
    const [row] = sc.lock ? await q.for('update') : await q;
    if (!row) return { kind: 'skip', personId: null, enrolment: null, reason: 'enrolment_not_found' };
    enrolment = row;
    personId = row.personId;
  } else {
    personId = item.personId;
    if (!isUuid(personId)) return skip('person_not_found');
    const q = tx
      .select()
      .from(en)
      .where(and(eq(en.personId, personId), eq(en.campaignId, campaign.id), inArray(en.state, [...LIVE_STATES])));
    const [row] = sc.lock ? await q.for('update') : await q;
    enrolment = row ?? null;
  }
  if (state.seen.has(personId)) return skip('duplicate_in_batch');
  state.seen.add(personId);

  if (enrolment) {
    const prior = sc.campaignId === null ? [] : await delegatedDispatchIds(tx, enrolment.id, sc.campaignId);
    if (prior.length > 0) return { kind: 'already', personId, enrolment, dispatchIds: prior };
    if (enrolment.campaignId !== campaign.id) return skip('wrong_campaign');
    if (enrolment.state !== 'active') return skip(`enrolment_${enrolment.state}`);
    if (enrolment.campaignVersion !== campaign.version) return skip('approval_stale');
  } else {
    const [p] = await tx.select({ id: schema.person.id }).from(schema.person).where(eq(schema.person.id, personId)).limit(1);
    if (!p) return skip('person_not_found');
    // The deterministic id is taken: this person was already handed to this campaign and that
    // enrolment has ended. The upstream still holds that externalRef, so do not re-add.
    if (sc.campaignId !== null) {
      const [taken] = await tx
        .select({ id: en.id })
        .from(en)
        .where(eq(en.id, delegatedEnrolmentIdFor(sc.workspaceId, sc.campaignId, personId)))
        .limit(1);
      if (taken) return skip('already_in_campaign', { enrolmentId: taken.id });
    }
    if (campaign.reentry === 'never') {
      const [ended] = await tx.select({ id: en.id }).from(en).where(and(eq(en.personId, personId), eq(en.campaignId, campaign.id))).limit(1);
      if (ended) return skip('reentry_not_allowed');
    }
  }
  if (!(await inContactList(tx, sc.listId, personId))) return skip('not_in_list');
  const cp = await bestEmailContact(tx, personId);
  if (!cp) return skip('no_email');
  const gate = await evaluateGate(tx, 'enroll', { personId, contactPointId: cp.id, channel: 'email', purpose: sc.purpose, sendingTool: BATCH_TOOL, at: sc.now });
  // `passesLimit` asks for the same limit, with this campaign and what the tool has in hand.
  const reasons = gate.reasons.filter((r) => r.code !== 'frequency_cap');
  if (reasons.length > 0) return skip(reasons[0]!.code, { reasons });
  if (sc.load && (await passesLimit(tx, sc.load, personId, sc.now))) return skip(MESSAGE_LIMIT);
  if (sc.maxTotal !== null && state.used >= sc.maxTotal) return skip('auto_send_limit_exhausted');
  let render: RenderedProspect;
  try {
    const ref = enrolment?.id ?? (sc.campaignId === null ? personId : delegatedEnrolmentIdFor(sc.workspaceId, sc.campaignId, personId));
    render = await renderForPersonDetailed(tx, sc.compilable, personId, ref);
  } catch (err) {
    if (err instanceof MissingVariablesError) return skip('missing_variables');
    throw err;
  }
  state.used++;
  return { kind: 'pass', personId, enrolment, contactPointId: cp.id, render };
}

/**
 * Hands up to 100 enrolments (or people, for whom a delegated enrolment is created) to the
 * sequencer. Per item, in order: auto-send limit valid, same campaign and live, in the auto-send limit's
 * list, an email address, the policy gate (point `enroll`, the campaign's purpose), the messages per
 * person of the tool, the auto-send limit's maximum people, rendering. Passing items go to
 * `addProspects` in one call (externalRef = the enrolment id, deterministic for `{ personId }` items via
 * `delegatedEnrolmentIdFor`; idempotency key = `delegateIdempotencyKey`), so a retry after a
 * rollback re-sends the same refs and key and the upstream adds no one twice; accepted ones get
 * one `delegated` dispatch per email step. Blocked items get no dispatch and carry the reason.
 * A repeat for an already handed-off enrolment is a no-op (`already: true`).
 */
export async function delegateBatch(ctx: DelegateCtx, i: DelegateBatchInput): Promise<{ results: DelegateItemResult[] }> {
  if (i.items.length > DELEGATE_BATCH_MAX) {
    throw new ZtrError('invalid_input', `at most ${DELEGATE_BATCH_MAX} enrolments per hand-off`, { max: DELEGATE_BATCH_MAX });
  }
  const tx = ctx.tx;
  const now = ctx.now();
  const results: DelegateItemResult[] = i.items.map((it) => ({
    personId: 'personId' in it ? it.personId : null,
    enrolmentId: 'enrolmentId' in it ? it.enrolmentId : null,
    handedOff: false,
  }));
  if (i.items.length === 0) return { results };

  const check = await checkAutoSendLimit(tx, { autoSendLimitId: i.autoSendLimitId, senderIds: i.senderIds }, now, { lock: true });
  if (!check.valid) {
    for (const r of results) r.reason = check.reason;
    return { results };
  }
  // A launch's limit covers exactly the reviewed recipients and their frozen messages, which only
  // the launch itself hands off (`startDelegatedLaunch`, the native dispatcher). Adding anyone
  // after approval needs a new launch and a new approval, so nobody is handed off under it here.
  if (check.autoSendLimit.launchId) {
    for (const r of results) r.reason = 'launch_needs_new_approval';
    return { results };
  }
  const { autoSendLimit, campaign, steps, compilable } = check;
  const purpose = (campaign.purpose as Purpose | null) ?? 'marketing';
  const en = schema.enrollment;
  const candidates: Candidate[] = [];

  const load = await handOverLoad(tx, BATCH_TOOL, steps);
  if (load) await lockHandOvers(tx, ctx.workspaceId, load.tool);
  const scope: ScreenScope = {
    workspaceId: ctx.workspaceId,
    campaignId: i.campaignId,
    campaign,
    compilable,
    listId: autoSendLimit.listId,
    maxTotal: autoSendLimit.maxTotal,
    purpose,
    load,
    now,
    lock: true,
  };
  const state = { used: autoSendLimit.usedCount, seen: new Set<string>() };
  for (const [idx, item] of i.items.entries()) {
    const r = results[idx]!;
    const out = await screenItem(tx, scope, state, item);
    r.personId = out.personId;
    if (out.enrolment) r.enrolmentId = out.enrolment.id;
    if (out.kind === 'skip') {
      r.reason = out.reason;
      if (out.reasons) r.reasons = out.reasons;
      if (out.enrolmentId) r.enrolmentId = out.enrolmentId;
      continue;
    }
    if (out.kind === 'already') {
      r.handedOff = true;
      r.already = true;
      r.dispatchIds = out.dispatchIds;
      continue;
    }
    candidates.push({ idx, personId: out.personId!, enrolment: out.enrolment, contactPointId: out.contactPointId, render: out.render });
  }
  if (candidates.length === 0) return { results };

  // Delegated enrolments: core's dispatcher never runs them (no mailbox, no next_run_at, and the
  // campaign is `sequencer`); they wait on the campaign.
  for (const c of candidates) {
    if (c.enrolment) {
      const ok = await transition(tx, c.enrolment.id, { state: c.enrolment.state, version: c.enrolment.version }, {
        nextRunAt: null,
        channelAccountId: null,
        expectedTransition: expecting(i.campaignId),
        stepPosition: steps[0]!.position,
      });
      if (!ok) throw new ZtrError('conflict', `enrolment "${c.enrolment.id}" changed during hand-off`);
      continue;
    }
    const [row] = await tx
      .insert(en)
      .values({
        id: delegatedEnrolmentIdFor(ctx.workspaceId, i.campaignId, c.personId),
        workspaceId: ctx.workspaceId,
        personId: c.personId,
        campaignId: campaign.id,
        campaignVersion: campaign.version,
        channelAccountId: null,
        state: 'active',
        stepPosition: steps[0]!.position,
        nextRunAt: null,
        expectedTransition: expecting(i.campaignId),
        deadlineAt: campaign.expiresAfterDays ? new Date(now.getTime() + campaign.expiresAfterDays * 86_400_000) : null,
      })
      .returning();
    c.enrolment = row!;
    results[c.idx]!.enrolmentId = row!.id;
    await emitEvent(tx, ctx.workspaceId, {
      type: 'enrollment.created',
      actor: ctx.principal.id,
      entityType: 'enrollment',
      entityId: row!.id,
      payload: { enrollmentId: row!.id, campaignId: campaign.id, campaignVersion: campaign.version, personId: c.personId, delegated: true },
    });
  }

  const prospects: SequenceProspect[] = candidates.map((c) => ({ ...c.render.prospect, externalRef: c.enrolment!.id }));
  const ids = candidates.map((c) => c.enrolment!.id);
  const idempotencyKey = delegateIdempotencyKey(i.campaignId, ids);
  const sequencer = await ctx.capability('sequence.run@1');
  const out = await sequencer.addProspects(ROUTED, i.campaignId, prospects, { idempotencyKey });
  // The tool whose provider accepted the people owns the campaign. Without the
  // router (a bare capability) nobody does, and the exemption stays closed.
  const ownerToolId = capabilityServedBy(sequencer);
  const accepted = new Set(out.accepted);
  const rejected = new Map(out.rejected.map((x) => [x.externalRef, x.reason]));

  let handed = 0;
  for (const c of candidates) {
    const e = c.enrolment!;
    const r = results[c.idx]!;
    if (!accepted.has(e.id)) {
      const why = rejected.get(e.id) ?? 'not accepted';
      r.reason = 'upstream_rejected';
      const [cur] = await tx.select().from(en).where(eq(en.id, e.id));
      if (cur) {
        await transition(tx, e.id, { state: cur.state, version: cur.version }, {
          state: 'failed',
          pausedReason: `upstream_rejected: ${why}`.slice(0, 500),
          expectedTransition: null,
        });
      }
      continue;
    }
    const dispatchIds: string[] = [];
    for (const rs of c.render.rendered) {
      const id = randomUUID();
      await tx.insert(schema.dispatch).values({
        id,
        workspaceId: ctx.workspaceId,
        operationId: delegatedOperationId(e.id, campaign.version, rs.step.position),
        state: 'delegated',
        personId: c.personId,
        contactPointId: c.contactPointId,
        channelAccountId: null,
        enrollmentId: e.id,
        purpose,
        provider: DELEGATED_PROVIDER,
        contentHash: rs.contentHash,
        rendered: { subject: rs.subject, text: rs.text },
        delegateRef: delegateRefFor(i.campaignId, rs.step.index),
        sequencerToolId: ownerToolId,
      });
      dispatchIds.push(id);
      await emitEvent(tx, ctx.workspaceId, {
        type: 'dispatch.delegated',
        actor: ctx.principal.id,
        entityType: 'dispatch',
        entityId: id,
        payload: {
          dispatchId: id,
          enrollmentId: e.id,
          personId: c.personId,
          campaignId: i.campaignId,
          autoSendLimitId: autoSendLimit.id,
          stepIndex: rs.step.index,
          contentHash: rs.contentHash,
        },
      });
    }
    handed++;
    r.handedOff = true;
    r.dispatchIds = dispatchIds;
  }
  if (handed > 0) {
    await tx
      .update(schema.autoSendLimit)
      .set({ usedCount: sql`${schema.autoSendLimit.usedCount} + ${handed}` })
      .where(eq(schema.autoSendLimit.id, autoSendLimit.id));
  }
  return { results };
}

/** One enrolment (the one-person signature); see `delegateBatch`. */
export async function delegateEnrolment(
  ctx: DelegateCtx,
  i: { enrolmentId: string; campaignId: string; autoSendLimitId: string; senderIds?: string[] },
): Promise<{ handedOff: boolean; reason?: string; reasons?: GateReasonEntry[]; dispatchIds?: string[] }> {
  const { results } = await delegateBatch(ctx, {
    campaignId: i.campaignId,
    autoSendLimitId: i.autoSendLimitId,
    senderIds: i.senderIds ?? [],
    items: [{ enrolmentId: i.enrolmentId }],
  });
  const r = results[0]!;
  return {
    handedOff: r.handedOff,
    ...(r.reason !== undefined ? { reason: r.reason } : {}),
    ...(r.reasons ? { reasons: r.reasons } : {}),
    ...(r.dispatchIds ? { dispatchIds: r.dispatchIds } : {}),
  };
}

/** People a delegation dry run screens at most (a list snapshot larger than this is refused). */
export const PREVIEW_MAX_PEOPLE = 50_000;

export interface DelegationPreview {
  /** Members of the list's latest snapshot that were screened. */
  total: number;
  eligible: number;
  /** Excluded people per first reason (gate reason codes, `no_email`, `auto_send_limit_exhausted`, …), largest first. */
  excluded: { reason: string; count: number }[];
  /** Rendered steps of the first `samples` eligible people (list order). */
  samples: { personId: string; steps: { subject: string; text: string }[] }[];
  /** Eligible person ids in list order (for the caller's own bookkeeping). */
  eligibleIds: string[];
  /** Excluded person ids with their first reason. */
  excludedIds: { personId: string; reason: string }[];
}

/**
 * Dry run of a launch: every member of the list's latest snapshot goes through exactly the
 * checks a hand-off applies (`screenItem`, without locks, no campaign yet), with `maxPeople` as the
 * auto-send limit's maximum. Writes nothing and calls no provider.
 */
export async function previewDelegation(
  ctx: Pick<ActionCtx, 'tx' | 'workspaceId' | 'now'>,
  i: { campaignId: string; listId: string; maxPeople: number; samples?: number },
): Promise<DelegationPreview> {
  const tx = ctx.tx;
  const [campaign] = await tx.select().from(schema.campaign).where(eq(schema.campaign.id, i.campaignId)).limit(1);
  if (!campaign) throw new ZtrError('not_found', `campaign "${i.campaignId}" not found`);
  if (campaign.version === 0) throw new ZtrError('conflict', 'campaign has not been activated');
  const s = schema.contactListSnapshot;
  const [snap] = await tx
    .select({ personIds: s.personIds })
    .from(s)
    .where(eq(s.listId, i.listId))
    .orderBy(desc(s.version))
    .limit(1);
  if (!snap) throw new ZtrError('conflict', 'the list has no snapshot yet', { reason: 'list_not_snapshotted' });
  if (snap.personIds.length > PREVIEW_MAX_PEOPLE) {
    throw new ZtrError('invalid_input', `a launch covers at most ${PREVIEW_MAX_PEOPLE} people`, { max: PREVIEW_MAX_PEOPLE });
  }
  const compilable = await loadCompilable(tx, campaign.id, campaign.version);
  const sc: ScreenScope = {
    workspaceId: ctx.workspaceId,
    campaignId: null,
    campaign,
    compilable,
    listId: i.listId,
    maxTotal: i.maxPeople,
    purpose: (campaign.purpose as Purpose | null) ?? 'marketing',
    load: await handOverLoad(tx, BATCH_TOOL, compileCampaign(compilable).steps),
    now: ctx.now(),
    lock: false,
  };
  const state = { used: 0, seen: new Set<string>() };
  const want = i.samples ?? 3;
  const counts = new Map<string, number>();
  const out: DelegationPreview = { total: snap.personIds.length, eligible: 0, excluded: [], samples: [], eligibleIds: [], excludedIds: [] };
  for (const personId of snap.personIds) {
    const r = await screenItem(tx, sc, state, { personId });
    if (r.kind === 'skip') {
      counts.set(r.reason, (counts.get(r.reason) ?? 0) + 1);
      out.excludedIds.push({ personId, reason: r.reason });
      continue;
    }
    out.eligible++;
    out.eligibleIds.push(personId);
    if (r.kind === 'pass' && out.samples.length < want) {
      out.samples.push({ personId, steps: r.render.rendered.map((x) => ({ subject: x.subject, text: x.text })) });
    }
  }
  out.excluded = [...counts.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : 1));
  return out;
}

// ---- Launch start ---------------------------------------------------------

/** Daily cap a sequencing provider gets for a launch without `maxPerDay` (the launch hash binds the null). */
export const DEFAULT_LAUNCH_DAILY_CAP = 100;
/** Most sends a day a sequencing provider accepts (VoyCiv's documented maximum). */
const MAX_PROVIDER_DAILY_CAP = 10_000;

export interface DelegatedStart {
  toolId: string;
  /** The provider's campaign id. */
  providerCampaignId: string;
  handedOff: number;
  /** Approved recipients who were not handed off, with why (gate since approval, provider rejection). */
  skipped: { personId: string; reason: string }[];
}

/** The send window for a provider: Monday to Friday, the hours of the tool's rule, in its time zone, else the workspace's. */
async function launchWindow(tx: Tx, toolId: string): Promise<{ tz: string; days: number[]; start: string; end: string }> {
  const rule = isSendingTool(toolId) ? await loadSendingRule(tx, toolId) : null;
  const { timezone } = await loadPolicySettings(tx);
  const set = rule ? effectiveHours(rule) : DEFAULT_SENDING_HOURS;
  const { start, end } = set === 'any' ? { start: 0, end: 24 } : set;
  // The end of the day is 23:59: a time of day has no 24:00.
  const hh = (h: number) => (h === 24 ? '23:59' : `${String(h).padStart(2, '0')}:00`);
  // One range within a day is all a provider takes. Hours over midnight cannot be set for such a tool.
  const open = start < end ? { start: hh(start), end: hh(end) } : { start: '09:00', end: '17:00' };
  return { tz: effectiveTimeZone(rule?.timezone, timezone), days: [1, 2, 3, 4, 5], ...open };
}

export interface DelegatedStartInput {
  launchId: string;
  toolId: string;
  /** The tool as a person knows it, for errors. */
  toolName: string;
  senderIds: string[];
  /** The marks of a hand-over (`handover.ts`) commit here, on a connection of their own. */
  db: Db;
}

/** The address a person was handed over with, while it is still theirs. */
async function handedContact(tx: Tx, personId: string, contactPointId: string): Promise<{ id: string; value: string } | null> {
  const t = schema.contactPoint;
  const [cp] = await tx
    .select({ id: t.id, value: t.valueCanonical })
    .from(t)
    .where(and(eq(t.id, contactPointId), eq(t.personId, personId), eq(t.kind, 'email')))
    .limit(1);
  return cp ?? null;
}

/**
 * Starts an approved launch whose email sender is a sequencing tool (`toolId`). Runs inside the
 * person's approval (`campaigns.launches.submit`): there is no other way in. Per enrolled recipient:
 * the policy gate and the tool's messages per person again (a recipient who became ineligible since the review is
 * skipped and reported), then the frozen copy of every email step (`campaign_launch_message`,
 * never a template) goes to the provider's `start`. Accepted recipients get one `delegated` dispatch
 * per email step carrying the reviewed content hash; the launch becomes `running` and
 * `campaign_launch.started` tells the tool which campaign it is. When nobody was handed over, the
 * launch is finished right after.
 *
 * What the tool did cannot be rolled back with the approval, so everybody about to be handed over is marked first
 * (`handover.ts`). When an earlier approval of this launch left marks, the tool may have those people already: they
 * go with the address in their mark, and the tool is called even when nobody is left, so that it takes the others
 * out.
 */
export async function startDelegatedLaunch(ctx: DelegateCtx, i: DelegatedStartInput): Promise<DelegatedStart> {
  const tool = { answered: false };
  try {
    return await handOverLaunch(ctx, i, tool);
  } catch (err) {
    // The tool has the people; what core wrote about it is rolled back, and the marks stay.
    throw tool.answered ? maybeHandedOver(err, i.toolName) : err;
  }
}

async function handOverLaunch(ctx: DelegateCtx, i: DelegatedStartInput, tool: { answered: boolean }): Promise<DelegatedStart> {
  const tx = ctx.tx;
  const now = ctx.now();
  const [l] = await tx.select().from(schema.campaignLaunch).where(eq(schema.campaignLaunch.id, i.launchId)).for('update');
  if (!l) throw new ZtrError('not_found', `launch "${i.launchId}" not found`);
  if (l.status !== 'approved' || !l.approvalId || !l.contentHash) {
    throw new ZtrError('conflict', `the launch is ${l.status}; only a freshly approved launch is handed to a sequencing tool`, { status: l.status });
  }
  const [campaign] = await tx.select().from(schema.campaign).where(eq(schema.campaign.id, l.campaignId)).limit(1);
  if (!campaign) throw new ZtrError('not_found', `campaign "${l.campaignId}" not found`);
  const compilable = await loadCompilable(tx, l.campaignId, l.campaignVersion);
  const sequencer = (await ctx.capability('sequence.run@1')) as SequenceRun;
  const steps = compileLaunchSteps(compilable.steps);
  const [limit] = await tx
    .select()
    .from(schema.autoSendLimit)
    .where(and(eq(schema.autoSendLimit.launchId, l.id), eq(schema.autoSendLimit.status, 'open')))
    .orderBy(desc(schema.autoSendLimit.createdAt))
    .limit(1);
  if (!limit) throw new ZtrError('conflict', 'the launch has no open auto-send limit', { reason: 'auto_send_limit_closed' });
  const purpose = (campaign.purpose as Purpose | null) ?? 'marketing';
  const load = await handOverLoad(tx, i.toolId, steps);
  if (load) await lockHandOvers(tx, ctx.workspaceId, load.tool);

  const en = schema.enrollment;
  const enrolments = await tx
    .select()
    .from(en)
    .where(and(eq(en.launchId, l.id), eq(en.state, 'active')))
    .orderBy(en.personId)
    .for('update');
  const m = schema.campaignLaunchMessage;
  const rows = await tx
    .select()
    .from(m)
    .where(and(eq(m.launchId, l.id), eq(m.channel, 'email'), eq(m.state, 'ready')))
    .orderBy(m.personId, m.stepPosition);
  const byPerson = new Map<string, (typeof rows)[number][]>();
  for (const r of rows) byPerson.set(r.personId, [...(byPerson.get(r.personId) ?? []), r]);

  const skipped: DelegatedStart['skipped'] = [];
  const endEnrolment = async (e: Enrollment, reason: string, reasons?: string[]) => {
    await transition(tx, e.id, { state: e.state, version: e.version }, { state: 'failed', nextRunAt: null, expectedTransition: null, pausedReason: reason.slice(0, 500) });
    skipped.push({ personId: e.personId, reason });
    await emitEvent(tx, ctx.workspaceId, {
      type: 'campaign_launch.recipient_skipped',
      actor: ctx.principal.id,
      entityType: 'campaign_launch',
      entityId: l.id,
      payload: { launchId: l.id, enrollmentId: e.id, personId: e.personId, reasons: reasons ?? [reason] },
    });
  };

  const marks = await launchMarks(tx, l.id);
  const recipients: SequenceLaunchRecipient[] = [];
  const pending = new Map<string, { e: Enrollment; contactPointId: string; messages: (typeof rows)[number][] }>();
  for (const e of enrolments) {
    const messages = byPerson.get(e.personId) ?? [];
    if (messages.length !== steps.length) {
      await endEnrolment(e, 'no_reviewed_message');
      continue;
    }
    const mark = marks.get(e.personId);
    const cp = mark ? await handedContact(tx, e.personId, mark.contactPointId) : await bestEmailContact(tx, e.personId);
    if (!cp) {
      await endEnrolment(e, 'no_email');
      continue;
    }
    const gate = await evaluateGate(tx, 'enroll', {
      personId: e.personId,
      contactPointId: cp.id,
      channel: 'email',
      purpose,
      ...(isSendingTool(i.toolId) ? { sendingTool: i.toolId } : {}),
      at: now,
    });
    const blocking = gate.reasons.map((r) => r.code as string).filter((c) => !LAUNCH_DEFERRABLE.has(c));
    if (!gate.allowed && blocking.length > 0) {
      await endEnrolment(e, `blocked: ${blocking.join(', ')}`, blocking);
      continue;
    }
    if (load && (await passesLimit(tx, load, e.personId, now))) {
      await endEnrolment(e, MESSAGE_LIMIT);
      continue;
    }
    const vars = await loadStepVars(tx, e.personId, null);
    recipients.push({
      personId: e.personId,
      email: cp.value,
      externalRef: e.id,
      ...(vars.first_name ? { firstName: vars.first_name } : {}),
      ...(vars.company ? { company: vars.company } : {}),
      messages: messages.map((x) => ({ stepPosition: x.stepPosition, subject: x.subject ?? '', body: x.body ?? '' })),
    });
    pending.set(e.id, { e, contactPointId: cp.id, messages });
  }

  let providerCampaignId = '';
  let accepted = new Set<string>();
  let rejected = new Map<string, string>();
  if (recipients.length > 0 || marks.size > 0) {
    const input: SequenceLaunchStartInput = {
      launchId: l.id,
      name: `${campaign.name}`.slice(0, 200) || 'Launch',
      recipients,
      steps,
      senderIds: i.senderIds,
      dailyCap: Math.min(MAX_PROVIDER_DAILY_CAP, l.maxPerDay ?? DEFAULT_LAUNCH_DAILY_CAP),
      window: await launchWindow(tx, i.toolId),
    };
    const fresh = [...pending.values()]
      .filter(({ e }) => !marks.has(e.personId))
      .map(({ e, contactPointId }): HandoverMark => ({ launchId: l.id, personId: e.personId, enrolmentId: e.id, contactPointId, contentHash: l.contentHash!, at: now.toISOString() }));
    const written = await writeMarks(i.db, ctx.workspaceId, i.toolId, fresh);
    let out: SequenceLaunchStartResult;
    try {
      out = await sequencer.start(ROUTED, input, { idempotencyKey: l.id });
    } catch (err) {
      if (!nobodyTaken(err)) throw maybeHandedOver(err, i.toolName);
      // Marks that cannot be deleted now only keep the launch as it is; the tool's own error matters more.
      await withWorkspace(i.db, ctx.workspaceId, (own) => deleteMarks(own, i.toolId, l.id, written)).catch(() => {});
      throw err;
    }
    const servedBy = capabilityServedBy(sequencer);
    if (servedBy !== null && servedBy !== i.toolId) {
      throw new ZtrError('conflict', `the sequencing provider that answered is "${servedBy}", not the launch's sender "${i.toolId}"`, { reason: 'sender_mismatch' });
    }
    tool.answered = true;
    providerCampaignId = out.campaignId;
    accepted = new Set(out.accepted);
    rejected = new Map(out.rejected.map((x) => [x.externalRef, x.reason]));
    const asked = new Set([...pending.values()].map(({ e }) => e.personId));
    await deleteMarks(tx, i.toolId, l.id, [...asked]);
    await stopMarks(tx, i.toolId, l.id, [...marks.keys()].filter((id) => !asked.has(id)), now);
  }

  const byPosition = new Map(steps.map((s) => [s.position, s.index]));
  let handed = 0;
  for (const { e, contactPointId, messages } of pending.values()) {
    if (!accepted.has(e.id)) {
      await endEnrolment(e, `upstream_rejected: ${rejected.get(e.id) ?? 'not accepted'}`);
      continue;
    }
    const ok = await transition(tx, e.id, { state: e.state, version: e.version }, {
      nextRunAt: null,
      channelAccountId: null,
      expectedTransition: expecting(providerCampaignId),
      stepPosition: steps[0]!.position,
    });
    if (!ok) throw new ZtrError('conflict', `enrolment "${e.id}" changed during the launch start`);
    for (const msg of messages) {
      const id = randomUUID();
      const stepIndex = byPosition.get(msg.stepPosition)!;
      await tx.insert(schema.dispatch).values({
        id,
        workspaceId: ctx.workspaceId,
        operationId: delegatedOperationId(e.id, l.campaignVersion, msg.stepPosition),
        state: 'delegated',
        personId: e.personId,
        contactPointId,
        channelAccountId: null,
        enrollmentId: e.id,
        purpose,
        provider: DELEGATED_PROVIDER,
        contentHash: msg.contentHash,
        rendered: { subject: msg.subject ?? '', text: msg.body ?? '' },
        delegateRef: delegateRefFor(providerCampaignId, stepIndex),
        sequencerToolId: i.toolId,
      });
      await emitEvent(tx, ctx.workspaceId, {
        type: 'dispatch.delegated',
        actor: ctx.principal.id,
        entityType: 'dispatch',
        entityId: id,
        payload: { dispatchId: id, enrollmentId: e.id, personId: e.personId, campaignId: providerCampaignId, launchId: l.id, autoSendLimitId: limit.id, stepIndex, contentHash: msg.contentHash },
      });
    }
    handed++;
  }
  if (handed > 0) {
    await tx
      .update(schema.autoSendLimit)
      .set({ usedCount: sql`${schema.autoSendLimit.usedCount} + ${handed}` })
      .where(eq(schema.autoSendLimit.id, limit.id));
  }
  await tx.update(schema.campaignLaunch).set({ status: 'running', startedAt: now, updatedAt: new Date() }).where(eq(schema.campaignLaunch.id, l.id));
  await emitEvent(tx, ctx.workspaceId, {
    type: 'campaign_launch.started',
    actor: ctx.principal.id,
    entityType: 'campaign_launch',
    entityId: l.id,
    payload: {
      launchId: l.id,
      campaignId: l.campaignId,
      delegated: true,
      toolIds: [i.toolId],
      providerCampaignId,
      autoSendLimitIds: [limit.id],
      senderIds: i.senderIds,
      dailyCap: Math.min(MAX_PROVIDER_DAILY_CAP, l.maxPerDay ?? DEFAULT_LAUNCH_DAILY_CAP),
      name: campaign.name,
      handedOff: handed,
      skipped: skipped.length,
    },
  });
  // The enrolments that ended above did so before the launch ran, so nothing has finished it yet.
  await finishLaunchIfDone(tx, ctx.workspaceId, l.id);
  return { toolId: i.toolId, providerCampaignId, handedOff: handed, skipped };
}

/**
 * Gate reasons that only mean "not now" (a sequencing provider paces and windows the sends itself). `frequency_cap` is
 * here because `passesLimit` decides about the same limit, with more to go by.
 */
const LAUNCH_DEFERRABLE = new Set(['quiet_hours', 'frequency_cap', 'account_cap', 'account_unhealthy', 'dns_failed']);
