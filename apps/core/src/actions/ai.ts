import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { schema, type Db } from '@ztr/db';
import { AI_VENDORS, AI_VENDOR_IDS, NO_KEY, listVendorModels, priceFor, resolveAiChoice, vendorOf } from '@ztr/ai';
import { emitEvent } from '../registry/events.js';
import { getCredential, putCredential } from '../credentials/broker.js';
import { acceptSecret } from '../credentials/entry.js';
import { assertAiBaseUrl } from '../ai/base-url.js';
import { AI_CREDENTIAL, aiCredentialRow, runAi, workspaceModel } from '../ai/service.js';

/** How the provider is spoken to (what `ai.status` reports as `provider`). */
const Protocol = z.enum(['anthropic', 'openai', 'openai_compatible']);
/** What a caller picks: a provider from `ai.providers`, or (older callers) a protocol name. */
const ProviderChoice = z.enum(['openai_compatible', ...AI_VENDOR_IDS]);
const Status = z.enum(['valid', 'invalid', 'unchecked']);

export const AiConfigureInput = z.object({
  provider: ProviderChoice,
  model: z.string().trim().max(200).optional(),
  /** Left out: the saved key is kept (same provider only), e.g. to change the model. */
  apiKey: z.string().min(1).max(4096).optional(),
  baseUrl: z.string().url().max(2000).optional(),
});
export const AiConfigureOutput = z.object({ provider: Protocol, vendor: z.string(), vendorName: z.string(), model: z.string(), status: Status });
export const AiStatusInput = z.object({});
export const AiStatusOutput = z.object({
  configured: z.boolean(),
  provider: Protocol.nullable(),
  /** The provider's id in `ai.providers` and its name; null when nothing is configured. */
  vendor: z.string().nullable(),
  vendorName: z.string().nullable(),
  model: z.string().nullable(),
  baseUrl: z.string().nullable(),
  status: Status.nullable(),
  checkedAt: z.date().nullable(),
  /** What the budget counts for the model, in dollars per million tokens; null when nothing is configured. */
  price: z.object({ inputPerMTok: z.number(), outputPerMTok: z.number(), estimated: z.boolean() }).nullable(),
});
export const AiProvidersInput = z.object({});
export const AiProvidersOutput = z.object({
  providers: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      needsKey: z.boolean(),
      /** Where a person creates the key; null when there is no such page. */
      keyUrl: z.string().nullable(),
      /** The caller gives the address (`baseUrl`): a local or self-hosted server. */
      asksBaseUrl: z.boolean(),
      defaultBaseUrl: z.string().nullable(),
      /** Used when no model is named; null when the provider has none (name one from `ai.models`). */
      defaultModel: z.string().nullable(),
      suggestedModels: z.array(z.string()),
    }),
  ),
});
export const AiModelsInput = z.object({
  provider: ProviderChoice,
  /** Left out: the saved key is used (same provider only). */
  apiKey: z.string().min(1).max(4096).optional(),
  baseUrl: z.string().url().max(2000).optional(),
});
export const AiModelsOutput = z.object({
  models: z.array(z.string()),
  /** False: the provider's list could not be read, these are the suggestions. */
  live: z.boolean(),
  /** True only when the list was read with the saved key and the saved model is not in it. */
  savedModelGone: z.boolean(),
});

const CheckSchema = z.object({ ok: z.boolean() });

/**
 * Whether the check says nothing about the key: no connection, no answer in time, a failure on the provider's
 * side (5xx), too many requests (429) or an account without credit (402). Read by shape: the AI SDK that throws these is a dependency of @ztr/ai only.
 */
function keyNotJudged(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  // After its own tries the SDK wraps the last error.
  const e = ((err as { lastError?: unknown }).lastError ?? err) as { name?: unknown; statusCode?: unknown; isRetryable?: unknown };
  if (typeof e.statusCode === 'number') return e.statusCode >= 500 || [402, 408, 429].includes(e.statusCode);
  // Without a status there was no answer: the SDK marks a failed connection as worth another try.
  return e.name === 'TimeoutError' || e.name === 'AbortError' || e.isRetryable === true;
}

/**
 * `ai.providers`, `ai.models`, `ai.configure` and `ai.status`. The two that take a key carry only
 * the `admin` effect (like `credentials.set`), so they never become an approval ticket that would
 * store the key.
 */
export function aiActions(deps: { db?: Db } = {}): ActionDef<any, any>[] {
  /**
   * The key to use: the one given, else the saved one when it was saved for this same provider and address.
   * `savedModel` comes with a saved key only: another key may not have the models this one has.
   */
  async function keyFor(
    ctx: Parameters<ActionDef<any, any>['handler']>[0],
    chosen: ReturnType<typeof resolveAiChoice>,
    given: string | undefined,
  ): Promise<{ apiKey: string; savedModel?: string }> {
    if (given) return { apiKey: given };
    if (!chosen.vendor.needsKey) return { apiKey: NO_KEY };
    const row = await aiCredentialRow(ctx.tx);
    const same = row?.meta && vendorOf(row.meta).id === chosen.vendor.id && (row.meta.baseUrl ?? null) === (chosen.baseUrl ?? null);
    const saved = same ? await getCredential(ctx.tx, AI_CREDENTIAL) : null;
    if (!saved) throw new ZtrError('invalid_input', `the API key of ${chosen.vendor.name} is required`, { fields: ['apiKey'] });
    return { apiKey: saved, ...(row?.meta ? { savedModel: row.meta.model } : {}) };
  }

  const providers = defineAction({
    id: 'ai.providers',
    version: 1,
    title: 'AI providers',
    description:
      'The AI providers ai.configure accepts (Anthropic, OpenAI, Google Gemini, DeepSeek, xAI, Mistral, Groq, OpenRouter, Together, Ollama, or another OpenAI-style API), each with where its key is created and its default model.',
    input: AiProvidersInput,
    output: AiProvidersOutput,
    effects: ['read'],
    permissions: [],
    idempotent: true,
    async handler() {
      return {
        providers: AI_VENDORS.map((v) => ({
          id: v.id,
          name: v.name,
          needsKey: v.needsKey,
          keyUrl: v.keyUrl ?? null,
          asksBaseUrl: v.asksBaseUrl === true,
          defaultBaseUrl: v.baseUrl ?? null,
          defaultModel: v.models[0] ?? null,
          suggestedModels: [...v.models],
        })),
      };
    },
  });

  const models = defineAction({
    id: 'ai.models',
    version: 1,
    title: 'AI models of a provider',
    description:
      'Admin only: the models a key can use, read live from the provider. Without apiKey the saved key is used (same provider). ' +
      'live: false means that the list could not be read and these are suggestions. savedModelGone: true means that the provider no longer has the saved model: ' +
      'the person chooses another one, which ai.configure saves. false says only that nothing is known to be wrong with it. ' +
      'The key is not stored by this action and never returned.',
    input: AiModelsInput,
    output: AiModelsOutput,
    effects: ['admin'],
    permissions: ['credentials:manage'],
    idempotent: false,
    async handler(ctx, input) {
      await acceptSecret(ctx, input.apiKey);
      // Only the address matters here: a model is what the caller is about to choose.
      const chosen = resolveAiChoice({ provider: input.provider, model: 'unset', baseUrl: input.baseUrl });
      if (chosen.baseUrl) await assertAiBaseUrl(chosen.baseUrl);
      const key = await keyFor(ctx, chosen, input.apiKey);
      try {
        return { ...(await listVendorModels({ vendor: chosen.vendor, baseUrl: chosen.baseUrl, ...key })), live: true };
      } catch (err) {
        if (err instanceof ZtrError && err.code === 'invalid_input') throw err;
        return { models: [...chosen.vendor.models], live: false, savedModelGone: false };
      }
    },
  });

  const configure = defineAction({
    id: 'ai.configure',
    version: 1,
    title: 'Configure AI',
    description:
      'Admin only: saves the AI provider (an id from ai.providers), its model and its key as credential ai.default, then checks them with one short question to the model. ' +
      'Without a model the provider\'s default is used; without apiKey the saved key is kept (same provider). The key is stored encrypted and never returned.',
    input: AiConfigureInput,
    output: AiConfigureOutput,
    effects: ['admin'],
    permissions: ['credentials:manage'],
    idempotent: false,
    async handler(ctx, input) {
      await acceptSecret(ctx, input.apiKey);
      const chosen = resolveAiChoice(input);
      if (chosen.baseUrl) await assertAiBaseUrl(chosen.baseUrl);
      const { apiKey } = await keyFor(ctx, chosen, input.apiKey);
      const meta = { provider: chosen.provider, vendor: chosen.vendor.id, model: chosen.model, ...(chosen.baseUrl ? { baseUrl: chosen.baseUrl } : {}) };
      await putCredential(ctx.tx, { name: AI_CREDENTIAL, kind: 'ai', value: apiKey, meta });

      // Any answer from the provider proves that the key works, also one that cannot be used (`invalid_input`).
      let status: 'valid' | 'invalid' | 'unchecked';
      try {
        const resolved = await workspaceModel(ctx.tx);
        await runAi(
          ctx.tx,
          {
            task: 'ai.check',
            system: 'Reply with this JSON and nothing else: {"ok":true}',
            trusted: 'ping',
            schema: CheckSchema,
            runId: randomUUID(),
            // A model that thinks first counts its thinking as output too, and some refuse a small limit.
            maxOutputTokens: 2048,
            ...(deps.db ? { commitUsage: { db: deps.db, workspaceId: ctx.workspaceId } } : {}),
          },
          resolved,
        );
        status = 'valid';
      } catch (err) {
        const code = err instanceof ZtrError ? err.code : null;
        // The budget says no in two ways: before the call, and when the money for it is set aside.
        const noBudget = code === 'quota_exhausted' || code === 'budget_exceeded';
        status = code === 'invalid_input' ? 'valid' : noBudget || keyNotJudged(err) ? 'unchecked' : 'invalid';
      }
      const t = schema.credential;
      await ctx.tx
        .update(t)
        .set({ status, checkedAt: status === 'unchecked' ? null : ctx.now() })
        .where(eq(t.name, AI_CREDENTIAL));
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'ai.configured',
        actor: ctx.principal.id,
        entityType: 'credential',
        entityId: AI_CREDENTIAL,
        payload: { provider: chosen.provider, vendor: chosen.vendor.id, model: chosen.model, status, via: ctx.principal.via },
      });
      return { provider: chosen.provider, vendor: chosen.vendor.id, vendorName: chosen.vendor.name, model: chosen.model, status };
    },
  });

  const status = defineAction({
    id: 'ai.status',
    version: 1,
    title: 'AI status',
    description:
      'Whether an AI key is configured, with provider, model, the result of the last check and the price per million tokens the budget counts with (estimated: the real price of this model is not known here). Never returns the key.',
    input: AiStatusInput,
    output: AiStatusOutput,
    effects: ['read'],
    permissions: [],
    idempotent: true,
    async handler(ctx) {
      const row = await aiCredentialRow(ctx.tx);
      const vendor = row?.meta ? vendorOf(row.meta) : null;
      // By the same two values as `runAi`, so this is the price a call is counted with.
      const priced = row?.meta ? priceFor(row.meta.vendor, row.meta.model) : null;
      return {
        configured: !!row?.meta,
        provider: row?.meta?.provider ?? null,
        vendor: vendor?.id ?? null,
        vendorName: vendor?.name ?? null,
        model: row?.meta?.model ?? null,
        baseUrl: row?.meta?.baseUrl ?? null,
        status: row?.status ?? null,
        checkedAt: row?.checkedAt ?? null,
        price: priced ? { ...priced.price, estimated: priced.estimated } : null,
      };
    },
  });

  return [providers, models, configure, status];
}
