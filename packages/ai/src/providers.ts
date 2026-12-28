import type { LanguageModel } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { ZtrError } from '@ztr/sdk';
import { aiMockEnabled, scriptedModel } from './mock.js';

export type AiConfig = {
  provider: 'anthropic' | 'openai' | 'openai_compatible';
  model: string;
  apiKey: string;
  baseUrl?: string;
};

export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-6';

/**
 * The model for a stored config. With `ZTR_AI_MOCK=1` (end-to-end runs) it is the scripted model
 * and no provider is called; that is refused when NODE_ENV is production.
 */
/** A model call never follows a redirect (an AI address cannot bounce the key or the data elsewhere). */
const noRedirectFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error' });

export function resolveModel(cfg: AiConfig, env: Record<string, string | undefined> = process.env): LanguageModel {
  if (!cfg.apiKey) throw new ZtrError('tool_inactive', 'AI key not configured');
  if (aiMockEnabled(env)) return scriptedModel();
  const model = cfg.model?.trim();
  switch (cfg.provider) {
    case 'anthropic':
      return createAnthropic({ apiKey: cfg.apiKey, fetch: noRedirectFetch, ...(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {}) })(
        model || DEFAULT_ANTHROPIC_MODEL,
      );
    case 'openai':
      if (!model) throw new ZtrError('invalid_input', 'AI model must be named for provider openai');
      return createOpenAI({ apiKey: cfg.apiKey, fetch: noRedirectFetch, ...(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {}) })(model);
    case 'openai_compatible':
      if (!model) throw new ZtrError('invalid_input', 'AI model must be named for provider openai_compatible');
      if (!cfg.baseUrl) throw new ZtrError('invalid_input', 'AI base URL required for provider openai_compatible');
      return createOpenAICompatible({ name: 'openai_compatible', apiKey: cfg.apiKey, baseURL: cfg.baseUrl, fetch: noRedirectFetch })(model);
    default:
      throw new ZtrError('invalid_input', 'Unknown AI provider');
  }
}
