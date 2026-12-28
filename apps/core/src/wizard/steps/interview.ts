// Step 3 `interview`: two fixed questions (how buyers arrive, what the goal is), then
// `offer.interview.next` turn by turn (AI-driven, or the fixed form without a key). The finished
// offer plus the two answers give the business profile, kept in the wizard state. Complete when a
// final offer exists and the profile has been derived. An offer stored by `offer.save` needs no
// answers: without a goal the profile is derived as for `reply`.
import { z } from 'zod';
import { toJsonSchema, type BusinessProfile } from '@ztr/sdk';
import { latestOffer, type OfferSummary } from '../../ai/offer.js';
import { aiStatus } from './ai-key.js';
import { Arrival, Goal, parseStepInput, type WizardCtx, type WizardStep } from '../engine.js';

export const InterviewInput = z
  .object({
    arrival: Arrival.optional(),
    goal: Goal.optional(),
    answer: z.string().trim().min(1).max(5000).optional(),
  })
  .strict()
  .refine((v) => v.arrival !== undefined || v.goal !== undefined || v.answer !== undefined, 'nothing to submit');

const FIXED_SCHEMA = toJsonSchema(
  z.object({ arrival: Arrival, goal: Goal }).strict(),
  'input',
);
const ANSWER_SCHEMA = toJsonSchema(z.object({ answer: z.string().min(1).max(5000) }).strict(), 'input');

const ARRIVAL_LABELS: Record<z.infer<typeof Arrival>, string> = {
  inbound: 'They find us (inbound)',
  existing_contacts: 'We already have contacts',
  new_prospecting: 'We look for new prospects',
};
const GOAL_LABELS: Record<z.infer<typeof Goal>, string> = {
  booked_call: 'A booked call',
  signed_proposal: 'A signed proposal',
  reply: 'A reply',
};

const SAAS = /\b(saas|software|platform|apps?|api|cloud|subscriptions?|startups?|tech)\b/i;
const FREELANCE = /\b(freelanc\w*|independent|solo|consultant|consulting)\b/i;
const LOCAL = /\b(local|restaurants?|dentists?|clinics?|salons?|plumbers?|shops?|stores?|small businesses|contractors?|agency|agencies)\b/i;

/**
 * Deterministic (no AI) profile from the offer and the two fixed answers: software buyers or
 * sellers → b2b-saas; freelance/consulting wording, or a signed proposal as the goal →
 * b2b-freelancer; local businesses or agency work → b2b-agency-local; otherwise b2b-other.
 */
export function deriveProfile(offer: OfferSummary, goal: z.infer<typeof Goal>): BusinessProfile {
  const text = [offer.whoWeHelp, offer.problem, offer.offer, offer.outcome].join(' ');
  if (SAAS.test(text)) return 'b2b-saas';
  if (FREELANCE.test(text)) return 'b2b-freelancer';
  if (LOCAL.test(text)) return 'b2b-agency-local';
  if (goal === 'signed_proposal') return 'b2b-freelancer';
  return 'b2b-other';
}

type Turn = { question?: string; done: boolean; offer?: OfferSummary };

const turn = (ctx: WizardCtx, answer?: string) =>
  ctx.action.run<{ answer?: string }, Turn>('offer.interview.next', answer === undefined ? {} : { answer });

/** Stores the profile once a final offer exists and both fixed answers are in. */
async function settle(ctx: WizardCtx): Promise<boolean> {
  const state = await ctx.state();
  const goal = state.interview?.goal;
  if (!state.interview?.arrival || !goal) return false;
  const offer = await latestOffer(ctx.action.tx);
  if (!offer) return false;
  const profile = deriveProfile(offer.summary, goal);
  if (state.profile !== profile || state.offerId !== offer.id) await ctx.patch({ profile, offerId: offer.id });
  return true;
}

/** `offer.save` stored a final offer: the interview step must not ask for it again. */
export async function noteSavedOffer(ctx: WizardCtx, offer: { id: string; summary: OfferSummary }): Promise<void> {
  const goal = (await ctx.state()).interview?.goal ?? 'reply';
  await ctx.patch({ offerId: offer.id, savedOfferId: offer.id, profile: deriveProfile(offer.summary, goal) });
}

async function aiMode(ctx: WizardCtx): Promise<'ai' | 'fixed'> {
  return (await aiStatus(ctx)).configured ? 'ai' : 'fixed';
}

export const interviewStep: WizardStep = {
  id: 'interview',
  canSkip: false,
  async isComplete(ctx) {
    const state = await ctx.state();
    if (!state.profile || !state.offerId) return false;
    const answered = Boolean(state.interview?.arrival && state.interview.goal);
    if (!answered && state.savedOfferId !== state.offerId) return false;
    const offer = await latestOffer(ctx.action.tx);
    return offer?.id === state.offerId;
  },
  async view(ctx) {
    const state = await ctx.state();
    const arrival = state.interview?.arrival;
    const goal = state.interview?.goal;
    const complete = await interviewStep.isComplete(ctx);
    if (!complete && (!arrival || !goal)) {
      return {
        title: 'How do buyers arrive, and what do you want them to do?',
        instructions:
          'Choose how your buyers usually reach you (arrival: inbound, existing_contacts or new_prospecting) and ' +
          'the first result you want (goal: booked_call, signed_proposal or reply).',
        inputSchema: FIXED_SCHEMA,
        options: [
          ...Arrival.options.map((id) => ({ id, label: ARRIVAL_LABELS[id], description: 'arrival' })),
          ...Goal.options.map((id) => ({ id, label: GOAL_LABELS[id], description: 'goal' })),
        ],
        status: 'needs_input',
        summary: { arrival: arrival ?? null, goal: goal ?? null },
      };
    }
    if (complete || (await settle(ctx))) {
      const offer = await latestOffer(ctx.action.tx);
      const s = await ctx.state();
      return {
        title: 'Offer and audience interview',
        instructions: 'The interview is complete. Submit { arrival, goal } again to change those answers.',
        inputSchema: FIXED_SCHEMA,
        status: 'complete',
        summary: { arrival: arrival ?? null, goal: goal ?? null, profile: s.profile, offer: offer?.summary ?? null },
      };
    }
    const mode = await aiMode(ctx);
    const t = await turn(ctx);
    return {
      title: 'Offer and audience interview',
      instructions: t.question ?? 'Continue the interview.',
      inputSchema: ANSWER_SCHEMA,
      status: 'needs_input',
      summary: { arrival, goal, mode, question: t.question ?? null },
    };
  },
  async submit(ctx, input) {
    const v = parseStepInput('interview', InterviewInput, input);
    if (v.arrival !== undefined || v.goal !== undefined) {
      const prev = (await ctx.state()).interview ?? {};
      await ctx.patch({
        interview: { ...prev, ...(v.arrival ? { arrival: v.arrival } : {}), ...(v.goal ? { goal: v.goal } : {}) },
      });
    }
    if (v.answer !== undefined && !(await interviewStep.isComplete(ctx))) {
      await turn(ctx, v.answer);
    }
    await settle(ctx);
  },
};
