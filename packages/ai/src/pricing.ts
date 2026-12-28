/**
 * Prices in USD per million tokens. One dollar per million tokens is one micro-dollar per token, so
 * a cost in micro-dollars is tokens × price.
 */
export type Price = { inputPerMTok: number; outputPerMTok: number };

/** The cautious price, for a model whose real price is not known here: an unknown model is never counted as free. */
export const DEFAULT_PRICE: Price = { inputPerMTok: 3, outputPerMTok: 15 };

const usd = (inputPerMTok: number, outputPerMTok: number): Price => ({ inputPerMTok, outputPerMTok });

/**
 * By provider (the ids of `AI_VENDORS`), then by model. The page each price was read from, and when,
 * stands beside the provider in vendors.ts: change both together. Several providers charge more for
 * very long prompts (the shortest such limit is 100,000 tokens); ours stay far below, so the normal
 * price is written here.
 */
export const PRICES: Record<string, Record<string, Price>> = {
  anthropic: {
    'claude-sonnet-5-6': usd(2, 10),
    'claude-opus-5-6': usd(4, 20),
    'claude-fable-5-2': usd(8, 40),
    // Up to 100,000 tokens in the prompt; 0.50 and 2.50 above that.
    'claude-haiku-5-5': usd(0.1, 0.5),
    // No longer offered. Workspaces that chose one keep its name, so it keeps its price.
    'claude-sonnet-5-5': usd(2, 10),
    'claude-opus-5-5': usd(4, 20),
  },
  openai: {
    'gpt-6.2-sol': usd(2, 10),
    'gpt-6.3-astra': usd(8, 40),
    'gpt-6.1-terra': usd(1, 5),
    'gpt-6-luna': usd(0.1, 0.5),
  },
  google: {
    'gemini-helium': usd(1.5, 7.5),
    'gemini-4-carbon': usd(4, 20),
    'gemini-4-neon': usd(3, 15),
    'gemini-3.5-flash-lite': usd(0.3, 2.5),
  },
  // The price of its busy hours, which is twice the price of the other hours.
  deepseek: {
    'deepseek-flash': usd(0.3, 1.2),
    'deepseek-v4-pro': usd(1.32, 3.96),
  },
  xai: {
    'grok-4.7': usd(2, 6),
    'grok-4.3': usd(1.25, 2.5),
  },
  mistral: {
    'mistral-large-latest': usd(0.7, 2.1),
    'mistral-small-latest': usd(0.15, 0.6),
  },
  groq: {
    'openai/gpt-oss-120b': usd(0.33, 0.71),
    'openai/gpt-oss-20b': usd(0.17, 0.36),
  },
  // OpenRouter passes a call on to one of several providers, each with its own price.
  openrouter: {
    'openrouter/auto': DEFAULT_PRICE,
    'anthropic/claude-sonnet-5.6': DEFAULT_PRICE,
    'openai/gpt-6.2-sol': DEFAULT_PRICE,
    'deepseek/deepseek-v4.1-flash-1214': DEFAULT_PRICE,
    'moonshotai/kimi-k3.1-pro': DEFAULT_PRICE,
    'z-ai/glm-5.4': DEFAULT_PRICE,
    'qwen/qwen4-max': DEFAULT_PRICE,
  },
  together: {
    'deepseek-ai/DeepSeek-V4.1-Flash-1214': usd(0.24, 0.96),
    'moonshotai/Kimi-K3.1-Pro': usd(2, 10),
    'zai-org/GLM-5.3': usd(1.26, 3.96),
  },
};

/** Providers whose price depends on the route a call takes: what is written down for them is an estimate. */
const PRICE_BY_ROUTE = new Set(['openrouter']);

/** The names come from people and saved rows, so only the table's own entries count ("constructor" is not a model). */
function listedPrice(vendor: string, model: string): Price | undefined {
  const models = Object.hasOwn(PRICES, vendor) ? PRICES[vendor]! : {};
  return Object.hasOwn(models, model) ? models[model] : undefined;
}

/**
 * What a model costs, and whether that is an estimate. Without a vendor (rows saved before vendors
 * existed) the first vendor that lists the name counts. A model that is not listed for its vendor gets
 * the cautious price, or the price known under the same name when that is higher: a dear model behind
 * an address of one's own is not counted too low.
 */
export function priceFor(vendor: string | undefined, model: string): { price: Price; estimated: boolean } {
  const lister = vendor ?? Object.keys(PRICES).find((v) => listedPrice(v, model));
  const listed = lister === undefined ? undefined : listedPrice(lister, model);
  if (listed) return { price: listed, estimated: PRICE_BY_ROUTE.has(lister!) };
  const sameName = Object.keys(PRICES).flatMap((v) => listedPrice(v, model) ?? []);
  return {
    price: usd(
      Math.max(DEFAULT_PRICE.inputPerMTok, ...sameName.map((p) => p.inputPerMTok)),
      Math.max(DEFAULT_PRICE.outputPerMTok, ...sameName.map((p) => p.outputPerMTok)),
    ),
    estimated: true,
  };
}

export function costMicros(model: string, inputTokens: number, outputTokens: number, vendor?: string): number {
  const { price } = priceFor(vendor, model);
  return Math.ceil(inputTokens * price.inputPerMTok + outputTokens * price.outputPerMTok);
}

/** Longest answer a model may write in one call, in tokens. */
export const MAX_OUTPUT_TOKENS = 8192;

/** Calls one AI step may make: the first, and one more when the answer does not fit the expected form. */
export const AI_ATTEMPTS = 2;

/** The longest prompt a step is counted with, in tokens. */
const STEP_INPUT_TOKENS = 20_000;

/** The most one AI step can cost with this model: every attempt with a long prompt and the longest answer. */
export function aiStepMaxMicros(vendor: string | undefined, model: string): number {
  return AI_ATTEMPTS * costMicros(model, STEP_INPUT_TOKENS, MAX_OUTPUT_TOKENS, vendor);
}

/** Rough token estimate (≈4 characters per token) used for the pre-call budget check. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
