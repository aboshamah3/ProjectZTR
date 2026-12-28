import { z } from 'zod';
import { defineAction, type ActionDef, type CostEstimate } from '@ztr/sdk';
import type { Db, Tx } from '@ztr/db';
import { registerCappedSpend } from '../registry/approval.js';
import { aiStepMax, workspaceModel } from '../ai/service.js';
import { MAX_QUESTIONS } from '../ai/offer.js';
import { WizardEngine, WizardStepId, WizardViewSchema, resetWizard, wizardCtx, type WizardStep } from '../wizard/engine.js';
import { ownerStep } from '../wizard/steps/owner.js';
import { aiKeyStep } from '../wizard/steps/ai-key.js';
import { interviewStep } from '../wizard/steps/interview.js';
import { recommendStep } from '../wizard/steps/recommend.js';
import { installStep } from '../wizard/steps/install.js';
import { configureStep } from '../wizard/steps/configure.js';
import { draftSequenceSteps, prepareStep } from '../wizard/steps/prepare.js';
import { StepInput } from '../campaigns/campaigns.js';
import { doneStep } from '../wizard/steps/done.js';
import { usdAtMost } from '../registry/approval-summary.js';

export const WizardNextInput = z
  .object({ step: WizardStepId.optional(), input: z.unknown().optional(), skip: z.boolean().optional() })
  .strict();
export const WizardSkipInput = z.object({ step: WizardStepId.optional() }).strict();
export const WizardResetInput = z.object({}).strict();
export const WizardSequenceDraftInput = z.object({}).strict();
export const WizardSequenceDraftOutput = z.object({ steps: z.array(StepInput).nullable() });

/** The registered steps, in order. `done` is the closing view (never complete). */
export const WIZARD_STEPS: WizardStep[] = [ownerStep, aiKeyStep, interviewStep, recommendStep, installStep, configureStep, prepareStep, doneStep];

/** The most AI turns one offer interview takes: up to MAX_QUESTIONS questions, then the summary. */
export const INTERVIEW_AI_TURNS = MAX_QUESTIONS + 1;

/** The most AI turns `wizard.next` takes in all: the interview, then `prepare` drafting the first sequence. */
export const WIZARD_AI_TURNS = INTERVIEW_AI_TURNS + 1;

/**
 * The most one interview turn can cost: one AI step with the saved AI, or 0 when no AI key is set
 * (the fixed form calls no model).
 */
export async function interviewTurnMaxMicros(tx: Tx): Promise<number> {
  if (!(await workspaceModel(tx))) return 0;
  return (await aiStepMax(tx)) ?? 0;
}

/** The maximum on the setup interview's one approval. */
export async function interviewCostEstimate(tx: Tx): Promise<CostEstimate> {
  const turn = await interviewTurnMaxMicros(tx);
  return {
    maxMicros: turn * WIZARD_AI_TURNS,
    currency: 'USD',
    basis: `the AI setup interview and the drafted first sequence: up to ${WIZARD_AI_TURNS} AI turns (${INTERVIEW_AI_TURNS} interview, 1 sequence draft) at most ${usdAtMost(turn)} for one AI step`,
  };
}

/** `wizard.next`, `wizard.skip` and `wizard.reset`. */
export function wizardActions(steps: WizardStep[] = WIZARD_STEPS, deps: { db?: Db } = {}): ActionDef<any, any>[] {
  const engine = new WizardEngine(steps);
  const next = defineAction({
    id: 'wizard.next',
    version: 1,
    title: 'Setup wizard: next step',
    description:
      'Admin only. Without input, returns the first incomplete setup step (or the named step) with instructions, an input schema and its status. ' +
      'With { step, input } it submits that step and returns the next view; { step, skip: true } skips a skippable step. ' +
      'Completion is derived from real workspace state, so the web app and an agent can resume it interchangeably. ' +
      'Under a key, the AI offer interview costs money: its first AI turn returns approval_required with one ticket for the whole ' +
      "interview's maximum cost (the prepare step's AI draft of the first sequence included); once a person approves it, " +
      'the remaining turns run under that maximum without new tickets.',
    input: WizardNextInput,
    output: WizardViewSchema,
    effects: ['admin', 'spend'],
    permissions: ['system:manage'],
    idempotent: false,
    estimateCost: (ctx) => interviewCostEstimate(ctx.tx),
    handler: (ctx, input) => engine.next(wizardCtx(ctx), input),
  });
  // The interview's paid turns and the sequence draft are approved once, for the maximum above
  // (registry/approval.ts). Every model call `wizard.next` makes goes through one of these two.
  registerCappedSpend(next, { covers: new Set(['offer.interview.next', 'wizard.sequence.draft']), stepMaxMicros: interviewTurnMaxMicros });
  return [
    next,
    defineAction({
      id: 'wizard.skip',
      version: 1,
      title: 'Setup wizard: skip',
      description:
        'Owner or operator only. Hides one setup step ({ step }) or all of them (no step) from the setup suggestions; ' +
        'nothing is installed or deleted. Returns the same view as wizard.next, which then moves past the skipped step. ' +
        'wizard.reset clears the skips.',
      input: WizardSkipInput,
      output: WizardViewSchema,
      effects: ['write'],
      permissions: ['system:manage'],
      idempotent: true,
      handler: (ctx, input) => engine.skip(wizardCtx(ctx), input.step),
    }),
    defineAction({
      id: 'wizard.sequence.draft',
      version: 1,
      title: 'Setup wizard: draft the first sequence',
      description:
        "Admin only, used by the wizard's prepare step: has the AI draft the two-email first sequence from the offer. " +
        'Returns steps, or null when there is no offer, no AI key, or the model gave no valid templates (the wizard then uses a fixed template). ' +
        "Costs one AI turn; inside wizard.next it runs under the wizard's one approval.",
      input: WizardSequenceDraftInput,
      output: WizardSequenceDraftOutput,
      effects: ['spend'],
      permissions: ['system:manage'],
      idempotent: false,
      mcp: 'hidden',
      handler: async (ctx) => ({ steps: await draftSequenceSteps(ctx.tx, deps.db ? { db: deps.db, workspaceId: ctx.workspaceId } : undefined) }),
    }),
    defineAction({
      id: 'wizard.reset',
      version: 1,
      title: 'Reset the setup wizard',
      description: 'Admin only: clears the wizard\'s own state (skips, interview answers, derived profile). Never deletes workspace data.',
      input: WizardResetInput,
      output: WizardViewSchema,
      effects: ['admin'],
      permissions: ['system:manage'],
      idempotent: true,
      async handler(ctx) {
        await resetWizard(ctx);
        return engine.current(wizardCtx(ctx));
      },
    }),
  ];
}
