// Dispatch records: creation with the gate at `enroll`, approval binding,
// auto-send limit auto-approval, draft edits that void approvals, and cancellation helpers.
import { createHash, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { ZtrError, type Principal } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { evaluateGate, loadPolicySettings } from '../gate/gate.js';
import { startOfLocalDay } from '../gate/quiet-hours.js';
import type { Purpose } from '../permission/ledger.js';
import { APPROVAL_TTL_MS, bindingHash, isUuid } from '../registry/approval.js';
import { emitEvent } from '../registry/events.js';
import { canonicalJson } from '../registry/idempotency.js';
import type { EnqueueInTx } from '../registry/execute.js';
import { QUEUES } from '../jobs/queues.js';
import { isOwnerAssistant, loadLimits } from '../usage/limits.js';
import { providerFor } from './transport.js';
import { campaignLimitHash } from './limit-scope.js';

export type Dispatch = typeof schema.dispatch.$inferSelect;
export type DispatchState = Dispatch['state'];

export interface Rendered {
  subject: string;
  text: string;
  html?: string;
}

export interface CreateDispatchInput {
  operationId: string;
  personId: string;
  contactPointId: string;
  channelAccountId: string;
  enrollmentId?: string;
  purpose: Purpose;
  rendered: Rendered;
  maxCostMicros?: number;
  /** Hash of the campaign step template the text was rendered from (matched against auto-send limits). */
  templateHash?: string;
}

export interface CreateDispatchOpts {
  now?: Date;
  /** When given, an auto-approved dispatch is enqueued on `QUEUES.dispatchSend` in `tx`. */
  enqueue?: EnqueueInTx;
}

/** States in which a dispatch has not started sending and can still be cancelled or edited. */
export const OPEN_STATES = ['pending_approval', 'approved'] as const satisfies readonly DispatchState[];

/** Prefix of `approval.decided_by` for approvals granted by an auto-send limit. */
export const AUTO_SEND_LIMIT_DECIDER = 'auto_send_limit:';

/** Prefix of `approval.decided_by` for a message the approval mode authorised. */
export const LIMITS_DECIDER = 'limits:';

/** `dispatch.authorization`: a single message the approval mode authorised, by whom and when. */
export interface DispatchAuthorization {
  by: 'limits';
  principalId: string;
  at: string;
}

/**
 * A single message (one message to one person, `SINGLE_MESSAGE_ACTIONS`) from an
 * owner assistant runs without a per-message ticket in `ask_launches` and `within_limits`; in
 * `ask_every` (and for anyone else) it keeps its dispatch ticket. Owner assistants reach
 * `createDispatch` / `createChannelDispatch` without an enrolment or launch only through those
 * actions (`inbox.reply.draft` with text, `dispatch.channel.create`, and the WhatsApp and Telegram
 * reply and send actions, which call it); an AI draft is created by the AI run's principal, never one.
 * The gate still runs at enroll and again at send.
 */
export async function singleMessageAuthorization(tx: Tx, principal: Principal, now: Date): Promise<DispatchAuthorization | null> {
  if (!isOwnerAssistant(principal)) return null;
  const limits = await loadLimits(tx);
  if (limits.approvalMode === 'ask_every') return null;
  return { by: 'limits', principalId: principal.id, at: now.toISOString() };
}

/**
 * The approved dispatch-kind approval row of a message the approval mode authorised (no person
 * decides it; `decided_by` is `limits:<principal>`, never read as a person).
 */
export async function insertLimitsApproval(tx: Tx, d: Dispatch, auth: DispatchAuthorization, now: Date, priceMicros?: number): Promise<string> {
  const [a] = await tx
    .insert(schema.approval)
    .values({
      workspaceId: d.workspaceId,
      kind: 'dispatch',
      status: 'approved',
      requestedBy: auth.principalId,
      decidedBy: `${LIMITS_DECIDER}${auth.principalId}`,
      decidedAt: now,
      input: { dispatchId: d.id },
      bindingHash: currentBinding(d),
      preview: { dispatchId: d.id, authorization: auth, cost: dispatchCostPreview(d, priceMicros) },
      expiresAt: null,
    })
    .returning({ id: schema.approval.id });
  return a!.id;
}

export function contentHash(rendered: Rendered): string {
  const r = { subject: rendered.subject, text: rendered.text, html: rendered.html ?? null };
  return createHash('sha256').update(canonicalJson(r)).digest('hex');
}

export interface BindingParts {
  workspaceId: string;
  channelAccountId: string | null;
  contactPointId: string | null;
  contentHash: string | null;
  purpose: string;
  provider: string;
  maxCostMicros: number | null;
}

/** What an approval of this dispatch is bound to; any change voids the approval. */
export function dispatchBindingHash(d: BindingParts): string {
  return bindingHash({
    workspaceId: d.workspaceId,
    channelAccountId: d.channelAccountId,
    contactPointId: d.contactPointId,
    contentHash: d.contentHash,
    purpose: d.purpose,
    provider: d.provider,
    maxCostMicros: d.maxCostMicros,
  });
}

/** The binding hash of a dispatch row as it stands now. */
export function currentBinding(d: Dispatch): string {
  return dispatchBindingHash({
    workspaceId: d.workspaceId,
    channelAccountId: d.channelAccountId,
    contactPointId: d.contactPointId,
    contentHash: d.contentHash,
    purpose: d.purpose,
    provider: d.provider,
    maxCostMicros: d.maxCostMicros,
  });
}

async function loadAccount(tx: Tx, channelAccountId: string) {
  const notFound = () => new ZtrError('not_found', `channel account "${channelAccountId}" not found`);
  if (!isUuid(channelAccountId)) throw notFound();
  const [row] = await tx.select().from(schema.channelAccount).where(eq(schema.channelAccount.id, channelAccountId));
  if (!row) throw notFound();
  return row;
}

/**
 * Core's own figure for the most one message costs on each non-email channel, in micro-USD. Only a
 * fallback: where the connected tool declares a price (`channelPriceMicros`), that price is shown and
 * held. Each figure is the dearest price among the first-party providers. WhatsApp: 360dialog, Meta's
 * highest marketing rate ($0.1597) plus 7%. Voice: Retell, ten minutes at $0.44. The Telegram and
 * LinkedIn providers charge nothing per message.
 */
export const CHANNEL_MESSAGE_ESTIMATE_MICROS: Readonly<Record<'whatsapp' | 'telegram' | 'voice' | 'linkedin', number>> = {
  whatsapp: 171_000,
  voice: 4_400_000,
  telegram: 0,
  linkedin: 0,
};

/** The channel of a non-email `provider` (`<channel>:<toolId>`), or null for a mailbox provider. */
function paidChannelOf(provider: string): string | null {
  const i = provider.indexOf(':');
  return i < 0 ? null : provider.slice(0, i);
}

/** Core's per-message estimate for a non-email provider; an unknown channel gets the highest one. */
export function channelMessageEstimate(provider: string): number {
  const ch = paidChannelOf(provider);
  if (ch === null) return 0;
  const known = (CHANNEL_MESSAGE_ESTIMATE_MICROS as Record<string, number>)[ch];
  return known ?? Math.max(...Object.values(CHANNEL_MESSAGE_ESTIMATE_MICROS));
}

/**
 * The budget-check cap stored on a non-email dispatch: the caller's `maxCostMicros` may only lower the
 * price of one message (`priceMicros`), never raise it. No stated maximum leaves it unset.
 */
export function channelCostCap(priceMicros: number, stated: number | undefined): number | undefined {
  return stated === undefined ? undefined : Math.min(stated, priceMicros);
}

export interface DispatchCost {
  maxMicros: number;
  currency: 'USD';
  basis: string;
  /** True for every non-email channel: the provider bills at send, so only a person decides it. */
  paidChannel: boolean;
  /** The maximum the requester stated (a key or a person), shown as theirs; it is not the estimate. */
  requestedMaxMicros?: number;
}

/** Dollars, with up to four decimals where the cents alone would hide a part ($0.171). */
const usd = (micros: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(micros / 1_000_000);

/**
 * The cost a dispatch ticket shows: the person approving the message approves
 * this cost with it. The figure never comes from the requester: an email goes out through a
 * connected mailbox, which bills nothing per message; a non-email channel shows `priceMicros`, the
 * connected tool's price that is held at send, or without one core's own figure
 * (`CHANNEL_MESSAGE_ESTIMATE_MICROS`). A maximum the requester stated is shown beside it, labelled
 * as theirs. Whether only a person may decide the ticket is decided from the dispatch's provider
 * (`dispatchTicketCarriesCost`).
 */
export function dispatchCostPreview(d: Pick<Dispatch, 'provider' | 'maxCostMicros'>, priceMicros?: number): DispatchCost {
  const stated = d.maxCostMicros;
  const requested =
    stated !== null
      ? ` The requester stated a maximum of ${usd(stated)}; that figure was stated by the requester, not estimated by core, and only lowers the spend-budget check.`
      : '';
  const requestedField = stated !== null ? { requestedMaxMicros: stated } : {};
  const channel = paidChannelOf(d.provider);
  if (channel === null) {
    return { maxMicros: 0, currency: 'USD', basis: `sent through a connected mailbox: no per-message charge.${requested}`, paidChannel: false, ...requestedField };
  }
  const maxMicros = priceMicros ?? channelMessageEstimate(d.provider);
  const basis =
    priceMicros === undefined
      ? `core's estimate of the most one ${channel} message costs (${usd(maxMicros)}); the ${channel} provider bills its own price at send.`
      : priceMicros === 0
        ? `the connected ${channel} tool has no charge per message.`
        : `the price of one ${channel} message in the connected tool (${usd(maxMicros)}); this much is held when it is sent.`;
  return { maxMicros, currency: 'USD', basis: `${basis}${requested}`, paidChannel: true, ...requestedField };
}

/**
 * Inserts the pending dispatch-kind approval a human decides on (bound to the dispatch as it stands).
 * `priceMicros`: the connected tool's price of a non-email message, shown on the ticket.
 */
export async function insertPendingApproval(tx: Tx, d: Dispatch, requestedBy: string, now: Date, priceMicros?: number): Promise<string> {
  const [row] = await tx
    .insert(schema.approval)
    .values({
      workspaceId: d.workspaceId,
      kind: 'dispatch',
      status: 'pending',
      requestedBy,
      input: { dispatchId: d.id },
      bindingHash: currentBinding(d),
      preview: {
        dispatchId: d.id,
        personId: d.personId,
        contactPointId: d.contactPointId,
        channelAccountId: d.channelAccountId,
        purpose: d.purpose,
        subject: (d.rendered as Rendered | null)?.subject ?? null,
        cost: dispatchCostPreview(d, priceMicros),
      },
      expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS),
    })
    .returning({ id: schema.approval.id });
  await emitEvent(tx, d.workspaceId, {
    type: 'approval.requested',
    actor: requestedBy,
    entityType: 'approval',
    entityId: row!.id,
    payload: { approvalId: row!.id, kind: 'dispatch', dispatchId: d.id },
  });
  return row!.id;
}

interface AutoSendLimitQuery {
  personId: string;
  channelAccountId: string;
  enrollmentId: string | null;
  templateHash: string | null;
  maxCostMicros: number | null;
  /** The dispatch's own content hash (`contentHash(rendered)`). */
  contentHash: string;
}

/**
 * A reviewed launch whose `content_hash` a person approved; null for no launch, or for
 * a launch from before review existed (backfilled: its limit keeps the old template checks).
 */
async function reviewedLaunch(tx: Tx, launchId: string | null): Promise<{ id: string; contentHash: string; status: string } | null> {
  if (!launchId) return null;
  const [l] = await tx
    .select({
      id: schema.campaignLaunch.id,
      contentHash: schema.campaignLaunch.contentHash,
      status: schema.campaignLaunch.status,
      approvalId: schema.campaignLaunch.approvalId,
      authorization: schema.campaignLaunch.authorization,
    })
    .from(schema.campaignLaunch)
    .where(eq(schema.campaignLaunch.id, launchId))
    .limit(1);
  if (!l || l.contentHash === null) return null;
  // A launch's authorization covers exactly the content it was given for, whoever decided.
  if (l.authorization) return l.authorization.contentHash === l.contentHash ? { id: l.id, contentHash: l.contentHash, status: l.status } : null;
  return l.approvalId !== null ? { id: l.id, contentHash: l.contentHash, status: l.status } : null;
}

/**
 * A launch's limit covers a send only for a recipient still included in the launch, for the step
 * the enrollment is on, when the launch may send and a `ready` reviewed message for that person
 * and step carries exactly this content and this mailbox.
 */
async function reviewedMessageCovers(
  tx: Tx,
  launch: { id: string; status: string },
  q: AutoSendLimitQuery,
  stepPosition: number,
): Promise<boolean> {
  if (launch.status !== 'approved' && launch.status !== 'running') return false;
  const r = schema.campaignLaunchRecipient;
  const [rec] = await tx
    .select({ state: r.state })
    .from(r)
    .where(and(eq(r.launchId, launch.id), eq(r.personId, q.personId)))
    .limit(1);
  if (rec?.state !== 'included') return false;
  const m = schema.campaignLaunchMessage;
  const [msg] = await tx
    .select({ id: m.id })
    .from(m)
    .where(
      and(
        eq(m.launchId, launch.id),
        eq(m.personId, q.personId),
        eq(m.stepPosition, stepPosition),
        eq(m.state, 'ready'),
        eq(m.contentHash, q.contentHash),
        or(isNull(m.senderRef), eq(m.senderRef, q.channelAccountId)),
      ),
    )
    .limit(1);
  return !!msg;
}

/**
 * Finds an open, unexpired auto-send limit that covers the dispatch and takes one use from it. The
 * auto-send limit row is locked (`FOR UPDATE`) while its counts are checked and `used_count` is
 * incremented, so concurrent creations never exceed `max_total` or `max_per_day`.
 */
async function claimAutoSendLimit(tx: Tx, q: AutoSendLimitQuery, now: Date): Promise<{ id: string; launchId: string | null } | null> {
  const e = schema.autoSendLimit;
  const candidates = await tx
    .select()
    .from(e)
    .where(and(eq(e.status, 'open'), or(isNull(e.expiresAt), gt(e.expiresAt, now))))
    .orderBy(asc(e.createdAt));
  if (candidates.length === 0) return null;

  let campaign: { campaignId: string; campaignVersion: number; launchId: string | null; stepPosition: number } | null = null;
  if (q.enrollmentId) {
    const [en] = await tx
      .select({
        campaignId: schema.enrollment.campaignId,
        campaignVersion: schema.enrollment.campaignVersion,
        launchId: schema.enrollment.launchId,
        stepPosition: schema.enrollment.stepPosition,
      })
      .from(schema.enrollment)
      .where(eq(schema.enrollment.id, q.enrollmentId));
    campaign = en ?? null;
  }
  // The enrollment's reviewed launch: then only that launch's limit, and only for its stored message.
  const ownLaunch = await reviewedLaunch(tx, campaign?.launchId ?? null);

  const settings = await loadPolicySettings(tx);
  const dayStart = startOfLocalDay(now, settings.timezone);

  // Only a campaign step claims, and only an auto-send limit bound to that campaign's version and copy: an
  // auto-send limit without a campaign, version or template hash matches nothing.
  if (!campaign || !q.templateHash) return null;
  for (const c of candidates) {
    if (c.campaignId === null || c.campaignId !== campaign.campaignId) continue;
    if (c.campaignVersion === null || c.campaignVersion !== campaign.campaignVersion) continue;
    if (c.templateHash === null) continue;
    if (c.channelAccountId !== null && c.channelAccountId !== q.channelAccountId) continue;
    const limitLaunch = ownLaunch && c.launchId === ownLaunch.id ? ownLaunch : await reviewedLaunch(tx, c.launchId);
    if (ownLaunch || limitLaunch) {
      // A reviewed launch's limit serves only that launch's enrollments, and they ride
      // no other limit; the limit's hash is the content hash a person approved.
      if (!ownLaunch || !limitLaunch || limitLaunch.id !== ownLaunch.id) continue;
      if (c.templateHash !== ownLaunch.contentHash) continue;
      if (!(await reviewedMessageCovers(tx, ownLaunch, q, campaign.stepPosition))) continue;
      if (c.maxCostMicros !== null && (q.maxCostMicros === null || q.maxCostMicros > c.maxCostMicros)) continue;
      // Approved by the reviewed launch: the send re-checks the launch (pause, cancel, recipient, message).
      if (await lockAndCount(tx, c.id, now, dayStart)) return { id: c.id, launchId: ownLaunch.id };
      continue;
    }
    const scope = await campaignLimitHash(tx, {
      campaignId: c.campaignId,
      campaignVersion: c.campaignVersion,
      listId: c.listId,
      channelAccountId: c.channelAccountId,
      maxPerDay: c.maxPerDay,
      maxTotal: c.maxTotal,
    }).catch(() => null);
    if (!scope || scope.hash !== c.templateHash || !scope.stepHashes.has(q.templateHash)) continue;
    if (c.maxCostMicros !== null && (q.maxCostMicros === null || q.maxCostMicros > c.maxCostMicros)) continue;
    if (c.listId !== null) {
      const s = schema.contactListSnapshot;
      const [snap] = await tx
        .select({ personIds: s.personIds })
        .from(s)
        .where(eq(s.listId, c.listId))
        .orderBy(desc(s.version))
        .limit(1);
      if (!snap || !snap.personIds.includes(q.personId)) continue;
    }

    if (await lockAndCount(tx, c.id, now, dayStart)) return { id: c.id, launchId: null };
  }
  return null;
}

/**
 * Takes one use of a reviewed launch's own auto-send limit for one of its non-email messages:
 * the open, unexpired limit tied to `launch` whose hash is the content hash a person
 * approved, with room under `max_total` / `max_per_day` and a per-message cost within its maximum.
 * Returns the limit id, or null when nothing covers it (the message then needs its own approval).
 */
export async function claimLaunchLimit(
  tx: Tx,
  launch: { id: string; contentHash: string },
  costMicros: number | null,
  now: Date,
): Promise<string | null> {
  const e = schema.autoSendLimit;
  const candidates = await tx
    .select()
    .from(e)
    .where(and(eq(e.launchId, launch.id), eq(e.status, 'open'), eq(e.templateHash, launch.contentHash), or(isNull(e.expiresAt), gt(e.expiresAt, now))))
    .orderBy(asc(e.createdAt));
  if (candidates.length === 0) return null;
  const settings = await loadPolicySettings(tx);
  const dayStart = startOfLocalDay(now, settings.timezone);
  for (const c of candidates) {
    if (c.maxCostMicros !== null && (costMicros === null || costMicros > c.maxCostMicros)) continue;
    // `maxCostMicros` is the launch's reviewed total: a running sum of what this limit already
    // authorized is checked under the limit's lock, not each message against the total.
    if (await lockAndCount(tx, c.id, now, dayStart, c.maxCostMicros !== null ? { maxTotalMicros: c.maxCostMicros, costMicros: costMicros ?? 0 } : undefined)) return c.id;
  }
  return null;
}

/** What one auto-send limit has authorized so far: the maximum cost of every dispatch it approved. */
async function authorizedCostMicros(tx: Tx, limitId: string): Promise<number> {
  const a = schema.approval;
  const d = schema.dispatch;
  const [{ total } = { total: 0 }] = await tx
    .select({ total: sql<number>`coalesce(sum(${d.maxCostMicros}), 0)::bigint` })
    .from(d)
    .innerJoin(a, eq(a.id, d.approvalId))
    .where(eq(a.decidedBy, `${AUTO_SEND_LIMIT_DECIDER}${limitId}`));
  return Number(total);
}

/** Locks a limit, re-checks it is open and under its counts, and takes one use; false when it cannot. */
async function lockAndCount(
  tx: Tx,
  limitId: string,
  now: Date,
  dayStart: Date,
  cost?: { maxTotalMicros: number; costMicros: number },
): Promise<boolean> {
  const e = schema.autoSendLimit;
  const [locked] = await tx.select().from(e).where(eq(e.id, limitId)).for('update');
  if (!locked || locked.status !== 'open') return false;
  if (locked.expiresAt !== null && locked.expiresAt.getTime() <= now.getTime()) return false;
  if (locked.maxTotal !== null && locked.usedCount >= locked.maxTotal) return false;
  if (cost && (await authorizedCostMicros(tx, limitId)) + cost.costMicros > cost.maxTotalMicros) return false;
  if (locked.maxPerDay !== null) {
    const a = schema.approval;
    const [{ n } = { n: 0 }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(a)
      .where(and(eq(a.decidedBy, `${AUTO_SEND_LIMIT_DECIDER}${limitId}`), gte(a.decidedAt, dayStart)));
    if (Number(n) >= locked.maxPerDay) return false;
  }
  await tx
    .update(e)
    .set({ usedCount: sql`${e.usedCount} + 1` })
    .where(eq(e.id, limitId));
  return true;
}

/**
 * The gate `createDispatch` runs at `enroll` for an email dispatch, as a read (no rows written):
 * blocked → `blocked_by_policy` with the reasons. An AI draft runs it before its model call, so a
 * draft that could never become a dispatch costs nothing.
 */
export async function assertEmailDispatchAllowed(
  tx: Tx,
  i: Pick<CreateDispatchInput, 'personId' | 'contactPointId' | 'channelAccountId' | 'purpose' | 'maxCostMicros'>,
  now: Date,
): Promise<void> {
  const gate = await evaluateGate(tx, 'enroll', {
    personId: i.personId,
    contactPointId: i.contactPointId,
    channel: 'email',
    purpose: i.purpose,
    channelAccountId: i.channelAccountId,
    sendingTool: 'email',
    at: now,
    ...(i.maxCostMicros !== undefined ? { costMicros: i.maxCostMicros } : {}),
  });
  if (!gate.allowed) {
    throw new ZtrError('blocked_by_policy', 'the policy gate blocks this message', { reasons: gate.reasons });
  }
}

/**
 * Creates the dispatch for `operationId` (idempotent: a repeat returns the existing one). Runs the
 * gate at `enroll` (blocked → `blocked_by_policy` with the reasons). Starts `approved` when an
 * open auto-send limit covers it, else `pending_approval` with a pending dispatch-kind approval.
 */
export async function createDispatch(
  tx: Tx,
  i: CreateDispatchInput,
  principal: Principal,
  opts: CreateDispatchOpts = {},
): Promise<{ dispatchId: string; state: DispatchState }> {
  const now = opts.now ?? new Date();
  const d = schema.dispatch;
  const existing = async () => {
    const [row] = await tx.select({ id: d.id, state: d.state }).from(d).where(eq(d.operationId, i.operationId));
    return row ? { dispatchId: row.id, state: row.state } : null;
  };
  const prior = await existing();
  if (prior) return prior;

  const account = await loadAccount(tx, i.channelAccountId);
  await assertEmailDispatchAllowed(tx, i, now);

  const id = randomUUID();
  const inserted = await tx
    .insert(d)
    .values({
      id,
      workspaceId: principal.workspaceId,
      operationId: i.operationId,
      state: 'pending_approval',
      personId: i.personId,
      contactPointId: i.contactPointId,
      channelAccountId: i.channelAccountId,
      enrollmentId: i.enrollmentId ?? null,
      purpose: i.purpose,
      provider: providerFor(account),
      contentHash: contentHash(i.rendered),
      rendered: { subject: i.rendered.subject, text: i.rendered.text, ...(i.rendered.html !== undefined ? { html: i.rendered.html } : {}) },
      maxCostMicros: i.maxCostMicros ?? null,
    })
    .onConflictDoNothing({ target: [d.workspaceId, d.operationId] })
    .returning();
  const row = inserted[0];
  if (!row) {
    const again = await existing();
    if (!again) throw new ZtrError('conflict', `dispatch for operation "${i.operationId}" could not be created`);
    return again;
  }

  // Only the campaign dispatcher (core's system principal sending a step of an enrolment) rides an
  // auto-send limit. Caller-authored copy (inbox replies, free drafts, AI drafts, agents) never does: a
  // person approves every one.
  const campaignStep = principal.kind === 'system' && principal.id.startsWith('system:') && !!i.enrollmentId && !!i.templateHash;
  const claimed =
    !campaignStep
      ? null
      : await claimAutoSendLimit(
          tx,
          {
            personId: i.personId,
            channelAccountId: i.channelAccountId,
            enrollmentId: i.enrollmentId ?? null,
            templateHash: i.templateHash ?? null,
            maxCostMicros: i.maxCostMicros ?? null,
            contentHash: row.contentHash ?? contentHash(i.rendered),
          },
          now,
        );
  const autoSendLimitId = claimed?.id ?? null;
  // An owner assistant's single message (not a campaign step) in ask_launches/within_limits.
  const authorization = !autoSendLimitId && !i.enrollmentId ? await singleMessageAuthorization(tx, principal, now) : null;

  let state: DispatchState;
  let approvalId: string;
  if (authorization) {
    approvalId = await insertLimitsApproval(tx, row, authorization, now);
    state = 'approved';
  } else if (autoSendLimitId) {
    const [a] = await tx
      .insert(schema.approval)
      .values({
        workspaceId: row.workspaceId,
        kind: 'dispatch',
        status: 'approved',
        requestedBy: principal.id,
        decidedBy: `${AUTO_SEND_LIMIT_DECIDER}${autoSendLimitId}`,
        decidedAt: now,
        input: { dispatchId: row.id, autoSendLimitId },
        bindingHash: currentBinding(row),
        preview: { dispatchId: row.id, autoSendLimitId },
        expiresAt: null,
      })
      .returning({ id: schema.approval.id });
    approvalId = a!.id;
    state = 'approved';
  } else {
    approvalId = await insertPendingApproval(tx, row, principal.id, now);
    state = 'pending_approval';
  }
  await tx
    .update(d)
    .set({ approvalId, state, ...(claimed?.launchId ? { approvedByLaunchId: claimed.launchId } : {}), ...(authorization ? { authorization } : {}) })
    .where(eq(d.id, row.id));
  await emitEvent(tx, row.workspaceId, {
    type: 'dispatch.created',
    actor: principal.id,
    entityType: 'dispatch',
    entityId: row.id,
    payload: { dispatchId: row.id, state, autoSendLimitId: autoSendLimitId ?? null, enrollmentId: row.enrollmentId, ...(authorization ? { authorizedBy: authorization.by } : {}) },
  });
  if (state === 'approved' && opts.enqueue) {
    await opts.enqueue(tx, QUEUES.dispatchSend, { workspaceId: row.workspaceId, dispatchId: row.id });
  }
  return { dispatchId: row.id, state };
}

/** Loads a dispatch row, locked for update. */
export async function lockDispatch(tx: Tx, dispatchId: string): Promise<Dispatch> {
  const notFound = () => new ZtrError('not_found', `dispatch "${dispatchId}" not found`);
  if (!isUuid(dispatchId)) throw notFound();
  const [row] = await tx.select().from(schema.dispatch).where(eq(schema.dispatch.id, dispatchId)).for('update');
  if (!row) throw notFound();
  return row;
}

async function voidApproval(tx: Tx, approvalId: string | null): Promise<void> {
  if (!approvalId) return;
  await tx
    .update(schema.approval)
    .set({ status: 'void' })
    .where(and(eq(schema.approval.id, approvalId), inArray(schema.approval.status, ['pending', 'approved'])));
}

/** The price on the ticket that an edited message replaces, so that the new one shows it too. */
async function shownPrice(tx: Tx, approvalId: string | null): Promise<number | undefined> {
  if (!approvalId) return undefined;
  const [a] = await tx.select({ preview: schema.approval.preview }).from(schema.approval).where(eq(schema.approval.id, approvalId));
  const max = (a?.preview as { cost?: { maxMicros?: unknown } | null } | null)?.cost?.maxMicros;
  return typeof max === 'number' ? max : undefined;
}

export interface EditDraftInput {
  dispatchId: string;
  rendered?: Rendered;
  channelAccountId?: string;
  contactPointId?: string;
}

/**
 * Edits a dispatch that has not started sending. When the binding changes (content, account or
 * recipient), the current approval is voided and the dispatch goes back to `pending_approval`
 * with a fresh pending approval.
 */
export async function editDraft(
  tx: Tx,
  i: EditDraftInput,
  principal: Principal,
  now: Date = new Date(),
): Promise<{ dispatchId: string; state: DispatchState; approvalVoided: boolean }> {
  const row = await lockDispatch(tx, i.dispatchId);
  if (!(OPEN_STATES as readonly string[]).includes(row.state)) {
    throw new ZtrError('conflict', `dispatch "${row.id}" is ${row.state} and can no longer be edited`, {
      state: row.state,
    });
  }
  const patch: Partial<Dispatch> = {};
  if (i.rendered) {
    patch.rendered = { subject: i.rendered.subject, text: i.rendered.text, ...(i.rendered.html !== undefined ? { html: i.rendered.html } : {}) };
    patch.contentHash = contentHash(i.rendered);
  }
  if (i.channelAccountId !== undefined) {
    const account = await loadAccount(tx, i.channelAccountId);
    patch.channelAccountId = account.id;
    patch.provider = providerFor(account);
  }
  if (i.contactPointId !== undefined) {
    const notFound = () => new ZtrError('not_found', `contact point "${i.contactPointId}" not found`);
    if (!isUuid(i.contactPointId)) throw notFound();
    const [cp] = await tx.select().from(schema.contactPoint).where(eq(schema.contactPoint.id, i.contactPointId));
    if (!cp) throw notFound();
    if (cp.kind !== 'email') {
      throw new ZtrError('invalid_input', 'the recipient must be an email contact point', { fields: ['contactPointId'] });
    }
    patch.contactPointId = cp.id;
  }
  const next: Dispatch = { ...row, ...patch };
  const changed = currentBinding(next) !== currentBinding(row);
  if (!changed) {
    if (Object.keys(patch).length) await tx.update(schema.dispatch).set(patch).where(eq(schema.dispatch.id, row.id));
    return { dispatchId: row.id, state: row.state, approvalVoided: false };
  }
  await voidApproval(tx, row.approvalId);
  const approvalId = await insertPendingApproval(tx, next, principal.id, now, await shownPrice(tx, row.approvalId));
  await tx
    .update(schema.dispatch)
    .set({ ...patch, state: 'pending_approval', approvalId })
    .where(eq(schema.dispatch.id, row.id));
  await emitEvent(tx, row.workspaceId, {
    type: 'dispatch.edited',
    actor: principal.id,
    entityType: 'dispatch',
    entityId: row.id,
    payload: { dispatchId: row.id, approvalVoided: true, voidedApprovalId: row.approvalId },
  });
  return { dispatchId: row.id, state: 'pending_approval', approvalVoided: true };
}

/**
 * Cancels one dispatch that has not started sending (`pending_approval`, `approved`) or is held
 * for review. Returns false when it is already past that point (sending, accepted, …).
 */
export async function cancelDispatch(tx: Tx, dispatchId: string, reason: string, actor: string): Promise<boolean> {
  const row = await lockDispatch(tx, dispatchId);
  if (!['pending_approval', 'approved', 'held_review'].includes(row.state)) return false;
  await voidApproval(tx, row.state === 'held_review' ? null : row.approvalId);
  await tx
    .update(schema.dispatch)
    .set({ state: 'cancelled', holdReason: reason, leaseUntil: null, leaseOwner: null })
    .where(eq(schema.dispatch.id, row.id));
  await emitEvent(tx, row.workspaceId, {
    type: 'dispatch.cancelled',
    actor,
    entityType: 'dispatch',
    entityId: row.id,
    payload: { dispatchId: row.id, reason, enrollmentId: row.enrollmentId },
  });
  return true;
}

/**
 * Cancels every not-yet-sending dispatch (`pending_approval`, `approved`) for the given people
 * and/or contact point. For withdrawal propagation and erasure.
 * Returns how many were cancelled.
 */
export async function cancelOpenDispatches(
  tx: Tx,
  filter: { personIds?: string[]; contactPointId?: string },
  reason: string,
  actor: string,
): Promise<number> {
  const d = schema.dispatch;
  const scope = [];
  if (filter.personIds?.length) scope.push(inArray(d.personId, filter.personIds));
  if (filter.contactPointId) scope.push(eq(d.contactPointId, filter.contactPointId));
  if (scope.length === 0) return 0;
  const rows = await tx
    .select({ id: d.id })
    .from(d)
    .where(and(inArray(d.state, [...OPEN_STATES]), or(...scope)));
  let n = 0;
  for (const r of rows) if (await cancelDispatch(tx, r.id, reason, actor)) n++;
  return n;
}

/**
 * Subscriber for `approval.decided`: an approved dispatch-kind ticket whose binding still matches
 * moves its dispatch to `approved` (and enqueues the send); a mismatch voids it; a rejection
 * cancels the dispatch.
 */
export async function onDispatchApprovalDecided(
  tx: Tx,
  payload: { approvalId?: string; kind?: string; status?: string },
  enqueue?: EnqueueInTx,
): Promise<void> {
  if (payload.kind !== 'dispatch' || !payload.approvalId || !isUuid(payload.approvalId)) return;
  const d = schema.dispatch;
  const [found] = await tx.select({ id: d.id }).from(d).where(eq(d.approvalId, payload.approvalId));
  if (!found) return;
  const row = await lockDispatch(tx, found.id);
  if (row.state !== 'pending_approval' || row.approvalId !== payload.approvalId) return;
  if (payload.status === 'rejected') {
    await cancelDispatch(tx, row.id, 'approval rejected', 'system');
    return;
  }
  if (payload.status !== 'approved') return;
  const [a] = await tx.select().from(schema.approval).where(eq(schema.approval.id, payload.approvalId));
  if (!a || a.status !== 'approved') return;
  if (a.bindingHash !== currentBinding(row)) {
    await voidApproval(tx, a.id);
    return;
  }
  await tx.update(d).set({ state: 'approved' }).where(eq(d.id, row.id));
  if (enqueue) await enqueue(tx, QUEUES.dispatchSend, { workspaceId: row.workspaceId, dispatchId: row.id });
}
