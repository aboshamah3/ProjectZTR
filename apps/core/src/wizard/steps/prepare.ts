// Step 7 `prepare`: readies the workspace for its first outreach. Creates the default pipeline when
// missing and a two-step campaign in `draft` (email, wait 72 h, email) whose templates are drafted
// from the offer: by the workspace's model when an AI key is configured, else a fixed template
// with {{first_name}} and the offer's call to action. The step then waits on "sending setup" until
// a mailbox is connected or the step is skipped. The wizard never activates the campaign: the
// checklist (also shown on Today under `setup`) asks the human to review and activate it.
import { randomUUID } from 'node:crypto';
import { asc, count, eq, ne } from 'drizzle-orm';
import { z } from 'zod';
import { isUnusedMember, toJsonSchema } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { latestOffer, type OfferSummary } from '../../ai/offer.js';
import { runAi, type CommitUsage } from '../../ai/service.js';
import { validateSteps, type StepInput } from '../../campaigns/campaigns.js';
import { ensureDefaultPipeline } from '../../selling/pipeline.js';
import type { TodayItem } from '../../inbox/today.js';
import { aiStatus } from './ai-key.js';
import { RecommendState } from './recommend.js';
import { WizardState, isSkipped, parseStepInput, type WizardCtx, type WizardStep } from '../engine.js';

export const PrepareInput = z.object({ sending: z.literal('later').optional() }).strict();
const INPUT_SCHEMA = toJsonSchema(PrepareInput, 'input');

/** `workspace_settings.wizard.prepare`. */
export const PrepareState = z.object({
  pipelineId: z.string(),
  campaignId: z.string(),
  templates: z.enum(['ai', 'fixed']),
  sending: z.literal('later').optional(),
});
type PrepareState = z.infer<typeof PrepareState>;

export const FOLLOW_UP_WAIT_HOURS = 72;
export const CAMPAIGN_NAME = 'First outreach';

const Template = z.object({ subject: z.string().min(1).max(200), body: z.string().min(1).max(4000) });
const SequenceSchema = z.object({ first: Template, followUp: Template });
type Sequence = z.infer<typeof SequenceSchema>;

export const SEQUENCE_SYSTEM = [
  'You draft a two-email outreach sequence (a first email and one follow-up) for the offer given as trusted input.',
  'Write plain text, under 120 words per email, in the offer\'s tone. Ground every claim in the offer; never invent customers, numbers or results.',
  'Address the reader with the placeholder {{first_name}}. You may also use {{company}}. Use no other placeholders.',
  'End each email with the offer\'s call to action. Return JSON with first { subject, body } and followUp { subject, body }.',
].join('\n');

/** Offer text safe to put in a template: no placeholder braces, no trailing full stop. */
const clean = (s: string) => s.replace(/[{}]/g, '').trim().replace(/[.!\s]+$/, '');

export function fixedSequence(offer: OfferSummary | null): Sequence {
  const cta = offer ? clean(offer.callToAction) : 'Would a short call next week be useful';
  const who = offer ? clean(offer.whoWeHelp) : 'teams like yours';
  const what = offer ? clean(offer.offer) : 'a simple way to get more replies';
  const outcome = offer ? clean(offer.outcome) : 'more conversations with the right buyers';
  return {
    first: {
      subject: 'A quick idea for {{first_name}}',
      body: `Hi {{first_name}},\n\nWe work with ${who}. We offer ${what}.\n\n${cta}.`,
    },
    followUp: {
      subject: 'Following up, {{first_name}}',
      body: `Hi {{first_name}},\n\nFollowing up on my last note: the aim is ${outcome}.\n\n${cta}.`,
    },
  };
}

export function sequenceSteps(seq: Sequence): StepInput[] {
  return [
    { kind: 'email', subject: seq.first.subject, body: seq.first.body },
    { kind: 'wait', waitHours: FOLLOW_UP_WAIT_HOURS },
    { kind: 'email', subject: seq.followUp.subject, body: seq.followUp.body },
  ];
}

/**
 * The paid half of `prepare`: AI-drafted steps when the model answers with valid templates, else
 * `null` (fixed fallback). Runs only as the core action `wizard.sequence.draft`, so its model call
 * is gated like any paid call: under a key it runs only under the setup wizard's capped approval,
 * never unticketed.
 */
export async function draftSequenceSteps(tx: Tx, commit?: CommitUsage): Promise<StepInput[] | null> {
  const offer = (await latestOffer(tx))?.summary ?? null;
  if (!offer) return null;
  try {
    const seq = await runAi(tx, {
      task: 'wizard.sequence',
      system: SEQUENCE_SYSTEM,
      trusted: `OFFER:\n${JSON.stringify(offer, null, 2)}`,
      schema: SequenceSchema,
      runId: randomUUID(),
      // The model bills whatever happens to this transaction: reserve and record on a committed connection.
      ...(commit ? { commitUsage: commit } : {}),
    });
    const steps = sequenceSteps(seq);
    validateSteps(steps);
    return steps;
  } catch {
    // Budget tripped, provider error or an unknown placeholder: the fixed template is used.
    return null;
  }
}

/** Drafted steps through `wizard.sequence.draft`; any refusal (no approval left, ...) gives the fixed template. */
async function aiSteps(ctx: WizardCtx): Promise<StepInput[] | null> {
  try {
    const r = await ctx.action.run<Record<string, never>, { steps: StepInput[] | null }>('wizard.sequence.draft', {});
    return r.steps;
  } catch {
    // Under a key without an approval left, the executor rolls this whole wizard call back and
    // raises a ticket for it regardless of this catch (registry/execute.ts).
    return null;
  }
}

async function prepareState(ctx: WizardCtx): Promise<PrepareState | null> {
  const parsed = PrepareState.safeParse((await ctx.state()).prepare);
  return parsed.success ? parsed.data : null;
}

async function campaignRow(tx: Tx, id: string) {
  const [j] = await tx.select().from(schema.campaign).where(eq(schema.campaign.id, id)).limit(1);
  return j ?? null;
}

/** Pipeline and draft campaign, created once (idempotent: an existing campaign is kept). */
async function ensurePrepared(ctx: WizardCtx): Promise<PrepareState> {
  const tx = ctx.action.tx;
  const prev = await prepareState(ctx);
  const { pipelineId } = await ensureDefaultPipeline(tx);
  if (prev && (await campaignRow(tx, prev.campaignId))) {
    if (prev.pipelineId !== pipelineId) await ctx.patch({ prepare: { ...prev, pipelineId } });
    return { ...prev, pipelineId };
  }
  const offer = (await latestOffer(tx))?.summary ?? null;
  const drafted = offer && (await aiStatus(ctx)).configured ? await aiSteps(ctx) : null;
  const steps = drafted ?? sequenceSteps(fixedSequence(offer));
  // The campaign is created plain: who sends it (VoyCiv, the wizard default when it is active, or a
  // mailbox) is chosen by the launch's senders, not by the legacy `campaign.delivery`.
  const campaign = await ctx.action.run<unknown, { id: string }>('campaigns.create', {
    name: CAMPAIGN_NAME,
    purpose: 'marketing',
    goalEvent: 'reply.received',
    steps,
  });
  const next: PrepareState = { pipelineId, campaignId: campaign.id, templates: drafted ? 'ai' : 'fixed', ...(prev?.sending ? { sending: prev.sending } : {}) };
  await ctx.patch({ prepare: next });
  return next;
}

async function mailboxConnected(tx: Tx): Promise<boolean> {
  const [row] = await tx.select({ n: count() }).from(schema.channelAccount).where(ne(schema.channelAccount.status, 'disconnected'));
  return (row?.n ?? 0) > 0;
}

/**
 * The setup checklist left by the wizard (empty until `prepare` has run): connect a mailbox,
 * give the keys of tools waiting for one, add people, review and activate the draft campaign.
 * Derived from current state each time, so done items disappear. Today shows it under `setup`.
 */
export async function wizardChecklist(tx: Tx): Promise<TodayItem[]> {
  const [settings] = await tx.select({ wizard: schema.workspaceSettings.wizard }).from(schema.workspaceSettings).limit(1);
  const state = WizardState.safeParse(settings?.wizard ?? {});
  const prep = state.success ? PrepareState.safeParse(state.data.prepare) : null;
  if (!state.success || !prep?.success) return [];
  const items: TodayItem[] = [];
  if (!(await mailboxConnected(tx))) {
    items.push({
      id: 'setup:mailbox',
      title: 'Connect a mailbox',
      why: 'Nothing can be sent or received until a mailbox is connected.',
      actions: [{ label: 'Connect mailbox', actionId: 'mailboxes.connect', input: {} }],
    });
  }
  const selected = RecommendState.safeParse(state.data.recommend);
  const ids = selected.success ? selected.data.selected : [];
  if (ids.length > 0) {
    const t = schema.toolInstall;
    const installed = await tx.select({ id: t.toolId, state: t.state, reason: t.reason }).from(t).orderBy(asc(t.toolId));
    const waiting = installed.filter((m) => ids.includes(m.id) && m.state === 'needs_key' && !isUnusedMember(m, installed));
    // Tools waiting for the AI key share one item: ai.configure fixes them all.
    if (waiting.some((m) => m.reason === 'AI key required')) {
      items.push({
        id: 'setup:ai',
        title: 'Set the AI key',
        why: 'Some tools need an AI key. They stay hidden until it is saved.',
        actions: [{ label: 'Set the AI key', actionId: 'ai.configure', input: {} }],
      });
    }
    for (const m of waiting) {
      if (m.reason === 'AI key required') continue;
      items.push({
        id: `setup:module:${m.id}`,
        title: `Give the key for ${m.id}`,
        why: `${m.reason ?? 'A key is required'}: the tool stays hidden until its key is saved.`,
        actions: [{ label: 'Connect', actionId: 'tools.connect', input: { id: m.id } }],
      });
    }
  }
  const [people] = await tx.select({ n: count() }).from(schema.person);
  if ((people?.n ?? 0) === 0) {
    items.push({
      id: 'setup:people',
      title: 'Add your first people',
      why: 'The campaign needs people to enroll. Import a CSV or add them by hand.',
      actions: [{ label: 'Import CSV', actionId: 'import.csv.preview', input: {} }],
    });
  }
  const campaign = await campaignRow(tx, prep.data.campaignId);
  if (campaign?.status === 'draft') {
    items.push({
      id: 'setup:campaign',
      title: `Review and activate "${campaign.name}"`,
      why: 'The wizard drafted it; nothing is sent until you review the emails and activate it.',
      actions: [{ label: 'Activate campaign', actionId: 'campaigns.activate', input: { campaignId: campaign.id } }],
    });
  }
  return items;
}

export const prepareStep: WizardStep = {
  id: 'prepare',
  canSkip: true,
  async isComplete(ctx) {
    const prep = await prepareState(ctx);
    if (!prep || !(await campaignRow(ctx.action.tx, prep.campaignId))) return false;
    return prep.sending === 'later' || (await isSkipped(ctx, 'prepare')) || (await mailboxConnected(ctx.action.tx));
  },
  async view(ctx) {
    const prep = await ensurePrepared(ctx);
    const tx = ctx.action.tx;
    const campaign = await campaignRow(tx, prep.campaignId);
    const connected = await mailboxConnected(tx);
    const sendingDone = connected || prep.sending === 'later' || (await isSkipped(ctx, 'prepare'));
    return {
      title: 'Prepare the workspace',
      instructions: sendingDone
        ? 'The pipeline and a draft campaign are ready. Review the campaign and activate it yourself when you are happy with it.'
        : 'The pipeline and a draft campaign are ready. Sending setup: connect a mailbox (secrets_request_link for its password, ' +
          'then mailboxes.connect). This step waits until a mailbox is connected; submit { sending: "later" } or skip the step to do it later.',
      inputSchema: INPUT_SCHEMA,
      status: sendingDone ? 'complete' : 'waiting',
      summary: {
        pipelineId: prep.pipelineId,
        campaign: campaign ? { id: campaign.id, name: campaign.name, status: campaign.status } : null,
        templates: prep.templates,
        sending: connected ? 'connected' : prep.sending === 'later' || sendingDone ? 'later' : 'waiting',
        checklist: await wizardChecklist(tx),
      },
    };
  },
  async submit(ctx, input) {
    const v = parseStepInput('prepare', PrepareInput, input);
    const prep = await ensurePrepared(ctx);
    if (v.sending === 'later') await ctx.patch({ prepare: { ...prep, sending: 'later' } });
  },
};
