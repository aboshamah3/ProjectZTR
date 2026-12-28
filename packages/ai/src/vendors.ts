// The AI providers a person can pick by name. Each one maps to a wire protocol (`AiConfig.provider`)
// and, for the ones that speak the OpenAI format, a fixed base URL, so nobody has to know what
// "OpenAI-compatible" means or look up an address. The model list is read live from the provider
// with the person's key (`listVendorModels`); `models` is only the fallback and the default.
import { ZtrError } from '@ztr/sdk';
import type { AiConfig } from './providers.js';
import { aiMockEnabled } from './mock.js';

export interface AiVendor {
  id: string;
  name: string;
  protocol: AiConfig['provider'];
  /** Fixed API address; absent for Anthropic and OpenAI (the SDK default) and for `custom`. */
  baseUrl?: string;
  /** The person types the address (a local or self-hosted server). */
  asksBaseUrl?: boolean;
  /** False for a local server that takes no key. */
  needsKey: boolean;
  /** Where a person creates the key. */
  keyUrl?: string;
  /**
   * Suggested models, the default first. Shown when the live list cannot be read. Each one has a price
   * in pricing.ts; the comment beside it names the page where names and prices were read, and when.
   */
  models: string[];
}

export const AI_VENDORS: readonly AiVendor[] = [
  {
    id: 'anthropic',
    name: 'Anthropic (Claude)',
    protocol: 'anthropic',
    needsKey: true,
    keyUrl: 'https://console.anthropic.com/settings/keys',
    // https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-25
    models: ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-fable-5-2', 'claude-haiku-5-5'],
  },
  {
    id: 'openai',
    name: 'OpenAI (GPT)',
    protocol: 'openai',
    needsKey: true,
    keyUrl: 'https://platform.openai.com/api-keys',
    // https://developers.openai.com/api/docs/pricing, read 2026-12-25
    models: ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.1-terra', 'gpt-6-luna'],
  },
  {
    id: 'google',
    name: 'Google (Gemini)',
    protocol: 'openai_compatible',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    needsKey: true,
    keyUrl: 'https://aistudio.google.com/apikey',
    // https://aistudio.google.com/docs/pricing, read 2026-12-25
    models: ['gemini-helium', 'gemini-4-carbon', 'gemini-4-neon', 'gemini-3.5-flash-lite'],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    needsKey: true,
    keyUrl: 'https://platform.deepseek.com/api_keys',
    // https://api-docs.deepseek.com/quick_start/pricing, read 2026-12-25
    models: ['deepseek-flash', 'deepseek-v4-pro'],
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.x.ai/v1',
    needsKey: true,
    keyUrl: 'https://console.x.ai',
    // https://docs.grok.com/docs/models, read 2026-12-25
    models: ['grok-4.7', 'grok-4.3'],
  },
  {
    id: 'mistral',
    name: 'Mistral',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.mistral.ai/v1',
    needsKey: true,
    keyUrl: 'https://console.mistral.ai/api-keys',
    // Names: https://docs.mistral.ai/inference/model-selection, prices: https://docs.mistral.ai/inference/pricing,
    // read 2026-12-25. They stand for Large 4 and Small 4 today and move on with Mistral: check the prices when they do.
    models: ['mistral-large-latest', 'mistral-small-latest'],
  },
  {
    id: 'groq',
    name: 'Groq',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    needsKey: true,
    keyUrl: 'https://console.groq.com/keys',
    // https://console.groq.com/docs/models, read 2026-12-25
    models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter (many models, one key)',
    protocol: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    needsKey: true,
    keyUrl: 'https://openrouter.ai/keys',
    // Names: https://openrouter.ai/api/v1/models, read 2026-12-25. The price depends on the route, so pricing.ts
    // has the cautious one.
    models: [
      'openrouter/auto',
      'anthropic/claude-sonnet-5.6',
      'openai/gpt-6.2-sol',
      'deepseek/deepseek-v4.1-flash-1214',
      'moonshotai/kimi-k3.1-pro',
      'z-ai/glm-5.4',
      'qwen/qwen4-max',
    ],
  },
  {
    id: 'together',
    name: 'Together AI',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.together.xyz/v1',
    needsKey: true,
    keyUrl: 'https://api.together.ai/settings/api-keys',
    // https://docs.together.ai/docs/serverless-models, read 2026-12-25
    models: ['deepseek-ai/DeepSeek-V4.1-Flash-1214', 'moonshotai/Kimi-K3.1-Pro', 'zai-org/GLM-5.3'],
  },
  {
    id: 'ollama',
    name: 'Ollama (runs on your own machine)',
    protocol: 'openai_compatible',
    baseUrl: 'http://host.docker.internal:11434/v1',
    asksBaseUrl: true,
    needsKey: false,
    models: [],
  },
  {
    id: 'custom',
    name: 'Another provider',
    protocol: 'openai_compatible',
    asksBaseUrl: true,
    needsKey: true,
    models: [],
  },
];

export const AI_VENDOR_IDS = AI_VENDORS.map((v) => v.id) as [string, ...string[]];

/** The value stored as the key of a provider that takes none (the SDKs refuse an empty key). */
export const NO_KEY = 'no-key';

export function aiVendor(id: string): AiVendor | undefined {
  return AI_VENDORS.find((v) => v.id === id);
}

const trimUrl = (u: string) => u.trim().replace(/\/+$/, '');

/**
 * The vendor of a stored config. Rows saved before vendors existed carry only the protocol and
 * maybe a base URL: the base URL names the vendor, else it is `custom`.
 */
export function vendorOf(meta: { provider: string; vendor?: string | undefined; baseUrl?: string | undefined }): AiVendor {
  const named = meta.vendor ? aiVendor(meta.vendor) : undefined;
  if (named) return named;
  if (meta.provider === 'anthropic') return aiVendor('anthropic')!;
  if (meta.provider === 'openai' && !meta.baseUrl) return aiVendor('openai')!;
  const byUrl = meta.baseUrl ? AI_VENDORS.find((v) => v.baseUrl && trimUrl(v.baseUrl) === trimUrl(meta.baseUrl!)) : undefined;
  return byUrl ?? aiVendor('custom')!;
}

export interface ResolvedAi {
  vendor: AiVendor;
  provider: AiConfig['provider'];
  model: string;
  baseUrl?: string;
}

/**
 * Turns what a person (or an assistant) chose into what is stored: `provider` is a vendor id, or
 * one of the older protocol names (`openai_compatible` is `custom`). The model defaults to the
 * vendor's first suggestion; a vendor without one needs it named.
 */
export function resolveAiChoice(i: { provider: string; model?: string | undefined; baseUrl?: string | undefined }): ResolvedAi {
  const vendor = aiVendor(i.provider === 'openai_compatible' ? 'custom' : i.provider);
  if (!vendor) {
    throw new ZtrError('invalid_input', `unknown AI provider "${i.provider}"`, { fields: ['provider'], providers: AI_VENDOR_IDS });
  }
  const typed = i.baseUrl?.trim();
  const baseUrl = vendor.asksBaseUrl ? typed || vendor.baseUrl : (vendor.baseUrl ?? (vendor.id === 'custom' ? typed : undefined));
  if (vendor.protocol === 'openai_compatible' && !baseUrl) {
    throw new ZtrError('invalid_input', `the address (base URL) of ${vendor.name} is required`, { fields: ['baseUrl'] });
  }
  const model = i.model?.trim() || vendor.models[0] || '';
  if (!model) throw new ZtrError('invalid_input', `choose a model for ${vendor.name}`, { fields: ['model'] });
  return { vendor, provider: vendor.protocol, model, ...(baseUrl ? { baseUrl: trimUrl(baseUrl) } : {}) };
}

/** Model ids that are not for writing text (embeddings, speech, images, moderation). */
const NOT_CHAT = /embed|whisper|tts|audio|speech|dall-e|image|imagen|veo|moderation|rerank|guard|realtime|transcri|similarity|babbage|davinci|aqa/i;

const MODELS_TIMEOUT_MS = 10_000;
const MAX_MODELS = 300;

/** Suggested models first (in their order), then the rest by name. */
function order(vendor: AiVendor, ids: string[]): string[] {
  const set = new Set(ids);
  const first = vendor.models.filter((m) => set.has(m));
  const rest = ids.filter((m) => !first.includes(m)).sort((a, b) => a.localeCompare(b));
  return [...first, ...rest].slice(0, MAX_MODELS);
}

/** What may follow the short name of a model that the provider lists with its date: 20251001, 2024-08-06, 0709 or 001. */
const DATED = /^-(\d{3,8}|\d{4}-\d{2}-\d{2})$/;

/**
 * Whether the provider no longer has this model. `all` is its complete list. Providers also accept names
 * that they do not list, and calling one of those retired would send a person looking for a fault that is
 * not there, so every doubt answers false.
 */
function isGone(vendor: AiVendor, model: string, all: string[]): boolean {
  // The list of a server of one's own does not have to say what it accepts.
  if (vendor.asksBaseUrl || all.length === 0) return false;
  let name = model.trim().replace(/^models\//, '');
  if (vendor.models.includes(name) || name.endsWith('-latest')) return false;
  if (all.includes(name)) return false;
  // OpenRouter takes a way of routing behind any name ("maker/model:nitro") and lists the name alone.
  if (vendor.id === 'openrouter') name = name.replace(/:[^:/]*$/, '');
  return !all.some((id) => id === name || (id.startsWith(name) && DATED.test(id.slice(name.length))));
}

/**
 * The models this key can use, read from the provider (`GET <base>/models`): the ones that write text,
 * the suggestions first. `invalid_input` when the provider rejects the key, `unavailable` when it cannot
 * be reached or answers something else. With `ZTR_AI_MOCK=1` no provider is called and the suggestions
 * are returned.
 *
 * `savedModel`: the model in use, given only when the key is the one in use too. `savedModelGone` then
 * says whether the provider still has it, by its complete list and not by the part returned here.
 */
export async function listVendorModels(
  i: { vendor: AiVendor; apiKey: string; baseUrl?: string | undefined; savedModel?: string | undefined },
  fetchFn: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env,
): Promise<{ models: string[]; savedModelGone: boolean }> {
  const { vendor } = i;
  if (aiMockEnabled(env)) return { models: [...vendor.models], savedModelGone: false };
  const base =
    vendor.protocol === 'anthropic'
      ? 'https://api.anthropic.com/v1'
      : vendor.protocol === 'openai' && !i.baseUrl
        ? 'https://api.openai.com/v1'
        : (i.baseUrl ?? vendor.baseUrl);
  if (!base) throw new ZtrError('invalid_input', `the address (base URL) of ${vendor.name} is required`, { fields: ['baseUrl'] });
  const headers: Record<string, string> =
    vendor.protocol === 'anthropic'
      ? { 'x-api-key': i.apiKey, 'anthropic-version': '2023-06-01' }
      : { authorization: `Bearer ${i.apiKey}` };
  let res: Response;
  try {
    res = await fetchFn(`${trimUrl(base)}/models${vendor.protocol === 'anthropic' ? '?limit=1000' : ''}`, {
      headers,
      // Never follow a redirect away from the address the owner gave.
      redirect: 'error',
      signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
    });
  } catch {
    throw new ZtrError('unavailable', `${vendor.name} could not be reached`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new ZtrError('invalid_input', `${vendor.name} rejected this key`, { fields: ['apiKey'] });
  }
  if (!res.ok) throw new ZtrError('unavailable', `${vendor.name} answered ${res.status} for its model list`);
  const all = modelIds(await res.json().catch(() => null));
  if (!all) throw new ZtrError('unavailable', `${vendor.name} sent a model list that could not be read`);
  return {
    models: order(vendor, all.filter((id) => !NOT_CHAT.test(id))),
    savedModelGone: i.savedModel !== undefined && isGone(vendor, i.savedModel, all),
  };
}

/** Every model id in a provider's answer, or null when the answer is not a list of models. */
function modelIds(body: unknown): string[] | null {
  const rows = Array.isArray(body) ? body : ((body as { data?: unknown; models?: unknown })?.data ?? (body as { models?: unknown })?.models);
  if (!Array.isArray(rows)) return null;
  const ids = rows
    .map((r) => (typeof r === 'string' ? r : ((r as { id?: unknown; name?: unknown })?.id ?? (r as { name?: unknown })?.name)))
    .filter((x): x is string => typeof x === 'string' && x !== '')
    .map((x) => x.replace(/^models\//, ''));
  return ids.length === 0 && rows.length > 0 ? null : [...new Set(ids)];
}
