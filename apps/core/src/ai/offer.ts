// Offer interview: at most 8 questions, ending in an `OfferSummary` that drafts are
// grounded in. Without an AI key a fixed 6-question form produces the same shape.
import { randomUUID } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { loadPrompt, runAi, workspaceModel, type CommitUsage } from './service.js';
import { currentWorkspaceId } from '../usage/ledger.js';

export const MAX_QUESTIONS = 8;

export const OfferSummarySchema = z.object({
  whoWeHelp: z.string().min(1).max(2000),
  problem: z.string().min(1).max(2000),
  outcome: z.string().min(1).max(2000),
  proof: z.array(z.string().min(1).max(1000)).max(20),
  offer: z.string().min(1).max(2000),
  callToAction: z.string().min(1).max(1000),
  tone: z.string().min(1).max(500),
  exclusions: z.array(z.string().min(1).max(1000)).max(20),
});
export type OfferSummary = z.infer<typeof OfferSummarySchema>;

export interface InterviewStep {
  question?: string;
  done: boolean;
  offer?: OfferSummary;
}

type Answer = { question: string; answer: string | null };

/** The fixed form used when no AI key is configured. */
export const FIXED_QUESTIONS: { key: keyof OfferSummary; question: string }[] = [
  { key: 'whoWeHelp', question: 'Who do you help? Describe the companies and the roles you sell to.' },
  { key: 'problem', question: 'What problem do they have that you solve?' },
  { key: 'outcome', question: 'What outcome do they get from working with you?' },
  { key: 'proof', question: 'What proof can we mention? List customers, numbers or results, one per line (or "none").' },
  { key: 'offer', question: 'What exactly are you offering?' },
  { key: 'callToAction', question: 'What is the one next step a reader should take (for example a 15-minute call)?' },
];
export const DEFAULT_TONE = 'clear, friendly and brief';

/** What `offer.save` puts in a field the caller left out. None of it claims a customer, a number or a result. */
const SAVE_DEFAULTS = {
  outcome: 'to see whether this can help you',
  proof: [] as string[],
  callToAction: 'Reply if a short call would be useful',
  tone: DEFAULT_TONE,
  exclusions: [] as string[],
};

export type OfferSaveFields = { what: string; whoFor: string; problem: string } & {
  [K in keyof typeof SAVE_DEFAULTS]?: OfferSummary[K] | undefined;
};

/** Stores a final offer without a model. It is the newest one, so it replaces any earlier offer. */
export async function saveOffer(tx: Tx, input: OfferSaveFields): Promise<{ id: string; offer: OfferSummary; guesses: string[] }> {
  const { what, whoFor, problem, ...rest } = input;
  const given = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  const offer = OfferSummarySchema.parse({ ...SAVE_DEFAULTS, ...given, whoWeHelp: whoFor, problem, offer: what });
  const guesses = Object.keys(SAVE_DEFAULTS).filter((k) => !Object.hasOwn(given, k));
  const workspaceId = await currentWorkspaceId(tx);
  const [row] = await tx.insert(schema.offer).values({ workspaceId, status: 'final', answers: [], summary: offer }).returning({ id: schema.offer.id });
  if (!row) throw new ZtrError('conflict', 'could not save the offer');
  return { id: row.id, offer, guesses };
}

const list = (s: string): string[] =>
  s
    .split(/\r?\n|;/)
    .map((x) => x.replace(/^\s*[-*•]\s*/, '').trim())
    .filter((x) => x.length > 0 && !/^(none|n\/a|-)$/i.test(x));

function fixedSummary(answers: Answer[]): OfferSummary {
  const by = (k: keyof OfferSummary) => answers[FIXED_QUESTIONS.findIndex((q) => q.key === k)]?.answer?.trim() ?? '';
  return {
    whoWeHelp: by('whoWeHelp'),
    problem: by('problem'),
    outcome: by('outcome'),
    proof: list(by('proof')),
    offer: by('offer'),
    callToAction: by('callToAction'),
    tone: DEFAULT_TONE,
    exclusions: [],
  };
}

const NextSchema = z.object({
  question: z.string().min(1).max(500).nullable(),
  summary: OfferSummarySchema.nullable(),
});

type OfferRow = typeof schema.offer.$inferSelect;

async function currentDraft(tx: Tx): Promise<OfferRow | null> {
  const [row] = await tx.select().from(schema.offer).orderBy(desc(schema.offer.createdAt)).limit(1);
  return row && row.status === 'draft' ? row : null;
}

/** The latest completed offer, or `null`. */
export async function latestOffer(tx: Tx): Promise<{ id: string; summary: OfferSummary } | null> {
  const [row] = await tx
    .select({ id: schema.offer.id, summary: schema.offer.summary })
    .from(schema.offer)
    .where(eq(schema.offer.status, 'final'))
    .orderBy(desc(schema.offer.updatedAt))
    .limit(1);
  const parsed = row ? OfferSummarySchema.safeParse(row.summary) : null;
  return row && parsed?.success ? { id: row.id, summary: parsed.data } : null;
}

const transcript = (answers: Answer[]) =>
  answers
    .filter((a) => a.answer !== null)
    .map((a, n) => `Q${n + 1}: ${a.question}\nA${n + 1}: ${a.answer}`)
    .join('\n\n');

/**
 * One interview turn. With `answer`, it answers the pending question; without it, it returns the
 * pending question (or starts a new interview). A finished interview stores the summary as `final`.
 */
export async function interviewNext(tx: Tx, input: { answer?: string }, commit?: CommitUsage): Promise<InterviewStep> {
  // The model bills whatever happens to the caller's transaction: reserve and record on a committed connection.
  const usage = commit ? { commitUsage: commit } : {};
  const workspaceId = await currentWorkspaceId(tx);
  let row = await currentDraft(tx);
  if (!row) {
    if (input.answer !== undefined) throw new ZtrError('conflict', 'no interview is in progress; call without an answer to start one');
    [row = null] = await tx.insert(schema.offer).values({ workspaceId, status: 'draft', answers: [] }).returning();
    if (!row) throw new ZtrError('conflict', 'could not start the interview');
  }
  const answers: Answer[] = [...((row.answers as Answer[] | null) ?? [])];
  const pending = answers.length > 0 && answers[answers.length - 1]!.answer === null ? answers[answers.length - 1]! : null;

  if (input.answer === undefined && pending) return { question: pending.question, done: false };
  if (input.answer !== undefined) {
    if (!pending) throw new ZtrError('conflict', 'there is no question waiting for an answer');
    pending.answer = input.answer.trim();
  }

  const resolved = await workspaceModel(tx);
  let next: { question: string } | { summary: OfferSummary };
  if (!resolved) {
    // Fixed form: ask the fixed questions in order, then summarise without a model.
    const asked = answers.length;
    next = asked < FIXED_QUESTIONS.length ? { question: FIXED_QUESTIONS[asked]!.question } : { summary: fixedSummary(answers) };
  } else {
    const asked = answers.length;
    const mustFinish = asked >= MAX_QUESTIONS;
    const trusted = [
      `Questions asked so far: ${asked} of at most ${MAX_QUESTIONS}.`,
      mustFinish ? 'You must finish now: return the summary.' : '',
      asked > 0 ? `Interview so far:\n\n${transcript(answers)}` : 'The interview has not started: ask the first question.',
    ]
      .filter(Boolean)
      .join('\n\n');
    const runId = randomUUID();
    if (mustFinish) {
      const summary = await runAi(tx, { task: 'offer.summary', system: loadPrompt('offer'), trusted, schema: OfferSummarySchema, runId, ...usage }, resolved);
      next = { summary };
    } else {
      const out = await runAi(tx, { task: 'offer.interview', system: loadPrompt('offer'), trusted, schema: NextSchema, runId, ...usage }, resolved);
      if (out.summary) next = { summary: out.summary };
      else if (out.question) next = { question: out.question };
      else {
        const summary = await runAi(
          tx,
          { task: 'offer.summary', system: loadPrompt('offer'), trusted: `${trusted}\n\nYou must finish now: return the summary.`, schema: OfferSummarySchema, runId, ...usage },
          resolved,
        );
        next = { summary };
      }
    }
  }

  if ('question' in next) {
    answers.push({ question: next.question, answer: null });
    await tx.update(schema.offer).set({ answers }).where(eq(schema.offer.id, row.id));
    return { question: next.question, done: false };
  }
  const summary = OfferSummarySchema.parse(next.summary);
  await tx.update(schema.offer).set({ answers, summary, status: 'final' }).where(eq(schema.offer.id, row.id));
  return { done: true, offer: summary };
}
