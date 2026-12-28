import { z } from 'zod';
import { defineAction, type ActionDef } from '@ztr/sdk';
import type { Db } from '@ztr/db';
import { OfferSummarySchema, interviewNext, saveOffer } from '../ai/offer.js';
import { wizardCtx } from '../wizard/engine.js';
import { noteSavedOffer } from '../wizard/steps/interview.js';

export const OfferInterviewNextInput = z.object({ answer: z.string().trim().min(1).max(5000).optional() });
export const OfferInterviewNextOutput = z.object({
  question: z.string().optional(),
  done: z.boolean(),
  offer: OfferSummarySchema.optional(),
});

const { outcome, proof, callToAction, tone, exclusions } = OfferSummarySchema.shape;
/** `what` becomes the summary's `offer` and `whoFor` its `whoWeHelp`; a field left out gets a safe default. */
export const OfferSaveInput = z
  .object({
    what: z.string().trim().min(1).max(2000),
    whoFor: z.string().trim().min(1).max(2000),
    problem: z.string().trim().min(1).max(2000),
    outcome: outcome.optional(),
    proof: proof.optional(),
    callToAction: callToAction.optional(),
    tone: tone.optional(),
    exclusions: exclusions.optional(),
  })
  .strict();
export const OfferSaveOutput = z.object({
  offer: OfferSummarySchema,
  /** The fields of `offer` the caller left out, filled with a default the person should check. */
  guesses: z.array(z.string()),
});

/** `offer.interview.next` and `offer.save`. */
export function offerActions(deps: { db?: Db } = {}): ActionDef<any, any>[] {
  return [
    defineAction({
      id: 'offer.interview.next',
      version: 1,
      title: 'Offer interview: next question',
      description:
        'Runs the offer interview one turn at a time. Call without an answer to get the current question (or start), then with { answer }. Ends within 8 questions with { done: true, offer } (who we help, problem, outcome, proof, offer, call to action, tone, exclusions). Without an AI key a fixed 6-question form is used.',
      input: OfferInterviewNextInput,
      output: OfferInterviewNextOutput,
      effects: ['write', 'spend'],
      permissions: ['journeys:write'],
      idempotent: false,
      handler: (ctx, input) => interviewNext(ctx.tx, input, deps.db ? { db: deps.db, workspaceId: ctx.workspaceId } : undefined),
    }),
    defineAction({
      id: 'offer.save',
      version: 1,
      title: 'Save the offer',
      description:
        'Saves the whole offer in one call: { what, whoFor, problem } and, when known, { outcome, proof, callToAction, tone, exclusions }. A field left out gets a safe default and is named in guesses: show those to the person. Saving again replaces the offer. Calls no AI and costs nothing.',
      input: OfferSaveInput,
      output: OfferSaveOutput,
      effects: ['write'],
      permissions: ['journeys:write'],
      idempotent: true,
      async handler(ctx, input) {
        const { id, offer, guesses } = await saveOffer(ctx.tx, input);
        await noteSavedOffer(wizardCtx(ctx), { id, summary: offer });
        return { offer, guesses };
      },
    }),
  ];
}
