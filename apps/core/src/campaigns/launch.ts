// Campaign launches. A campaign stays a versioned definition; a launch owns one
// run of it: the audience (a live list is snapshotted when the launch is created, picked people are
// stored as given), the senders (at most one per channel), the limits and, later, the approval.
//
// Nothing here approves or sends. `create` stores a `draft`; review and submit freeze the
// content and ask a person for the approval. `pause`, `resume`, `cancel` and `remove_recipient`
// only ever stop or restart what a person already approved:
// - native sending: the dispatcher claims an enrollment with a `launch_id` only while its launch is
//   `approved` or `running`, so a pause also holds people already enrolled;
// - delegated sending (a sequencing tool such as VoyCiv sends): core emits
//   `campaign_launch.paused|resumed|cancelled`, and the tool pauses, resumes or stops its campaign
//   for that launch upstream (core never imports a tool).
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { Target, ZtrError, type Principal } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { evaluateGate } from '../gate/gate.js';
import { CHANNELS } from '../gate/channels.js';
import { isSendingTool } from '../gate/sending-rules.js';
import { cancelDispatch } from '../dispatch/create.js';
import { canonicalJson } from '../registry/idempotency.js';
import { CHANNEL_TOOL } from '../dispatch/channel.js';
import { emitEvent } from '../registry/events.js';
import { waitForLock } from '../registry/lock-wait.js';
import { compileLaunchSteps, loadCompilable } from '../sequence/compile.js';
import { launchMarks } from '../sequence/handover.js';
import { MESSAGE_LIMIT, handOverLoad, overLimit, type HandOverLoad } from '../sequence/message-limit.js';
import type { Purpose } from '../permission/ledger.js';
import { livePeople, snapshotContactList } from '../selling/lists.js';
import { LIVE_STATES, transition } from './enrollment.js';
import { loadCampaign } from './campaigns.js';
import { alreadyReached } from './reached.js';
import { isWebSession, loadLimits } from '../usage/limits.js';

export type Launch = typeof schema.campaignLaunch.$inferSelect;
export type LaunchStatus = Launch['status'];

/** Most people one launch may hold. */
export const LAUNCH_MAX_RECIPIENTS = 50_000;

const ChannelEnum = z.enum(CHANNELS);

/**
 * Who sends one channel of a launch: core's mailbox sender (`accountIds` are channel accounts),
 * or a tool (`toolId`, its own sender ids in `accountIds`), e.g. VoyCiv for email. A tool with several
 * sending connections (the `sequencers` tool: Instantly, Smartlead, lemlist) is named with `providerId`.
 */
export const Sender = z.discriminatedUnion('via', [
  z.object({ channel: ChannelEnum, via: z.literal('mailbox'), accountIds: z.array(z.uuid()).min(1).max(50) }).strict(),
  z
    .object({
      channel: ChannelEnum,
      via: z.literal('tool'),
      toolId: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/),
      /** Which connection of the tool sends, when it has several (e.g. `sequencers`: instantly, smartlead, lemlist). Absent: the tool's default. */
      providerId: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/).optional(),
      accountIds: z.array(z.string().min(1).max(200)).max(50).default([]),
    })
    .strict(),
]);
export type Sender = z.infer<typeof Sender>;

export const LaunchLimits = z
  .object({
    maxPerDay: z.number().int().min(1).max(100_000).optional(),
    maxTotal: z.number().int().min(1).max(LAUNCH_MAX_RECIPIENTS * 30).optional(),
    maxCostMicros: z.number().int().min(0).optional(),
  })
  .strict();
export type LaunchLimits = z.infer<typeof LaunchLimits>;

export const LaunchCreateInput = z
  .object({
    campaignId: z.uuid(),
    target: Target,
    /** At most one per channel. Empty: the campaign's `delivery` decides (native: the oldest active mailbox). */
    senders: z.array(Sender).max(CHANNELS.length).default([]),
    limits: LaunchLimits.default({}),
  })
  .strict();
export type LaunchCreateInput = z.infer<typeof LaunchCreateInput>;

/** Reads a target's people a page at a time (`people.list`); only for `sourceRun` and `filter`. */
export type PeoplePager = (input: Record<string, unknown>) => Promise<{ people: { id: string }[]; nextCursor: string | null }>;

/**
 * Gate reasons that only mean "not now": they never exclude a recipient from a launch. `frequency_cap` is one while core
 * sends: the message waits. A tool that sends by itself does not wait, so for such a launch the same limit leaves the
 * person out, as `message_limit` (`toolLoad`), counted with what the tool still has in hand.
 */
const DEFERRABLE = new Set(['quiet_hours', 'frequency_cap', 'account_cap', 'account_unhealthy', 'dns_failed']);

function invalid(message: string, details?: Record<string, unknown>): ZtrError {
  return new ZtrError('invalid_input', message, details);
}

/**
 * Checks the senders: one per channel, mailboxes that exist, tools that are installed and
 * `active`. Throws `invalid_input` naming the problem.
 */
export async function validateSenders(tx: Tx, senders: Sender[]): Promise<void> {
  const seen = new Set<string>();
  for (const s of senders) {
    if (seen.has(s.channel)) throw invalid(`two senders for ${s.channel}: a launch has at most one sender per channel`, { fields: ['senders'], channel: s.channel });
    seen.add(s.channel);
    if (s.via === 'mailbox') {
      if (s.channel !== 'email') throw invalid(`a mailbox sends email only, not ${s.channel}`, { fields: ['senders'], channel: s.channel });
      const rows = await tx
        .select({ id: schema.channelAccount.id, status: schema.channelAccount.status })
        .from(schema.channelAccount)
        .where(inArray(schema.channelAccount.id, s.accountIds));
      const found = new Map(rows.map((r) => [r.id, r.status]));
      for (const id of s.accountIds) {
        if (!found.has(id)) throw invalid(`mailbox "${id}" not found`, { fields: ['senders'], accountId: id });
      }
      continue;
    }
    // A tool sends a non-email channel only when it is that channel's tool (WhatsApp by `whatsapp`,
    // and so on); email tool senders are checked against the active sequencing providers.
    if (s.channel !== 'email' && CHANNEL_TOOL[s.channel] !== s.toolId) {
      throw invalid(`the tool "${s.toolId}" cannot send ${s.channel}; the ${s.channel} sender is the "${CHANNEL_TOOL[s.channel]}" tool`, {
        fields: ['senders'],
        channel: s.channel,
        toolId: s.toolId,
        reason: 'sender_cannot_send_channel',
      });
    }
    const [install] = await tx
      .select({ state: schema.toolInstall.state })
      .from(schema.toolInstall)
      .where(eq(schema.toolInstall.toolId, s.toolId))
      .limit(1);
    if (!install) throw invalid(`the sender tool "${s.toolId}" is not installed`, { fields: ['senders'], toolId: s.toolId });
    if (install.state !== 'active') {
      throw invalid(`the sender tool "${s.toolId}" is not active (${install.state}); connect it before launching`, {
        fields: ['senders'],
        toolId: s.toolId,
        state: install.state,
      });
    }
  }
}

/** The senders a launch gets when none are given: read from the campaign's `delivery` (the older field). */
async function defaultSenders(tx: Tx, delivery: 'native' | 'sequencer'): Promise<Sender[]> {
  if (delivery === 'sequencer') {
    throw invalid('this campaign is delivered by a sequencing tool: name it in senders (for example { channel: "email", via: "tool", toolId: "voyciv" })', { fields: ['senders'] });
  }
  const [box] = await tx
    .select({ id: schema.channelAccount.id })
    .from(schema.channelAccount)
    .where(eq(schema.channelAccount.status, 'active'))
    .orderBy(asc(schema.channelAccount.createdAt), asc(schema.channelAccount.id))
    .limit(1);
  if (!box) throw invalid('connect a mailbox or name a sender for this launch', { fields: ['senders'] });
  return [{ channel: 'email', via: 'mailbox', accountIds: [box.id] }];
}

/** The people a target names, in a stable order; a list is snapshotted first. */
async function resolveTarget(
  tx: Tx,
  target: Target,
  pager: PeoplePager | undefined,
): Promise<{ personIds: string[]; listId: string | null; listSnapshotVersion: number | null }> {
  if ('personIds' in target) return { personIds: await livePeople(tx, target.personIds.map((id) => id.toLowerCase())), listId: null, listSnapshotVersion: null };
  if ('listId' in target) {
    const snap = await snapshotContactList(tx, target.listId);
    const res = await tx.execute<{ person_ids: string[] }>(
      sql`select person_ids from contact_list_snapshot where list_id = ${target.listId}::uuid and version = ${snap.version}`,
    );
    return { personIds: res.rows[0]?.person_ids ?? [], listId: target.listId, listSnapshotVersion: snap.version };
  }
  if (!pager) throw invalid('this target needs the people listing', { fields: ['target'] });
  const base = 'sourceRun' in target ? { sourceRun: target.sourceRun } : { ...target.filter };
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await pager({ ...base, limit: 200, ...(cursor ? { cursor } : {}) });
    for (const p of page.people) ids.push(p.id);
    if (ids.length > LAUNCH_MAX_RECIPIENTS) throw invalid(`a launch holds at most ${LAUNCH_MAX_RECIPIENTS} people; narrow the target`, { fields: ['target'] });
    cursor = page.nextCursor;
  } while (cursor);
  return { personIds: [...new Set(ids)], listId: null, listSnapshotVersion: null };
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

/**
 * What a launch with these senders sends one person through the tool that gets its email as a whole campaign, beside the
 * limit of that tool. Null when core sends the email itself, or nothing limits the tool.
 */
export async function toolLoad(tx: Tx, l: { senders: readonly Sender[]; campaignId: string; campaignVersion: number }): Promise<HandOverLoad | null> {
  const email = l.senders.find((s) => s.channel === 'email');
  if (email?.via !== 'tool') return null;
  return handOverLoad(tx, email.toolId, compileLaunchSteps((await loadCompilable(tx, l.campaignId, l.campaignVersion)).steps));
}

/**
 * Why `personId` cannot be in an email launch at all (no address, suppressed, no permission, ...), or
 * null. Only reasons that do not pass with time exclude; quiet hours and caps do not. `toolId` is the tool that sends
 * the launch's email, when core does not.
 */
export async function exclusionReason(
  tx: Tx,
  personId: string,
  purpose: Purpose,
  channelAccountId: string | undefined,
  now: Date,
  toolId?: string,
): Promise<string | null> {
  const contactPointId = await bestEmail(tx, personId);
  if (!contactPointId) return 'no_email';
  const gate = await evaluateGate(tx, 'enroll', {
    personId,
    contactPointId,
    channel: 'email',
    purpose,
    ...(channelAccountId ? { channelAccountId } : {}),
    ...(isSendingTool(toolId) ? { sendingTool: toolId } : {}),
    at: now,
  });
  const codes = gate.reasons.map((r) => r.code as string).filter((c) => !DEFERRABLE.has(c));
  return codes.length > 0 ? [...new Set(codes)].join(',') : null;
}

type RecipientRow = { personId: string; state: 'included' | 'excluded'; excludedReason: string | null };

/**
 * An open launch of this campaign version that is the one being made: the same senders, limits and people, each with
 * the same state and reason. The rows are compared, not only the ids: a new launch is the only way to look at people
 * again after their data was fixed. One difference is none: only the review sees that a text went to somebody already.
 * People an open launch may have handed over itself are not left out for that: `rowsFor` gives the rows without them.
 */
async function sameOpenLaunch(
  tx: Tx,
  campaignId: string,
  version: number,
  senders: Sender[],
  limits: LaunchLimits,
  rows: readonly RecipientRow[],
  rowsFor: (launchId: string) => Promise<readonly RecipientRow[]>,
): Promise<Launch | null> {
  const l = schema.campaignLaunch;
  const open = await tx
    .select()
    .from(l)
    .where(and(eq(l.campaignId, campaignId), eq(l.campaignVersion, version), inArray(l.status, ['draft', 'in_review'])))
    .orderBy(desc(l.createdAt), desc(l.id));
  const r = schema.campaignLaunchRecipient;
  for (const o of open) {
    if (canonicalJson(sendersOf(o)) !== canonicalJson(senders)) continue;
    if (o.maxPerDay !== (limits.maxPerDay ?? null) || o.maxTotal !== (limits.maxTotal ?? null) || o.maxCostMicros !== (limits.maxCostMicros ?? null)) continue;
    const want = new Map(((await launchMarks(tx, o.id)).size > 0 ? await rowsFor(o.id) : rows).map((x) => [x.personId, x]));
    const have = await tx.select({ personId: r.personId, state: r.state, excludedReason: r.excludedReason }).from(r).where(eq(r.launchId, o.id));
    const same = (h: (typeof have)[number]): boolean => {
      const w = want.get(h.personId);
      if (!w || h.state === 'removed') return false;
      return (h.state === w.state && h.excludedReason === w.excludedReason) || (h.excludedReason === 'already_written' && w.state === 'included');
    };
    if (have.length === want.size && have.every(same)) return o;
  }
  return null;
}

/**
 * Creates a `draft` launch: validates the senders, resolves the target (a list is snapshotted and
 * its version stored), and stores one recipient row per person: `included`, or `excluded` with the
 * reason (no email, suppressed, no permission when the campaign has an email step;
 * already written to by this campaign, `alreadyReached`; more messages than the sending tool may send them,
 * `message_limit`). Made twice, it answers with the open launch of the first time (`sameOpenLaunch`).
 */
export async function createLaunch(
  tx: Tx,
  input: LaunchCreateInput,
  principal: Principal,
  opts: { now?: Date; pager?: PeoplePager } = {},
): Promise<{ launchId: string; status: 'draft' | 'in_review'; included: number; excluded: number }> {
  const now = opts.now ?? new Date();
  // Two calls at once: the second one waits, and finds the launch of the first.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`campaign-launch:${input.campaignId.toLowerCase()}`}, 0))`);
  const c = await loadCampaign(tx, input.campaignId);
  if (c.status === 'archived') throw new ZtrError('conflict', 'campaign is archived');
  if (c.version === 0) throw new ZtrError('conflict', 'this campaign has no live version yet; activate it before launching');
  const senders = input.senders.length > 0 ? input.senders : await defaultSenders(tx, c.delivery);
  await validateSenders(tx, senders);

  const steps = await tx
    .select({ kind: schema.campaignStep.kind })
    .from(schema.campaignStep)
    .where(and(eq(schema.campaignStep.campaignId, c.id), eq(schema.campaignStep.campaignVersion, c.version)));
  const hasEmail = steps.some((s) => s.kind === 'email');
  const email = senders.find((s) => s.channel === 'email');
  if (hasEmail && !email) throw invalid('this campaign has an email step: name an email sender', { fields: ['senders'] });

  const { personIds, listId, listSnapshotVersion } = await resolveTarget(tx, input.target, opts.pager);
  if (personIds.length > LAUNCH_MAX_RECIPIENTS) throw invalid(`a launch holds at most ${LAUNCH_MAX_RECIPIENTS} people; narrow the target`, { fields: ['target'] });
  // An assistant's launch is refused up front when its target passes the workspace's launch
  // recipient limit, before every person is screened one by one. A person in the web app may still
  // build a larger launch (up to LAUNCH_MAX_RECIPIENTS) and approve it.
  if (!isWebSession(principal)) {
    const { maxRecipients } = await loadLimits(tx);
    if (personIds.length > maxRecipients) {
      throw new ZtrError('invalid_input', `this target has ${personIds.length} people; a launch from an assistant holds at most ${maxRecipients} (the launch recipient limit)`, {
        fields: ['target'],
        reason: 'over_max_recipients',
        maxRecipients,
        hint: 'narrow the target or split it into several launches; a person can build a larger launch in the web app or raise the limit',
      });
    }
  }

  const purpose = (c.purpose as Purpose | null) ?? 'marketing';
  const mailbox = email?.via === 'mailbox' ? email.accountIds[0] : undefined;
  const toolId = email?.via === 'tool' ? email.toolId : undefined;
  const barred = new Map<string, string | null>();
  if (hasEmail) for (const personId of personIds) barred.set(personId, await exclusionReason(tx, personId, purpose, mailbox, now, toolId));
  const load = await toolLoad(tx, { senders, campaignId: c.id, campaignVersion: c.version });
  const full = await overLimit(tx, load, personIds.filter((id) => !barred.get(id)), now);
  const rowsFor = async (launchId: string | null): Promise<RecipientRow[]> => {
    const reached = await alreadyReached(tx, c, personIds, undefined, launchId);
    return personIds.map((personId) => {
      const reason = barred.get(personId) ?? reached.get(personId) ?? (full.has(personId) ? MESSAGE_LIMIT : null);
      return { personId, state: reason ? 'excluded' : 'included', excludedReason: reason };
    });
  };
  const rows = await rowsFor(null);
  const count = (l: readonly { state: string }[], state: string) => l.filter((x) => x.state === state).length;
  const open = await sameOpenLaunch(tx, c.id, c.version, senders, input.limits, rows, rowsFor);
  if (open) {
    const { recipients } = await launchView(tx, open);
    return { launchId: open.id, status: open.status as 'draft' | 'in_review', included: recipients.included, excluded: recipients.excluded };
  }

  const [row] = await tx
    .insert(schema.campaignLaunch)
    .values({
      workspaceId: principal.workspaceId,
      campaignId: c.id,
      campaignVersion: c.version,
      listId,
      listSnapshotVersion,
      status: 'draft',
      senders,
      maxPerDay: input.limits.maxPerDay ?? null,
      maxTotal: input.limits.maxTotal ?? null,
      maxCostMicros: input.limits.maxCostMicros ?? null,
      createdBy: principal.id,
    })
    .returning({ id: schema.campaignLaunch.id });
  const launchId = row!.id;

  for (let i = 0; i < rows.length; i += 1000) {
    await tx.insert(schema.campaignLaunchRecipient).values(rows.slice(i, i + 1000).map((r) => ({ workspaceId: principal.workspaceId, launchId, ...r })));
  }
  const [included, excluded] = [count(rows, 'included'), count(rows, 'excluded')];
  await emitEvent(tx, principal.workspaceId, {
    type: 'campaign_launch.created',
    actor: principal.id,
    entityType: 'campaign_launch',
    entityId: launchId,
    payload: { launchId, campaignId: c.id, campaignVersion: c.version, recipients: included, excluded },
  });
  return { launchId, status: 'draft', included, excluded };
}

export const LaunchView = z.object({
  id: z.string(),
  campaignId: z.string(),
  campaignVersion: z.number(),
  listId: z.string().nullable(),
  listSnapshotVersion: z.number().nullable(),
  status: z.enum(schema.LAUNCH_STATUSES),
  senders: z.array(Sender),
  limits: z.object({ maxPerDay: z.number().nullable(), maxTotal: z.number().nullable(), maxCostMicros: z.number().nullable() }),
  contentHash: z.string().nullable(),
  approvalId: z.string().nullable(),
  /** Who authorised the launch to send, or null before approval. */
  authorization: z
    .object({ by: z.enum(['person', 'chat', 'limits']), principalId: z.string(), at: z.string(), recipients: z.number(), contentHash: z.string() })
    .nullable(),
  createdBy: z.string(),
  /** True when a tool (not core's mailbox sender) sends one of the launch's channels. */
  delegated: z.boolean(),
  recipients: z.object({ included: z.number(), excluded: z.number(), removed: z.number() }),
  excludedReasons: z.array(z.object({ reason: z.string(), count: z.number() })),
  startedAt: z.date().nullable(),
  finishedAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type LaunchView = z.infer<typeof LaunchView>;

export const sendersOf = (l: Pick<Launch, 'senders'>): Sender[] => {
  const parsed = z.array(Sender).safeParse(l.senders);
  return parsed.success ? parsed.data : [];
};
export const isDelegated = (l: Launch): boolean => sendersOf(l).some((s) => s.via === 'tool');

export async function loadLaunch(tx: Tx, launchId: string, lock = false): Promise<Launch> {
  const q = (t: Tx) => t.select().from(schema.campaignLaunch).where(eq(schema.campaignLaunch.id, launchId)).limit(1);
  const [l] = lock ? await waitForLock(tx, (sp) => q(sp).for('update')) : await q(tx);
  if (!l) throw new ZtrError('not_found', `launch "${launchId}" not found`);
  return l;
}

export async function launchView(tx: Tx, l: Launch): Promise<LaunchView> {
  const counts = await tx.execute<{ state: 'included' | 'excluded' | 'removed'; reason: string | null; n: number }>(sql`
    select state, excluded_reason as reason, count(*)::int as n from campaign_launch_recipient
     where launch_id = ${l.id}::uuid group by state, excluded_reason`);
  const recipients = { included: 0, excluded: 0, removed: 0 };
  const reasons = new Map<string, number>();
  for (const r of counts.rows) {
    recipients[r.state] += Number(r.n);
    if (r.state === 'excluded') for (const code of (r.reason ?? 'excluded').split(',')) reasons.set(code, (reasons.get(code) ?? 0) + Number(r.n));
  }
  return {
    id: l.id,
    campaignId: l.campaignId,
    campaignVersion: l.campaignVersion,
    listId: l.listId,
    listSnapshotVersion: l.listSnapshotVersion,
    status: l.status,
    senders: sendersOf(l),
    limits: { maxPerDay: l.maxPerDay, maxTotal: l.maxTotal, maxCostMicros: l.maxCostMicros },
    contentHash: l.contentHash,
    approvalId: l.approvalId,
    authorization: l.authorization ?? null,
    createdBy: l.createdBy,
    delegated: isDelegated(l),
    recipients,
    excludedReasons: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    startedAt: l.startedAt,
    finishedAt: l.finishedAt,
    createdAt: l.createdAt,
    updatedAt: l.updatedAt,
  };
}

export async function listLaunches(tx: Tx, campaignId?: string): Promise<LaunchView[]> {
  const rows = await tx
    .select()
    .from(schema.campaignLaunch)
    .where(campaignId ? eq(schema.campaignLaunch.campaignId, campaignId) : undefined)
    .orderBy(desc(schema.campaignLaunch.createdAt), desc(schema.campaignLaunch.id))
    .limit(200);
  const out: LaunchView[] = [];
  for (const l of rows) out.push(await launchView(tx, l));
  return out;
}

/** The ids of the limits opened for this launch (a delegated tool's campaign runs under one). */
async function launchLimitIds(tx: Tx, launchId: string): Promise<string[]> {
  const rows = await tx.select({ id: schema.autoSendLimit.id }).from(schema.autoSendLimit).where(eq(schema.autoSendLimit.launchId, launchId));
  return rows.map((r) => r.id);
}

async function emitLaunch(tx: Tx, l: Launch, type: string, actor: string, extra: Record<string, unknown> = {}): Promise<void> {
  const senders = sendersOf(l);
  await emitEvent(tx, l.workspaceId, {
    type,
    actor,
    entityType: 'campaign_launch',
    entityId: l.id,
    payload: {
      launchId: l.id,
      campaignId: l.campaignId,
      delegated: senders.some((s) => s.via === 'tool'),
      toolIds: [...new Set(senders.flatMap((s) => (s.via === 'tool' ? [s.toolId] : [])))],
      autoSendLimitIds: await launchLimitIds(tx, l.id),
      ...extra,
    },
  });
}

async function setStatus(tx: Tx, l: Launch, status: LaunchStatus, extra: Partial<Launch> = {}): Promise<Launch> {
  const [row] = await tx
    .update(schema.campaignLaunch)
    .set({ status, updatedAt: new Date(), ...extra })
    .where(eq(schema.campaignLaunch.id, l.id))
    .returning();
  return row!;
}

/**
 * Pauses a running (or approved) launch. Native: the dispatcher stops claiming every enrollment of
 * the launch, those already enrolled included. Delegated: `campaign_launch.paused` makes the
 * sequencing tool pause its campaign upstream. Idempotent on a paused launch.
 */
export async function pauseLaunch(tx: Tx, launchId: string, actor: string, reason?: 'budget'): Promise<Launch> {
  const l = await loadLaunch(tx, launchId, true);
  if (l.status === 'paused') return l;
  if (l.status !== 'running' && l.status !== 'approved') throw new ZtrError('conflict', `the launch is ${l.status}; only a running launch can be paused`, { status: l.status });
  const next = await setStatus(tx, l, 'paused');
  // `reason: 'budget'`: a paid message's reservation was refused at send time.
  await emitLaunch(tx, next, 'campaign_launch.paused', actor, { previous: l.status, ...(reason ? { reason } : {}) });
  return next;
}

/**
 * Resumes a paused launch under the approval it already has (nothing it sends changes). Native
 * enrollments are claimed again; a delegated launch's tool resumes its campaign upstream.
 */
export async function resumeLaunch(tx: Tx, launchId: string, actor: string): Promise<Launch> {
  const l = await loadLaunch(tx, launchId, true);
  if (l.status === 'running') return l;
  if (l.status !== 'paused') throw new ZtrError('conflict', `the launch is ${l.status}; only a paused launch can be resumed`, { status: l.status });
  const next = await setStatus(tx, l, 'running', l.startedAt ? {} : { startedAt: new Date() });
  await emitLaunch(tx, next, 'campaign_launch.resumed', actor);
  return next;
}

/** Ends one live enrollment (state `failed`, reason given); `enrollment.exited` lets a sequencing tool stop it upstream. */
async function endEnrollment(tx: Tx, e: typeof schema.enrollment.$inferSelect, reason: string, actor: string): Promise<boolean> {
  const ok = await transition(tx, e.id, { state: e.state, version: e.version }, { state: 'failed', nextRunAt: null, expectedTransition: null, pausedReason: reason });
  if (!ok) return false;
  // Dispatches not yet sent for this enrollment are withdrawn (sent ones stay as they are).
  const open = await tx
    .select({ id: schema.dispatch.id })
    .from(schema.dispatch)
    .where(and(eq(schema.dispatch.enrollmentId, e.id), inArray(schema.dispatch.state, ['pending_approval', 'approved', 'held_review'])));
  for (const d of open) await cancelDispatch(tx, d.id, reason, actor);
  await emitEvent(tx, e.workspaceId, {
    type: 'enrollment.exited',
    actor,
    entityType: 'enrollment',
    entityId: e.id,
    payload: { enrollmentId: e.id, personId: e.personId, campaignId: e.campaignId, launchId: e.launchId, state: 'failed', reason },
  });
  return true;
}

/**
 * Cancels a launch that has not finished: its live enrollments end (`failed`, `launch_cancelled`)
 * and their unsent dispatches are withdrawn; a delegated launch's tool stops its campaign.
 */
export async function cancelLaunch(tx: Tx, launchId: string, actor: string): Promise<Launch> {
  const l = await loadLaunch(tx, launchId, true);
  if (l.status === 'cancelled') return l;
  if (l.status === 'finished') throw new ZtrError('conflict', 'the launch has finished; there is nothing to cancel', { status: l.status });
  const next = await setStatus(tx, l, 'cancelled', { finishedAt: new Date() });
  const live = await tx
    .select()
    .from(schema.enrollment)
    .where(and(eq(schema.enrollment.launchId, l.id), inArray(schema.enrollment.state, [...LIVE_STATES])));
  let ended = 0;
  for (const e of live) if (await endEnrollment(tx, e, 'launch_cancelled', actor)) ended++;
  await emitLaunch(tx, next, 'campaign_launch.cancelled', actor, { previous: l.status, endedEnrollments: ended });
  return next;
}

/**
 * Takes one person out of a launch: their recipient row becomes `removed` and their live
 * enrollment of the launch ends. Allowed at any time; it never needs a new approval.
 */
export async function removeRecipient(tx: Tx, launchId: string, personId: string, actor: string): Promise<{ state: 'removed'; endedEnrollments: number }> {
  const l = await loadLaunch(tx, launchId, true);
  const updated = await tx
    .update(schema.campaignLaunchRecipient)
    .set({ state: 'removed', updatedAt: new Date() })
    .where(and(eq(schema.campaignLaunchRecipient.launchId, l.id), eq(schema.campaignLaunchRecipient.personId, personId)))
    .returning({ id: schema.campaignLaunchRecipient.id });
  if (updated.length === 0) throw new ZtrError('not_found', `person "${personId}" is not a recipient of this launch`);
  const live = await tx
    .select()
    .from(schema.enrollment)
    .where(and(eq(schema.enrollment.launchId, l.id), eq(schema.enrollment.personId, personId), inArray(schema.enrollment.state, [...LIVE_STATES])));
  let ended = 0;
  for (const e of live) if (await endEnrollment(tx, e, 'removed_from_launch', actor)) ended++;
  await emitEvent(tx, l.workspaceId, {
    type: 'campaign_launch.recipient_removed',
    actor,
    entityType: 'campaign_launch',
    entityId: l.id,
    payload: { launchId: l.id, campaignId: l.campaignId, personId, endedEnrollments: ended },
  });
  return { state: 'removed', endedEnrollments: ended };
}
