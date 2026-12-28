import { generateText, Output, type LanguageModel } from 'ai';
import { z } from 'zod';
import { ZtrError } from '@ztr/sdk';
import { untrusted as wrapUntrusted, UNTRUSTED_SYSTEM_SUFFIX } from './untrusted.js';
import { AI_ATTEMPTS, MAX_OUTPUT_TOKENS, costMicros, estimateTokens } from './pricing.js';

/** Longest a single model call may take before it is aborted. */
export const MODEL_CALL_TIMEOUT_MS = 60_000;

export type UsageRecord = { inputTokens: number; outputTokens: number; costMicros: number; task: string; model: string };

/** Money held for one attempt; settled once with the attempt's usage. */
export type AiHold = { micros: number; settle(u: UsageRecord): Promise<void> };

export type RunHooks = {
  checkBudget(estimateMicros: number): Promise<void>;
  /** Records an attempt's usage when no `reserve` hook is given. */
  record(u: UsageRecord): Promise<void>;
  /**
   * Optional: reserves money before each attempt (retries included) and returns the hold. Throws
   * (for example `budget_exceeded`) to refuse the attempt before any network call. Every attempt
   * is then settled through its hold, never through `record`: with the reported usage, or at the
   * held amount when the model reports none or the call fails (never zero).
   */
  reserve?(estimateMicros: number): Promise<AiHold>;
};

/**
 * Input for runStructured. Deliberately has no `tools`, `stopWhen` or provider-tool fields:
 * models that read untrusted text can only return a schema-checked object.
 */
export type RunStructuredInput<T> = {
  model: LanguageModel;
  task: string;
  system: string;
  trusted: string;
  untrusted?: { label: string; text: string }[];
  /**
   * Every object in it names its fields. Claude answers an open one (`z.record`, `z.any`) with `{}`, and
   * nothing reports it. No field is optional (write `.nullable()`): OpenAI's strict form requires them all.
   */
  schema: z.ZodType<T>;
  /** The provider's id in `AI_VENDORS`, for its own price; without it the first provider that lists the model counts. */
  vendor?: string;
  /** Longest answer, `MAX_OUTPUT_TOKENS` when left out. A smaller number than `MIN_OUTPUT_TOKENS` is raised to that. */
  maxOutputTokens?: number;
  hooks: RunHooks;
};

/**
 * No call asks for fewer output tokens, however short its answer is: many models think first and count that as
 * output, so a small limit is used up before the answer begins.
 */
const MIN_OUTPUT_TOKENS = 2048;

function modelIdOf(model: LanguageModel): string {
  return typeof model === 'string' ? model : model.modelId;
}

/**
 * The form of the answer in words, for the providers behind `openai_compatible`. The SDK only tells them to answer
 * in JSON and leaves the schema out, because not all of them take one: without this they guess the names of the
 * fields. Anthropic and OpenAI get the schema itself, so for them this is empty.
 */
function formOfAnswer(model: LanguageModel, schema: z.ZodType): string {
  if (typeof model === 'string' || !model.provider.startsWith('openai_compatible')) return '';
  return `Answer with a single JSON object and nothing else, one that fits this JSON schema:\n${JSON.stringify(z.toJSONSchema(schema, { io: 'input' }))}\n\n`;
}

function isOutputError(e: unknown): boolean {
  const name = (e as { name?: unknown } | null)?.name;
  return (
    typeof name === 'string' &&
    (name === 'AI_NoObjectGeneratedError' || name === 'AI_NoOutputGeneratedError' || name === 'AI_TypeValidationError' || name === 'AI_JSONParseError')
  );
}

function usageOf(u: unknown): { inputTokens: number; outputTokens: number } {
  const v = (u ?? {}) as { inputTokens?: number; outputTokens?: number };
  return { inputTokens: v.inputTokens ?? 0, outputTokens: v.outputTokens ?? 0 };
}

/** Why an answer that ended this way is not a whole answer, or null. */
function unfinished(finishReason: unknown): string | null {
  if (finishReason === 'length') return 'the answer was cut off, because the model used all its output tokens';
  if (finishReason === 'content-filter') return 'the model refused to answer';
  return null;
}

type Attempt<T> = { usage: unknown } & ({ answer: T } | { problem: string });

/** One call. Throws when the call itself fails; an answer that cannot be used comes back as a `problem` with its usage. */
async function callOnce<T>(i: RunStructuredInput<T>, prompt: { system: string; prompt: string; maxOutputTokens: number }): Promise<Attempt<T>> {
  let usage: unknown;
  try {
    // Only these options are ever passed: no tools, no stopWhen, no provider-executed tools.
    const res = await generateText({
      model: i.model,
      ...prompt,
      // A silent endpoint never holds the caller (and its transaction) for long.
      abortSignal: AbortSignal.timeout(MODEL_CALL_TIMEOUT_MS),
      output: Output.object({ schema: i.schema }),
      // Left to itself the SDK forces a tool call for a Claude model it does not know, and the models that always
      // think refuse that. Other providers ignore this.
      providerOptions: { anthropic: { structuredOutputMode: 'outputFormat' } },
    });
    usage = res.usage;
    const problem = unfinished(res.finishReason);
    return problem ? { usage, problem } : { usage, answer: res.output as T };
  } catch (e) {
    if (!isOutputError(e)) throw e;
    const err = e as Error & { usage?: unknown; finishReason?: unknown };
    return { usage: usage ?? err.usage, problem: unfinished(err.finishReason) ?? err.message };
  }
}

export async function runStructured<T>(i: RunStructuredInput<T>): Promise<T> {
  const system = `${i.system}\n\n${formOfAnswer(i.model, i.schema)}${UNTRUSTED_SYSTEM_SUFFIX}`;
  const blocks = (i.untrusted ?? []).map((u) => wrapUntrusted(u.label, u.text));
  const prompt = [i.trusted, ...blocks].join('\n\n');
  const maxOutputTokens = Math.max(MIN_OUTPUT_TOKENS, i.maxOutputTokens ?? MAX_OUTPUT_TOKENS);
  const modelId = modelIdOf(i.model);
  const estimate = costMicros(modelId, estimateTokens(system + prompt), maxOutputTokens, i.vendor);

  let problem: string | undefined;
  for (let attempt = 0; attempt < AI_ATTEMPTS; attempt++) {
    await i.hooks.checkBudget(estimate);
    const hold = i.hooks.reserve ? await i.hooks.reserve(estimate) : null;
    const fallback = hold ? hold.micros : estimate;
    let got: Attempt<T>;
    try {
      got = await callOnce(i, { system, prompt, maxOutputTokens });
    } catch (e) {
      // The vendor may have billed a call that failed: a hold is settled at its amount, never freed.
      if (hold) await record(i, modelId, undefined, fallback, hold);
      throw e;
    }
    await record(i, modelId, got.usage, fallback, hold);
    if ('answer' in got) return got.answer;
    problem = got.problem;
  }
  throw new ZtrError('invalid_input', `AI output for ${i.task} did not match the expected schema`, { cause: problem });
}

/** Whether the model reported no token counts, or only zeros, which no real call uses. */
function usageMissing(u: unknown): boolean {
  const { inputTokens, outputTokens } = usageOf(u);
  return inputTokens + outputTokens === 0;
}

/**
 * Records one attempt: through its hold when there is one, else `hooks.record`. Missing usage is
 * counted at `fallback` (the held amount, else the estimate), never zero.
 */
async function record<T>(i: RunStructuredInput<T>, model: string, usage: unknown, fallback: number, hold: AiHold | null): Promise<void> {
  const { inputTokens, outputTokens } = usageOf(usage);
  const cost = usageMissing(usage) ? fallback : costMicros(model, inputTokens, outputTokens, i.vendor);
  const u: UsageRecord = { inputTokens, outputTokens, costMicros: cost, task: i.task, model };
  if (hold) await hold.settle(u);
  else await i.hooks.record(u);
}
