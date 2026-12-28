// Campaign → external sequence (`sequence.run@1`). A campaign with `delivery = 'sequencer'`
// is not sent by core's dispatcher: its steps are compiled into sequencer steps, each person's
// text is rendered here with the same renderer and template hash as native sends, and the
// sequencer sends it. One human-approved auto-send limit binds the launch (`limitHashFor`).
import { createHash } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { ZtrError, type SequenceLaunchStep, type SequenceProspect, type SequenceStep } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { contentHash } from '../dispatch/create.js';
import { stepTemplateHash } from '../campaigns/dispatcher.js';
import { loadStepVars } from '../campaigns/enrollment.js';
import { MissingVariablesError, renderStep, templateVariables } from '../campaigns/render.js';
import { canonicalJson } from '../registry/idempotency.js';

const HOURS_PER_DAY = 24;

/** One campaign step as stored (`campaign_step`); `kind` is a string so unknown kinds can be reported. */
export interface CompilableStep {
  id?: string;
  position: number;
  kind: string;
  waitHours?: number | null;
  subjectTemplate?: string | null;
  bodyTemplate?: string | null;
}

export interface CompilableCampaign {
  id: string;
  version: number;
  steps: CompilableStep[];
}

export interface Unsupported {
  stepId: string;
  reason: string;
}

/** A compiled sequencer step plus the campaign step it came from (for dispatch records). */
export interface CompiledStep extends SequenceStep {
  position: number;
  subjectTemplate: string;
  bodyTemplate: string;
  templateHash: string;
}

const stepIdOf = (s: CompilableStep) => s.id ?? `position:${s.position}`;
export const subjectFieldFor = (index: number) => `step${index}_subject`;
export const bodyFieldFor = (index: number) => `step${index}_body`;

/**
 * Email steps become sequencer steps; the wait steps between them become `waitDays` of the
 * following email step. Not representable (listed in `unsupported`): any kind but email/wait,
 * a wait that is not whole days, a wait before the first email, `{{sender_name}}` (the
 * sequencer rotates senders, so it is unknown per person) and a campaign without an email step.
 */
export function compileCampaign(campaign: Pick<CompilableCampaign, 'steps'>): {
  steps: CompiledStep[];
  unsupported: Unsupported[];
} {
  const ordered = [...campaign.steps].sort((a, b) => a.position - b.position);
  const steps: CompiledStep[] = [];
  const unsupported: Unsupported[] = [];
  let pendingHours = 0;
  for (const s of ordered) {
    if (s.kind === 'wait') {
      const hours = s.waitHours ?? 0;
      if (hours % HOURS_PER_DAY !== 0) unsupported.push({ stepId: stepIdOf(s), reason: 'wait_not_whole_days' });
      else if (steps.length === 0) unsupported.push({ stepId: stepIdOf(s), reason: 'wait_before_first_email' });
      pendingHours += hours;
      continue;
    }
    if (s.kind !== 'email') {
      unsupported.push({ stepId: stepIdOf(s), reason: `step_kind_${s.kind}_not_supported` });
      continue;
    }
    const subjectTemplate = s.subjectTemplate ?? '';
    const bodyTemplate = s.bodyTemplate ?? '';
    let vars: string[];
    try {
      vars = [...templateVariables(subjectTemplate), ...templateVariables(bodyTemplate)];
    } catch {
      unsupported.push({ stepId: stepIdOf(s), reason: 'invalid_template' });
      continue;
    }
    if (vars.includes('sender_name')) unsupported.push({ stepId: stepIdOf(s), reason: 'sender_name_not_supported' });
    const index = steps.length;
    steps.push({
      index,
      waitDays: index === 0 ? 0 : Math.ceil(pendingHours / HOURS_PER_DAY),
      subjectField: subjectFieldFor(index),
      bodyField: bodyFieldFor(index),
      position: s.position,
      subjectTemplate,
      bodyTemplate,
      templateHash: stepTemplateHash({ subjectTemplate, bodyTemplate }),
    });
    pendingHours = 0;
  }
  if (steps.length === 0) unsupported.push({ stepId: 'campaign', reason: 'no_email_step' });
  return { steps, unsupported };
}

/** The campaign's steps at `version` (default: its live version). */
export async function loadCompilable(tx: Tx, campaignId: string, version?: number): Promise<CompilableCampaign> {
  const [j] = await tx.select().from(schema.campaign).where(eq(schema.campaign.id, campaignId)).limit(1);
  if (!j) throw new ZtrError('not_found', `campaign "${campaignId}" not found`);
  const v = version ?? j.version;
  const steps = await tx
    .select()
    .from(schema.campaignStep)
    .where(and(eq(schema.campaignStep.campaignId, j.id), eq(schema.campaignStep.campaignVersion, v)))
    .orderBy(asc(schema.campaignStep.position));
  return { id: j.id, version: v, steps };
}

/** The email contact point sends use: a valid one first, then the oldest (as the dispatcher). */
export async function bestEmailContact(tx: Tx, personId: string): Promise<{ id: string; value: string } | null> {
  const [cp] = await tx
    .select({ id: schema.contactPoint.id, value: schema.contactPoint.valueCanonical })
    .from(schema.contactPoint)
    .where(and(eq(schema.contactPoint.personId, personId), eq(schema.contactPoint.kind, 'email')))
    .orderBy(sql`(${schema.contactPoint.verificationState} = 'valid') desc`, asc(schema.contactPoint.createdAt))
    .limit(1);
  return cp ?? null;
}

export interface RenderedProspect {
  prospect: SequenceProspect;
  /** Per compiled step: the rendered text and its content hash (as `dispatch.content_hash`). */
  rendered: { step: CompiledStep; subject: string; text: string; contentHash: string }[];
}

/**
 * Renders every step for one person with core's campaign renderer (`renderStep`, the same
 * variables as native sends; no sender, so `{{sender_name}}` is never available). A missing
 * value throws `MissingVariablesError`, as for native sends. `externalRef` is the enrolment id.
 */
export async function renderForPersonDetailed(
  tx: Tx,
  campaign: Pick<CompilableCampaign, 'steps'>,
  personId: string,
  externalRef: string,
): Promise<RenderedProspect> {
  const { steps, unsupported } = compileCampaign(campaign);
  if (unsupported.length > 0) throw new ZtrError('invalid_input', 'this campaign cannot run on a sequencer', { unsupported });
  const vars = await loadStepVars(tx, personId, null);
  const rendered = steps.map((step) => {
    const out = renderStep(step, vars);
    return { step, ...out, contentHash: contentHash(out) };
  });
  const cp = await bestEmailContact(tx, personId);
  const fields: Record<string, string> = {};
  for (const r of rendered) {
    fields[r.step.subjectField] = r.subject;
    fields[r.step.bodyField] = r.text;
  }
  const prospect: SequenceProspect = {
    email: cp?.value ?? '',
    ...(vars.first_name ? { firstName: vars.first_name } : {}),
    ...(vars.company ? { company: vars.company } : {}),
    fields,
    externalRef,
  };
  return { prospect, rendered };
}

export { MissingVariablesError };

export interface AutoSendLimitScope {
  campaignVersion: number;
  stepTemplates: string[];
  listId: string;
  senderIds: string[];
  dailyCap: number;
  maxPeople: number;
}

/**
 * What a human approves for one launch. Senders are a set (their order does not matter); step
 * templates keep their order (reordering steps changes what is sent).
 */
export function limitHashFor(i: AutoSendLimitScope): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        // literal key kept: stored hashes were computed with it
        journeyVersion: i.campaignVersion,
        stepTemplates: [...i.stepTemplates],
        // literal key kept: stored hashes were computed with it
        segmentId: i.listId,
        senderIds: [...new Set(i.senderIds)].sort(),
        dailyCap: i.dailyCap,
        maxPeople: i.maxPeople,
      }),
    )
    .digest('hex');
}

/** The `stepTemplates` of `limitHashFor`: every step (waits too) in position order. */
export function stepTemplatesOf(campaign: Pick<CompilableCampaign, 'steps'>): string[] {
  return [...campaign.steps]
    .sort((a, b) => a.position - b.position)
    .map((s) =>
      canonicalJson({
        position: s.position,
        kind: s.kind,
        waitHours: s.waitHours ?? null,
        subject: s.subjectTemplate ?? null,
        body: s.bodyTemplate ?? null,
      }),
    );
}

// ---- Launches -------------------------------------------------------------

/** How each step kind reads in a sentence ("VoyCiv sends email and waits only"). */
const KIND_WORDS: Readonly<Record<string, string>> = {
  email: 'email',
  wait: 'waits',
  whatsapp_template: 'WhatsApp',
  telegram_message: 'Telegram',
  call: 'call',
  linkedin_task: 'LinkedIn task',
};
const kindWord = (k: string) => KIND_WORDS[k] ?? k.replace(/_/g, ' ');
const joinAnd = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/**
 * Why a sequencing provider (`title`, `supportedSteps`) cannot run this campaign, or null when it
 * can: a step kind it does not run ("VoyCiv sends email and waits only. This campaign also has a
 * WhatsApp step."), a wait that is not whole days, a wait before the first email, or no email step.
 */
export function sequencerUnsupportedWhy(
  title: string,
  supportedSteps: readonly string[],
  steps: Pick<CompilableStep, 'kind' | 'position' | 'waitHours'>[],
): string | null {
  const kinds = [...new Set(steps.map((s) => s.kind))];
  const outside = kinds.filter((k) => !supportedSteps.includes(k));
  if (outside.length > 0) {
    const does = joinAnd(supportedSteps.map(kindWord));
    const has = joinAnd(outside.map((k) => `a ${kindWord(k)} step`));
    return `${title} sends ${does} only. This campaign also has ${has}.`;
  }
  const { unsupported } = compileCampaign({ steps: steps.map((s) => ({ ...s, subjectTemplate: '', bodyTemplate: '' })) });
  const reasons = new Set(unsupported.map((u) => u.reason));
  if (reasons.has('wait_not_whole_days')) return `${title} waits in whole days only. This campaign has a wait that is not a whole number of days.`;
  if (reasons.has('wait_before_first_email')) return `${title} starts with an email. This campaign starts with a wait.`;
  if (reasons.has('no_email_step')) return `${title} sends email. This campaign has no email step.`;
  return null;
}

/**
 * A launch's steps for a sequencing provider: its email steps in order, the waits before each folded
 * into `waitDays`. Content is not compiled here: every recipient's copy is the reviewed row.
 */
export function compileLaunchSteps(steps: Pick<CompilableStep, 'kind' | 'position' | 'waitHours'>[]): SequenceLaunchStep[] {
  const out: SequenceLaunchStep[] = [];
  let pendingHours = 0;
  for (const s of [...steps].sort((a, b) => a.position - b.position)) {
    if (s.kind === 'wait') {
      pendingHours += s.waitHours ?? 0;
      continue;
    }
    if (s.kind !== 'email') continue;
    out.push({ index: out.length, position: s.position, waitDays: out.length === 0 ? 0 : Math.ceil(pendingHours / HOURS_PER_DAY) });
    pendingHours = 0;
  }
  return out;
}
