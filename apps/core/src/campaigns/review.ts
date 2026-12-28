// Launch review and freeze.
//
// `review` renders every message of a launch once: one `campaign_launch_message` per included
// recipient per message step, with the subject and body as they will be sent, or a flag that
// blocks the launch until it is fixed. The launch's `content_hash` binds the campaign version,
// the senders, the limits and every message's own hash. `submit` asks a person to approve exactly
// that hash; approving it enrols the recipients under one auto-send limit tied to the launch.
//
// From then on nothing is rendered again: the dispatcher sends the stored rows
// (`loadFrozenStep`), and a dispatch claims the launch's limit only when a `ready` row for that
// person and step carries the same content hash (`dispatch/create.ts`). The gate still runs for
// every message at send time; a recipient who became ineligible is skipped and reported.
//
// Tool steps: review asks the step's tool who can take it (`eligibility`), stores a
// `skipped` row with the tool's reason for everyone else (they go on to the next step), and asks the
// tool to `prepare` each eligible person's message; a tool flag blocks the launch like any other.
import { createHash } from 'node:crypto';
import { and, asc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { STEP_ELIGIBILITY_MAX, StepEligibilityOutput, StepPrepareOutput, ZtrError, type Principal } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { assertOutboundAuthority, bindingHash, isHumanSession } from '../registry/approval.js';
import { emitEvent } from '../registry/events.js';
import { waitForLock } from '../registry/lock-wait.js';
import { launchEnrolmentIdFor } from '../sequence/delegate.js';
import { anyOpen, launchMarks } from '../sequence/handover.js';
import { MESSAGE_LIMIT, overLimit } from '../sequence/message-limit.js';
import { channelMessageEstimate, contentHash } from '../dispatch/create.js';
import { loadCampaign } from './campaigns.js';
import { finishLaunchIfDone, loadStepVars } from './enrollment.js';
import { REACHED_REASONS, alreadyReached } from './reached.js';
import { fillTemplates } from './render.js';
import { isDelegated, loadLaunch, sendersOf, toolLoad, type Launch, type Sender } from './launch.js';
import { REFUSALS, launchRefusals, plainFor, throwRefusal } from './safety.js';
import type { DeclaredStep } from './step-types.js';

type Step = typeof schema.campaignStep.$inferSelect;
export type LaunchMessage = typeof schema.campaignLaunchMessage.$inferSelect;

/** Longest subject and body a reviewed message may have. */
export const SUBJECT_MAX = 255;
export const BODY_MAX = 20_000;
/** Flagged recipients `review` lists (the counts per step cover everyone). */
export const FLAGGED_LIST_MAX = 100;
/** Messages per `campaigns.launches.messages` page. */
export const MESSAGES_PAGE = 100;

const STEP_CHANNEL: Readonly<Record<Step['kind'], 'email' | 'whatsapp' | 'telegram' | 'voice' | 'task' | null>> = {
  email: 'email',
  wait: null,
  whatsapp_template: 'whatsapp',
  telegram_message: 'telegram',
  call: 'voice',
  linkedin_task: 'task',
};

/** The channel a step sends on (`task` for a LinkedIn task), or null for a step that sends nothing (`wait`). */
export function stepChannel(kind: Step['kind']): 'email' | 'whatsapp' | 'telegram' | 'voice' | 'task' | null {
  return STEP_CHANNEL[kind] ?? null;
}

/**
 * The server's price of one message on a non-email channel (the channel tool's
 * manifest, `channelPriceMicros`), or null when there is none (no active tool): then core's
 * per-message estimate is used.
 */
export type ChannelPrices = (channel: string) => Promise<number | null>;

/** The cost of one reviewed message: email and tasks cost nothing; a paid channel its server price, else core's estimate. */
async function messageCost(channel: string, senderRef: string | null, prices?: ChannelPrices): Promise<number> {
  if (channel === 'email' || channel === 'task') return 0;
  const price = prices ? await prices(channel) : null;
  return price ?? channelMessageEstimate(`${channel}:${senderRef ?? ''}`);
}

/** Caches one price per channel for the length of a review. */
function cachedPrices(prices: ChannelPrices | undefined): ChannelPrices | undefined {
  if (!prices) return undefined;
  const seen = new Map<string, Promise<number | null>>();
  return (channel) => {
    let p = seen.get(channel);
    if (!p) seen.set(channel, (p = prices(channel)));
    return p;
  };
}

/**
 * How review reaches the tools that run a campaign's tool steps. Core never imports a
 * tool: `step` reads the installed manifests, `run` runs one of the tool's read actions by id through
 * the executor (its permission and tool-state checks apply) in its own savepoint.
 */
export interface StepToolRunner {
  step(kind: string): Promise<DeclaredStep | null>;
  run(id: string, input: unknown): Promise<unknown>;
  /** The per-recipient copy limits of a sequencing tool sender, when it has any. */
  sequencerLimits?(toolId: string): Promise<{ subjectMax: number; bodyMax: number } | null>;
  /** The server's price of one message on a paid channel, when it has one. */
  channelPrice?: ChannelPrices;
}

/** A flag for a failed tool call: `<prefix>:<error code>`. */
function failureFlag(prefix: string, err: unknown): string {
  return `${prefix}:${err instanceof ZtrError ? err.code : 'error'}`;
}

/**
 * Who can take a tool step: the step's `eligibility` action over every included person, in batches.
 * Returns personId → the reason they are not eligible (absent when eligible), or one flag for every
 * person when the step cannot be checked at all (no tool, tool not active, the call failed).
 */
async function toolEligibility(
  runner: StepToolRunner | undefined,
  step: Step,
  personIds: string[],
): Promise<{ decl: DeclaredStep; ineligible: Map<string, string> } | { flag: string }> {
  const decl = runner ? await runner.step(step.kind) : null;
  if (!runner || !decl) return { flag: `tool_not_installed:${step.kind}` };
  if (decl.state !== 'active') return { flag: `tool_not_active:${decl.toolId}` };
  const ineligible = new Map<string, string>();
  for (let i = 0; i < personIds.length; i += STEP_ELIGIBILITY_MAX) {
    const batch = personIds.slice(i, i + STEP_ELIGIBILITY_MAX);
    let out: StepEligibilityOutput;
    try {
      const parsed = StepEligibilityOutput.safeParse(await runner.run(decl.eligibility, { personIds: batch }));
      if (!parsed.success) return { flag: 'eligibility_invalid_output' };
      out = parsed.data;
    } catch (err) {
      return { flag: failureFlag('eligibility_failed', err) };
    }
    const eligible = new Set(out.eligible);
    const reasons = new Map(out.ineligible.map((x) => [x.personId, x.reason] as const));
    // Nobody is silently dropped: someone the tool did not answer for is ineligible with a reason.
    for (const p of batch) if (!eligible.has(p)) ineligible.set(p, reasons.get(p) ?? 'not_checked');
  }
  return { decl, ineligible };
}

/**
 * Who sends `channel` to `personId` in this launch: the launch's sender for that channel, and for
 * a mailbox sender with several mailboxes one of them picked from the person id (stable across
 * re-reviews). `ref` is the mailbox id, or the tool id for a tool sender.
 */
export function senderFor(l: Launch, channel: string, personId: string): { sender: Sender; ref: string } | null {
  const sender = sendersOf(l).find((s) => s.channel === channel);
  if (!sender) return null;
  if (sender.via === 'tool') return { sender, ref: sender.toolId };
  const n = sender.accountIds.length;
  const pick = n === 1 ? 0 : parseInt(createHash('sha256').update(personId).digest('hex').slice(0, 8), 16) % n;
  return { sender, ref: sender.accountIds[pick]! };
}

/** A stored message's content hash; for email the same hash its dispatch carries (`contentHash`). */
export function messageContentHash(channel: string, subject: string | null, body: string, payload: unknown): string {
  if (channel === 'email') return contentHash({ subject: subject ?? '', text: body });
  return bindingHash({ channel, subject, body, payload: payload ?? null });
}

export interface RenderedLaunchMessage {
  subject: string | null;
  body: string;
  payload: unknown;
  /** Why this message cannot go out as it is, or null when it is ready. */
  flag: string | null;
  /** The mailbox id (or tool id) that sends it; null without a sender. */
  senderRef: string | null;
}

/**
 * The only function that turns a launch email step into content (tool steps: `prepareToolMessage`). It runs at review, never at send.
 * A variable with no value leaves its `{{token}}` in place and flags `missing_variable:<name>`;
 * no sender for the step's channel flags `no_sender`; copy over the limits flags `too_long`.
 */
export async function renderLaunchMessage(
  tx: Tx,
  launch: Launch,
  personId: string,
  step: Step,
  /** A sequencing tool sender's field limits (e.g. VoyCiv's 2,000-character prospect fields): longer copy is flagged, never cut. */
  senderLimits?: { subjectMax: number; bodyMax: number } | null,
): Promise<RenderedLaunchMessage> {
  const channel = stepChannel(step.kind);
  if (channel !== 'email') throw new ZtrError('invalid_input', `step ${step.position} (${step.kind}) is not an email step; tool steps are prepared by their tool`);
  const who = senderFor(launch, channel, personId);
  const mailbox = who?.sender.via === 'mailbox' ? who.ref : null;
  const vars = await loadStepVars(tx, personId, mailbox);
  const out = fillTemplates({ subjectTemplate: step.subjectTemplate, bodyTemplate: step.bodyTemplate }, vars);
  const subject = channel === 'email' ? out.subject : null;
  let flag: string | null = null;
  if (!who) flag = 'no_sender';
  else if (out.missing.length > 0) flag = `missing_variable:${out.missing[0]}`;
  else if ((subject ?? '').length > SUBJECT_MAX || out.text.length > BODY_MAX) flag = 'too_long';
  else if (senderLimits && ((subject ?? '').length > senderLimits.subjectMax || out.text.length > senderLimits.bodyMax)) flag = 'too_long';
  return { subject, body: out.text, payload: null, flag, senderRef: who?.ref ?? null };
}

/**
 * A tool step's message for one eligible person: the step's `prepare` action with the step config
 * and the person's variables (the email sender's name when the launch has one). A flag from the tool
 * (`template_not_approved`, `missing_variable:<name>`), a failed call or an over-long body flags the
 * message; it never throws. The sender is the launch's sender for that channel, else the step's tool.
 */
export async function prepareToolMessage(
  tx: Tx,
  launch: Launch,
  personId: string,
  step: Step,
  decl: DeclaredStep,
  runner: StepToolRunner,
): Promise<RenderedLaunchMessage> {
  const channel = stepChannel(step.kind)!;
  const who = channel === 'task' ? null : senderFor(launch, channel, personId);
  const senderRef = who?.ref ?? decl.toolId;
  const email = senderFor(launch, 'email', personId);
  const vars = await loadStepVars(tx, personId, email?.sender.via === 'mailbox' ? email.ref : null);
  const config = step.config !== null && typeof step.config === 'object' && !Array.isArray(step.config) ? step.config : {};
  let out: StepPrepareOutput;
  try {
    const parsed = StepPrepareOutput.safeParse(await runner.run(decl.prepare, { personId, config, variables: vars }));
    if (!parsed.success) return { subject: null, body: '', payload: null, flag: 'prepare_invalid_output', senderRef };
    out = parsed.data;
  } catch (err) {
    return { subject: null, body: '', payload: null, flag: failureFlag('prepare_failed', err), senderRef };
  }
  const flag = out.flag ?? (out.body.length > BODY_MAX ? 'too_long' : null);
  return { subject: null, body: out.body, payload: out.payload ?? null, flag, senderRef };
}

/**
 * The launch's content hash as its rows stand now: campaign and version, senders, limits,
 * `[personId, stepPosition, contentHash]` of every included recipient's stored message, sorted, and
 * the sorted ids of the included recipients, so a person removed or added after
 * review changes it.
 */
export async function computeLaunchHash(tx: Tx, l: Launch): Promise<string> {
  const m = schema.campaignLaunchMessage;
  const rows = await tx
    .select({ personId: m.personId, position: m.stepPosition, hash: m.contentHash })
    .from(m)
    .where(eq(m.launchId, l.id));
  const recipients = await includedRecipientIds(tx, l.id);
  const included = new Set(recipients);
  const messages = rows
    .filter((r) => included.has(r.personId))
    .map((r) => [r.personId, r.position, r.hash] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
  return bindingHash({
    campaignId: l.campaignId,
    campaignVersion: l.campaignVersion,
    senders: l.senders,
    limits: { maxPerDay: l.maxPerDay, maxTotal: l.maxTotal, maxCostMicros: l.maxCostMicros },
    messages,
    recipients,
  });
}

/** The ids of a launch's included recipients, sorted. */
async function includedRecipientIds(tx: Tx, launchId: string): Promise<string[]> {
  const r = schema.campaignLaunchRecipient;
  const rows = await tx
    .select({ personId: r.personId })
    .from(r)
    .where(and(eq(r.launchId, launchId), eq(r.state, 'included')));
  return [...new Set(rows.map((x) => x.personId))].sort();
}

/**
 * The number of distinct people a launch includes (a 3-step campaign to 100 people
 * counts 100), compared with the workspace's `launchLimits.maxRecipients`.
 */
export async function launchRecipientCount(tx: Tx, launchId: string): Promise<number> {
  return (await includedRecipientIds(tx, launchId)).length;
}

async function messageSteps(tx: Tx, l: Launch): Promise<Step[]> {
  const steps = await tx
    .select()
    .from(schema.campaignStep)
    .where(and(eq(schema.campaignStep.campaignId, l.campaignId), eq(schema.campaignStep.campaignVersion, l.campaignVersion)))
    .orderBy(asc(schema.campaignStep.position));
  return steps.filter((s) => stepChannel(s.kind) !== null);
}

export const ReviewOutput = z.object({
  launchId: z.string(),
  status: z.literal('in_review'),
  recipients: z.number(),
  excluded: z.array(z.object({ reason: z.string(), count: z.number(), plain: z.string().optional() })),
  perStep: z.array(z.object({ position: z.number(), kind: z.string(), ready: z.number(), skipped: z.number(), flagged: z.number() })),
  flagged: z.array(z.object({ personId: z.string(), position: z.number(), flag: z.string(), plain: z.string().optional() })),
  /** Why submit would refuse the launch as a whole (`launchRefusals`, `overLimits`), each a stable code and a sentence for a beginner. */
  refusals: z.array(z.object({ reason: z.string(), plain: z.string() })).optional(),
  maxCostMicros: z.number(),
  contentHash: z.string(),
  /** Launch limits the reviewed messages exceed; submit is refused while any is listed. */
  overLimits: z.array(z.object({ reason: z.enum(['over_max_total', 'over_max_cost']), actual: z.number(), limit: z.number() })),
});
export type ReviewOutput = z.infer<typeof ReviewOutput>;

export type OverLimit = ReviewOutput['overLimits'][number];

/**
 * The launch's own limits against its reviewed messages: the `ready` messages of included
 * recipients over `limits.maxTotal` → `over_max_total`; their maximum cost (`launchMaxCost`) over
 * `limits.maxCostMicros` → `over_max_cost`. Either one blocks submit.
 */
export async function launchOverLimits(tx: Tx, l: Launch, prices?: ChannelPrices): Promise<OverLimit[]> {
  const out: OverLimit[] = [];
  if (l.maxTotal !== null) {
    const m = schema.campaignLaunchMessage;
    const r = schema.campaignLaunchRecipient;
    const [row] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(m)
      .innerJoin(r, and(eq(r.launchId, m.launchId), eq(r.personId, m.personId)))
      .where(and(eq(m.launchId, l.id), eq(m.state, 'ready'), eq(r.state, 'included')));
    const ready = Number(row?.n ?? 0);
    if (ready > l.maxTotal) out.push({ reason: 'over_max_total', actual: ready, limit: l.maxTotal });
  }
  if (l.maxCostMicros !== null) {
    const cost = await launchMaxCost(tx, l.id, prices);
    if (cost > l.maxCostMicros) out.push({ reason: 'over_max_cost', actual: cost, limit: l.maxCostMicros });
  }
  return out;
}

/** The hash of every ready message per person, for `alreadyReached`. */
function hashesOf(rows: readonly { personId: string; contentHash?: string | null }[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of rows) if (r.contentHash) out.set(r.personId, [...(out.get(r.personId) ?? []), r.contentHash]);
  return out;
}

/** Leaves people out of a launch, or takes them in again (reason null). */
async function setRecipients(tx: Tx, launchId: string, reasons: ReadonlyMap<string, string | null>): Promise<void> {
  const r = schema.campaignLaunchRecipient;
  for (const reason of new Set(reasons.values())) {
    const ids = [...reasons].filter(([, x]) => x === reason).map(([id]) => id);
    for (let i = 0; i < ids.length; i += 1000) {
      await tx
        .update(r)
        .set({ state: reason ? 'excluded' : 'included', excludedReason: reason, updatedAt: new Date() })
        .where(and(eq(r.launchId, launchId), inArray(r.personId, ids.slice(i, i + 1000))));
    }
  }
}

/** Reasons to leave somebody out that every review asks anew: they come back once it is no longer so. */
const askedAnew = (reason: string | null): boolean => reason === MESSAGE_LIMIT || (REACHED_REASONS as readonly string[]).includes(reason ?? '');
/** People whose messages are written and compared together. */
const REVIEW_CHUNK = 200;

/** `{ plain }` for a reason or flag that has a beginner's sentence, else nothing. */
function withPlain(code: string): { plain?: string } {
  const plain = plainFor(code);
  return plain === undefined ? {} : { plain };
}

/**
 * Renders and stores every message of a `draft` or `in_review` launch (replacing earlier rows),
 * sets `in_review` and the content hash. People are the launch's included recipients as stored at
 * create: someone who joined the list since is not one. Whoever this campaign, or this text, has already
 * reached is left out with the reason (`alreadyReached`), and so is whoever would get more messages from the sending
 * tool than its rule allows (`message_limit`); that is asked anew at every review, so they come back
 * once it is no longer so. A pending ticket for older content is voided.
 *
 * While a sequencing tool may have people of this launch already (`sequence/handover.ts`), nothing is rendered again:
 * the stored text is the one the tool got. The messages of whoever is taken out or left out stay stored too, because
 * they say what that person may have got; they count for nothing here.
 */
export async function reviewLaunch(tx: Tx, launchId: string, actor: string, tools?: StepToolRunner, asOf: Date = new Date()): Promise<ReviewOutput> {
  const l = await loadLaunch(tx, launchId, true);
  if (l.status !== 'draft' && l.status !== 'in_review') {
    throw new ZtrError('conflict', `the launch is ${l.status}; only a draft launch can be reviewed (create a new launch to change it)`, { status: l.status });
  }
  const steps = await messageSteps(tx, l);
  const r = schema.campaignLaunchRecipient;
  const people = await tx
    .select({ personId: r.personId, state: r.state, reason: r.excludedReason })
    .from(r)
    .where(eq(r.launchId, l.id))
    .orderBy(asc(r.personId));
  const campaign = await loadCampaign(tx, l.campaignId);
  const m = schema.campaignLaunchMessage;
  const marks = await launchMarks(tx, l.id);
  const frozen = marks.size > 0 ? new Map<string, LaunchMessage[]>() : null;
  if (frozen) {
    for (const row of await tx.select().from(m).where(eq(m.launchId, l.id)).orderBy(asc(m.personId), asc(m.stepPosition))) {
      frozen.set(row.personId, [...(frozen.get(row.personId) ?? []), row]);
    }
  }
  // Somebody left out before the text was frozen has no message, so they cannot come back.
  const asked = people
    .filter((p) => p.state === 'included' || (p.state === 'excluded' && askedAnew(p.reason) && (!frozen || frozen.has(p.personId))))
    .map((p) => p.personId);
  const reached = new Map<string, string>(await alreadyReached(tx, campaign, asked, undefined, l.id));
  const load = await toolLoad(tx, { ...l, senders: sendersOf(l) });
  for (const id of await overLimit(tx, load, asked.filter((x) => !reached.has(x)), asOf)) reached.set(id, MESSAGE_LIMIT);
  let included = asked.filter((id) => !reached.has(id));

  if (!frozen) await tx.delete(m).where(eq(m.launchId, l.id));
  const perStep = steps.map((s) => ({ position: s.position, kind: s.kind as string, ready: 0, skipped: 0, flagged: 0 }));
  const flagged: ReviewOutput['flagged'] = [];
  let maxCostMicros = 0;
  const prices = cachedPrices(tools?.channelPrice);
  // Tool steps: who can take each one, asked once per step for everyone. Someone who
  // cannot is `skipped` with the tool's reason and goes on to the next step; a step that cannot be
  // checked at all flags everyone, which blocks the launch until it is fixed.
  const emailSender = sendersOf(l).find((x) => x.channel === 'email');
  const senderLimits = !frozen && emailSender?.via === 'tool' && tools?.sequencerLimits ? await tools.sequencerLimits(emailSender.toolId) : null;
  const eligibility = new Map<number, Awaited<ReturnType<typeof toolEligibility>>>();
  for (const step of steps) {
    if (!frozen && step.kind !== 'email' && included.length > 0) eligibility.set(step.position, await toolEligibility(tools, step, included));
  }
  for (let at = 0; at < included.length; at += REVIEW_CHUNK) {
    const chunk = included.slice(at, at + REVIEW_CHUNK);
    const batch: (typeof m.$inferInsert)[] = [];
    for (const personId of chunk) {
      if (frozen) {
        batch.push(...(frozen.get(personId) ?? []));
        continue;
      }
      for (const step of steps) {
        const channel = stepChannel(step.kind)!;
        const check = eligibility.get(step.position);
        const skipReason = check && 'decl' in check ? check.ineligible.get(personId) : undefined;
        if (skipReason !== undefined) {
          batch.push({
            workspaceId: l.workspaceId,
            launchId: l.id,
            personId,
            stepPosition: step.position,
            channel,
            senderRef: null,
            subject: null,
            body: null,
            payload: null,
            contentHash: null,
            state: 'skipped',
            flag: skipReason,
          });
          continue;
        }
        const out: RenderedLaunchMessage = !check
          ? await renderLaunchMessage(tx, l, personId, step, senderLimits)
          : 'flag' in check
            ? { subject: null, body: '', payload: null, flag: check.flag, senderRef: null }
            : await prepareToolMessage(tx, l, personId, step, check.decl, tools!);
        batch.push({
          workspaceId: l.workspaceId,
          launchId: l.id,
          personId,
          stepPosition: step.position,
          channel,
          senderRef: out.senderRef,
          subject: out.subject,
          body: out.body,
          payload: out.payload ?? null,
          contentHash: out.flag ? null : messageContentHash(channel, out.subject, out.body, out.payload),
          state: out.flag ? 'flagged' : 'ready',
          flag: out.flag,
        });
      }
    }
    // Only now is the text known: the same one may have gone to somebody from another campaign.
    for (const [id, reason] of await alreadyReached(tx, campaign, chunk, hashesOf(batch), l.id)) reached.set(id, reason);
    const rows = batch.filter((x) => !reached.has(x.personId));
    for (const x of rows) {
      const counts = perStep.find((s) => s.position === x.stepPosition)!;
      if (x.state === 'skipped') counts.skipped++;
      else if (x.state === 'flagged') {
        counts.flagged++;
        if (flagged.length < FLAGGED_LIST_MAX) flagged.push({ personId: x.personId, position: x.stepPosition, flag: x.flag!, ...withPlain(x.flag!) });
      } else {
        counts.ready++;
        maxCostMicros += await messageCost(x.channel, x.senderRef ?? null, prices);
      }
    }
    if (!frozen) for (let i = 0; i < rows.length; i += 500) await tx.insert(m).values(rows.slice(i, i + 500));
  }
  included = included.filter((id) => !reached.has(id));
  const now = new Map(asked.map((id) => [id, reached.get(id) ?? null]));
  await setRecipients(tx, l.id, new Map(people.filter((p) => now.has(p.personId) && now.get(p.personId) !== p.reason).map((p) => [p.personId, now.get(p.personId)!])));
  const excludedCounts = new Map<string, number>();
  for (const p of people) {
    const reason = p.state === 'removed' ? 'removed' : now.has(p.personId) ? now.get(p.personId)! : (p.reason ?? 'excluded');
    for (const c of reason?.split(',') ?? []) excludedCounts.set(c, (excludedCounts.get(c) ?? 0) + 1);
  }

  const hash = await computeLaunchHash(tx, l);
  // A ticket raised for content that changed can no longer be approved: void it now.
  if (l.approvalId && l.contentHash !== hash) {
    await tx
      .update(schema.approval)
      .set({ status: 'void' })
      .where(and(eq(schema.approval.id, l.approvalId), eq(schema.approval.status, 'pending')));
  }
  await tx
    .update(schema.campaignLaunch)
    .set({ status: 'in_review', contentHash: hash, ...(l.contentHash !== hash ? { approvalId: null } : {}), updatedAt: new Date() })
    .where(eq(schema.campaignLaunch.id, l.id));
  await emitEvent(tx, l.workspaceId, {
    type: 'campaign_launch.reviewed',
    actor,
    entityType: 'campaign_launch',
    entityId: l.id,
    payload: { launchId: l.id, campaignId: l.campaignId, recipients: included.length, flagged: perStep.reduce((n, s) => n + s.flagged, 0), contentHash: hash },
  });
  const overLimits = await launchOverLimits(tx, { ...l, contentHash: hash }, prices);
  const count = (key: 'ready' | 'flagged') => perStep.reduce((n, s) => n + s[key], 0);
  const refusals = [
    ...(count('ready') + count('flagged') === 0 && !anyOpen(marks) ? [{ reason: REFUSALS.nobody_to_write_to.reason, plain: REFUSALS.nobody_to_write_to.plain }] : []),
    ...(await launchRefusals(tx, l)).map(({ reason, plain }) => ({ reason, plain })),
    ...overLimits.map((o) => ({ reason: o.reason, plain: plainFor(o.reason)! })),
  ];
  return {
    launchId: l.id,
    status: 'in_review',
    recipients: included.length,
    excluded: [...excludedCounts].map(([reason, count]) => ({ reason, count, ...withPlain(reason) })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    perStep,
    flagged,
    refusals,
    maxCostMicros,
    contentHash: hash,
    overLimits,
  };
}

export const LaunchMessageView = z.object({
  personId: z.string(),
  stepPosition: z.number(),
  channel: z.string(),
  senderRef: z.string().nullable(),
  subject: z.string().nullable(),
  body: z.string().nullable(),
  payload: z.unknown(),
  contentHash: z.string().nullable(),
  state: z.enum(['ready', 'flagged', 'skipped']),
  flag: z.string().nullable(),
});
export const LaunchMessagesOutput = z.object({ messages: z.array(LaunchMessageView), nextCursor: z.string().nullable() });

/**
 * A page of a launch's stored messages, by person then step; optionally one person's only. Before the approval,
 * only those of people who are in it.
 */
export async function listLaunchMessages(
  tx: Tx,
  launchId: string,
  opts: { personId?: string; cursor?: string } = {},
): Promise<z.infer<typeof LaunchMessagesOutput>> {
  const l = await loadLaunch(tx, launchId);
  const m = schema.campaignLaunchMessage;
  const r = schema.campaignLaunchRecipient;
  const where = [eq(m.launchId, launchId)];
  if (l.status === 'draft' || l.status === 'in_review') {
    where.push(inArray(m.personId, tx.select({ id: r.personId }).from(r).where(and(eq(r.launchId, launchId), eq(r.state, 'included')))));
  }
  if (opts.personId) where.push(eq(m.personId, opts.personId));
  if (opts.cursor) {
    const [pid, pos] = Buffer.from(opts.cursor, 'base64url').toString('utf8').split('|');
    const position = Number(pos);
    if (!pid || !/^[0-9a-f-]{36}$/i.test(pid) || !Number.isInteger(position)) throw new ZtrError('invalid_input', 'invalid cursor', { fields: ['cursor'] });
    where.push(or(gt(m.personId, pid), and(eq(m.personId, pid), gt(m.stepPosition, position)))!);
  }
  const rows = await tx
    .select()
    .from(m)
    .where(and(...where))
    .orderBy(asc(m.personId), asc(m.stepPosition))
    .limit(MESSAGES_PAGE + 1);
  const page = rows.slice(0, MESSAGES_PAGE);
  const last = page[page.length - 1];
  return {
    messages: page.map((r) => ({
      personId: r.personId,
      stepPosition: r.stepPosition,
      channel: r.channel,
      senderRef: r.senderRef,
      subject: r.subject,
      body: r.body,
      payload: r.payload ?? null,
      contentHash: r.contentHash,
      state: r.state,
      flag: r.flag,
    })),
    nextCursor: rows.length > MESSAGES_PAGE && last ? Buffer.from(`${last.personId}|${last.stepPosition}`, 'utf8').toString('base64url') : null,
  };
}

export const LaunchSubmitInput = z
  .object({
    launchId: z.uuid(),
    /** The `contentHash` review returned: what the person looked at. */
    contentHash: z.string().regex(/^[0-9a-f]{64}$/),
    /** A person approving in the web app or CLI approves in the same call; anyone else gets a ticket. */
    approve: z.boolean().optional(),
  })
  .strict();
export type LaunchSubmitInput = z.infer<typeof LaunchSubmitInput>;

/** True when `principal` may approve a launch itself: a person in the web app or CLI who may decide approvals. */
export function mayApproveLaunch(principal: Principal): boolean {
  return principal.kind === 'user' && isHumanSession(principal) && principal.permissions.has('approvals:decide');
}

/**
 * The submit checks, in order: `approve: true` from anyone but a person who may decide approvals
 * → `forbidden`; a launch not in review → `conflict`; any flagged message → `conflict` with
 * `details.flagged`; no ready message for anybody in it → `conflict` (unless a sequencing tool may still write to
 * people of it: approving then only takes them out there); a launch that would hurt its sender (`launchRefusals`: no public
 * address) → `conflict`; over the launch's own limits → `conflict`; a content
 * hash that is not the current one (the caller's or the stored one) → `conflict`. Every `conflict`
 * carries `details.reason` and `details.plain`. Returns the locked launch.
 */
export async function checkSubmit(tx: Tx, input: LaunchSubmitInput, principal: Principal, prices?: ChannelPrices): Promise<Launch> {
  if (input.approve === true) {
    if (!mayApproveLaunch(principal)) {
      throw new ZtrError('forbidden', 'only a person who may decide approvals can approve a launch; submit it without approve and report the approval id', {
        hint: 'ask the owner to approve it in the web app',
      });
    }
    await assertOutboundAuthority(tx, principal, 'approving a launch');
  }
  const l = await loadLaunch(tx, input.launchId, true);
  if (l.status !== 'in_review') {
    throw new ZtrError('conflict', `the launch is ${l.status}; review it before submitting`, {
      reason: 'not_in_review',
      plain: 'This launch is not ready to send yet, so review it first.',
      status: l.status,
    });
  }
  const m = schema.campaignLaunchMessage;
  const [f] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(m)
    .where(and(eq(m.launchId, l.id), eq(m.state, 'flagged')));
  const flagged = Number(f?.n ?? 0);
  if (flagged > 0) {
    throw new ZtrError('conflict', `${flagged} message(s) are flagged; fix them or remove those people, then review again`, {
      reason: 'messages_flagged',
      plain: 'Some messages are not ready to send, so fix them or take those people out, then review again.',
      flagged,
    });
  }
  if ((await readyMessages(tx, l.id)).length === 0 && !anyOpen(await launchMarks(tx, l.id))) throwRefusal([REFUSALS.nobody_to_write_to]);
  throwRefusal(await launchRefusals(tx, l));
  // The limits the launch was created with are applied, not only shown: more ready messages than
  // `maxTotal`, or a maximum cost above `maxCostMicros`, cannot be approved (no ticket is raised).
  const over = await launchOverLimits(tx, l, prices);
  for (const o of over) {
    const what = o.reason === 'over_max_total' ? `${o.actual} ready messages exceed the launch's maxTotal of ${o.limit}` : `the maximum cost ${o.actual} micros exceeds the launch's maxCostMicros of ${o.limit}`;
    throw new ZtrError('conflict', `${what}; remove recipients or create a new launch with a higher limit, then review again`, {
      reason: o.reason,
      plain: plainFor(o.reason),
      ...(o.reason === 'over_max_total' ? { ready: o.actual, maxTotal: o.limit } : { maxCost: o.actual, maxCostMicros: o.limit }),
    });
  }
  const current = await computeLaunchHash(tx, l);
  if (input.contentHash !== current || l.contentHash !== current) {
    throw new ZtrError('conflict', 'the launch changed since it was reviewed; review it again and submit the new content hash', {
      reason: 'stale_content_hash',
      plain: 'Something in this launch changed after you looked at it, so review it again.',
      contentHash: l.contentHash,
    });
  }
  return l;
}

/** The ready messages of a launch's included people, by person then step. */
async function readyMessages(tx: Tx, launchId: string) {
  const m = schema.campaignLaunchMessage;
  const r = schema.campaignLaunchRecipient;
  return tx
    .select({ personId: m.personId, position: m.stepPosition, senderRef: m.senderRef, channel: m.channel, contentHash: m.contentHash })
    .from(m)
    .innerJoin(r, and(eq(r.launchId, m.launchId), eq(r.personId, m.personId)))
    .where(and(eq(m.launchId, launchId), eq(m.state, 'ready'), eq(r.state, 'included')))
    .orderBy(asc(m.personId), asc(m.stepPosition));
}

/** True when a stored launch ticket's input still matches the launch's current rows. */
export async function launchTicketCurrent(tx: Tx, input: unknown): Promise<boolean> {
  const parsed = LaunchSubmitInput.safeParse(input);
  if (!parsed.success) return false;
  const [l] = await tx.select().from(schema.campaignLaunch).where(eq(schema.campaignLaunch.id, parsed.data.launchId)).limit(1);
  if (!l || l.status !== 'in_review' || l.contentHash !== parsed.data.contentHash) return false;
  return (await computeLaunchHash(tx, l)) === parsed.data.contentHash;
}

/** Who authorised a launch: a person (web app or CLI), a chat approval, or the approval mode's limits. */
export type LaunchAuthorizer = 'person' | 'chat' | 'limits';

export interface ApproveResult {
  launchId: string;
  /** `finished` when nobody was left to write to. */
  status: 'approved' | 'running' | 'finished';
  approvalId: string;
  enrolled: number;
  skipped: { personId: string; reason: string; plain?: string }[];
  autoSendLimitId: string;
  maxTotal: number;
}

const DAY_MS = 24 * 3600_000;

/**
 * Freezes an approved launch: one enrollment (with `launch_id`) per included recipient who has a
 * ready message, and one auto-send limit tied to the launch whose `max_total` is the number of
 * ready messages and whose hash is the launch's content hash. Native launches start `running`;
 * a launch a tool sends is `approved` for that tool to pick up.
 *
 * This is the guard against writing to somebody twice: whoever the campaign or the same text reached since the
 * review is left out, on the launch, in its history and in `skipped`. Approvals of one workspace run one after the
 * other, so two launches of two campaigns with the same text see each other. When nobody is left, the launch ends,
 * but not before a sequencing tool that may have people of it was told (`startDelegatedLaunch`).
 */
export async function approveLaunch(tx: Tx, l: Launch, approvalId: string, principal: Principal, now: Date, by: LaunchAuthorizer = 'person'): Promise<ApproveResult> {
  await waitForLock(tx, (sp) => sp.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`launch-approve:${l.workspaceId}`}, 0))`));
  const [campaign] = await tx.select().from(schema.campaign).where(eq(schema.campaign.id, l.campaignId)).limit(1).for('update');
  if (!campaign) throw new ZtrError('not_found', `campaign "${l.campaignId}" not found`);
  const steps = await tx
    .select({ position: schema.campaignStep.position })
    .from(schema.campaignStep)
    .where(and(eq(schema.campaignStep.campaignId, l.campaignId), eq(schema.campaignStep.campaignVersion, l.campaignVersion)))
    .orderBy(asc(schema.campaignStep.position));
  const first = steps[0]?.position ?? 0;

  const ready = await readyMessages(tx, l.id);
  const byPerson = new Map<string, typeof ready>();
  for (const row of ready) byPerson.set(row.personId, [...(byPerson.get(row.personId) ?? []), row]);

  const reached = await alreadyReached(tx, campaign, [...byPerson.keys()], hashesOf(ready), l.id);
  await setRecipients(tx, l.id, reached);

  const skipped: ApproveResult['skipped'] = [];
  let enrolled = 0;
  let maxTotal = 0;
  for (const [personId, rows] of byPerson) {
    const reason = reached.get(personId);
    if (reason) {
      skipped.push({ personId, reason, ...withPlain(reason) });
      await emitEvent(tx, l.workspaceId, {
        type: 'campaign_launch.recipient_skipped',
        actor: principal.id,
        entityType: 'campaign_launch',
        entityId: l.id,
        payload: { launchId: l.id, personId, reasons: [reason] },
      });
      continue;
    }
    const email = rows.find((x) => x.channel === 'email');
    const sender = email ? senderFor(l, 'email', personId) : null;
    const channelAccountId = sender?.sender.via === 'mailbox' ? (email!.senderRef ?? null) : null;
    const [row] = await tx
      .insert(schema.enrollment)
      .values({
        id: launchEnrolmentIdFor(l.workspaceId, l.id, personId),
        workspaceId: l.workspaceId,
        personId,
        campaignId: l.campaignId,
        campaignVersion: l.campaignVersion,
        channelAccountId,
        launchId: l.id,
        state: 'active',
        stepPosition: first,
        nextRunAt: now,
        deadlineAt: campaign.expiresAfterDays ? new Date(now.getTime() + campaign.expiresAfterDays * DAY_MS) : null,
      })
      .returning({ id: schema.enrollment.id });
    await emitEvent(tx, l.workspaceId, {
      type: 'enrollment.created',
      actor: principal.id,
      entityType: 'enrollment',
      entityId: row!.id,
      payload: { enrollmentId: row!.id, campaignId: l.campaignId, campaignVersion: l.campaignVersion, personId, launchId: l.id },
    });
    enrolled++;
    maxTotal += rows.length;
  }

  const mailboxes = sendersOf(l).flatMap((s) => (s.via === 'mailbox' ? s.accountIds : []));
  const [limit] = await tx
    .insert(schema.autoSendLimit)
    .values({
      workspaceId: l.workspaceId,
      status: 'open',
      campaignId: l.campaignId,
      campaignVersion: l.campaignVersion,
      templateHash: l.contentHash,
      listId: null,
      channelAccountId: mailboxes.length === 1 ? mailboxes[0]! : null,
      maxPerDay: l.maxPerDay,
      maxTotal,
      maxCostMicros: l.maxCostMicros,
      openedBy: principal.id,
      launchId: l.id,
    })
    .returning({ id: schema.autoSendLimit.id });
  await emitEvent(tx, l.workspaceId, {
    type: 'auto_send_limit.opened',
    actor: principal.id,
    entityType: 'auto_send_limit',
    entityId: limit!.id,
    payload: { autoSendLimitId: limit!.id, launchId: l.id },
  });

  const toldTool = enrolled > 0 || (await launchMarks(tx, l.id)).size > 0;
  const status = isDelegated(l) && toldTool ? ('approved' as const) : ('running' as const);
  // The launch carries who authorised it, for which content and how many people; the channel
  // sender accepts it only while `contentHash` is the launch's (`launchCover`).
  const authorization = { by, principalId: principal.id, at: now.toISOString(), recipients: await launchRecipientCount(tx, l.id), contentHash: l.contentHash! };
  await tx
    .update(schema.campaignLaunch)
    .set({ status, approvalId, authorization, startedAt: status === 'running' ? now : null, updatedAt: new Date() })
    .where(eq(schema.campaignLaunch.id, l.id));
  await emitEvent(tx, l.workspaceId, {
    type: 'campaign_launch.approved',
    actor: principal.id,
    entityType: 'campaign_launch',
    entityId: l.id,
    payload: { launchId: l.id, campaignId: l.campaignId, approvalId, enrolled, maxTotal, autoSendLimitId: limit!.id, contentHash: l.contentHash, authorizedBy: by },
  });
  const over = !toldTool && (await finishLaunchIfDone(tx, l.workspaceId, l.id));
  return { launchId: l.id, status: over ? 'finished' : status, approvalId, enrolled, skipped, autoSendLimitId: limit!.id, maxTotal };
}

/**
 * The most a launch's reviewed messages can cost: each paid channel message at the server's price
 * (`prices`), else at core's per-message estimate.
 */
export async function launchMaxCost(tx: Tx, launchId: string, prices?: ChannelPrices): Promise<number> {
  const m = schema.campaignLaunchMessage;
  const rows = await tx
    .select({ channel: m.channel, senderRef: m.senderRef, n: sql<number>`count(*)::int` })
    .from(m)
    .where(and(eq(m.launchId, launchId), eq(m.state, 'ready')))
    .groupBy(m.channel, m.senderRef);
  const cached = cachedPrices(prices);
  let sum = 0;
  for (const r of rows) sum += (await messageCost(r.channel, r.senderRef, cached)) * Number(r.n);
  return sum;
}

export type FrozenStep =
  | { kind: 'legacy' }
  | { kind: 'ready'; subject: string | null; body: string; contentHash: string; senderRef: string | null }
  | { kind: 'skip'; reason: string }
  | { kind: 'hold'; reason: string };

/**
 * What the dispatcher sends for an enrollment's current message step. `legacy`: the enrollment
 * has no launch, or a launch from before review existed (no content hash): the old render path.
 * Otherwise only the stored row counts: `ready`, `skip` (a skipped message), or `hold` (no row,
 * a flagged row, or a recipient no longer included).
 */
export async function loadFrozenStep(
  tx: Tx,
  e: { launchId: string | null; personId: string; stepPosition: number },
): Promise<FrozenStep> {
  if (!e.launchId) return { kind: 'legacy' };
  const [l] = await tx
    .select({ contentHash: schema.campaignLaunch.contentHash, approvalId: schema.campaignLaunch.approvalId })
    .from(schema.campaignLaunch)
    .where(eq(schema.campaignLaunch.id, e.launchId))
    .limit(1);
  if (!l || l.contentHash === null || l.approvalId === null) return l ? { kind: 'legacy' } : { kind: 'hold', reason: 'launch_missing' };
  const [rec] = await tx
    .select({ state: schema.campaignLaunchRecipient.state })
    .from(schema.campaignLaunchRecipient)
    .where(and(eq(schema.campaignLaunchRecipient.launchId, e.launchId), eq(schema.campaignLaunchRecipient.personId, e.personId)))
    .limit(1);
  if (rec?.state !== 'included') return { kind: 'hold', reason: 'not_a_recipient' };
  const m = schema.campaignLaunchMessage;
  const [row] = await tx
    .select()
    .from(m)
    .where(and(eq(m.launchId, e.launchId), eq(m.personId, e.personId), eq(m.stepPosition, e.stepPosition)))
    .limit(1);
  if (!row) return { kind: 'hold', reason: 'no_reviewed_message' };
  if (row.state === 'skipped') return { kind: 'skip', reason: row.flag ?? 'skipped' };
  if (row.state !== 'ready' || row.contentHash === null || row.body === null) return { kind: 'hold', reason: `message_${row.state}` };
  return { kind: 'ready', subject: row.subject, body: row.body, contentHash: row.contentHash, senderRef: row.senderRef };
}
