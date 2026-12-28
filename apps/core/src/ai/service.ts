// AI service: the workspace's model from credential `ai.default`, budget hooks
// from `usage/`, and prompt loading. Every model call in core goes through `runAi`, which calls
// `runStructured`: no tools, schema-checked output, untrusted text wrapped.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import { ZtrError } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { aiStepMaxMicros, resolveModel, runStructured, scriptedModel, type AiConfig, type RunHooks, type RunStructuredInput } from '@ztr/ai';
import { getCredential } from '../credentials/broker.js';
import { checkBudget } from '../usage/breaker.js';
import { recordUsage, type UsageInput } from '../usage/ledger.js';
import { reserve, settle } from '../usage/reserve.js';

/** Name of the workspace's AI credential; its value is the API key, its meta `{ provider, model, baseUrl? }`. */
export const AI_CREDENTIAL = 'ai.default';

export type AiModel = RunStructuredInput<unknown>['model'];
export type ModelFactory = (cfg: AiConfig) => AiModel;

let modelFactory: ModelFactory = resolveModel;

/** Test seam: replaces how a stored config becomes a model (pass nothing to restore the default). */
export function setModelFactory(f?: ModelFactory): void {
  modelFactory = f ?? resolveModel;
}

/**
 * Deterministic, network-free model for e2e (`ZTR_AI_MOCK=1`): the scripted model from `@ztr/ai`
 * answers every structured call from its schema, so the same input always gives the same output.
 */
export const mockModelFactory: ModelFactory = () => scriptedModel() as AiModel;

/**
 * Wires the model factory from the parsed environment at startup: `ZTR_AI_MOCK=1` selects
 * `mockModelFactory`, otherwise the real providers. `loadEnv` already refuses the mock in production.
 */
export function configureAi(env: { ZTR_AI_MOCK: boolean }): void {
  setModelFactory(env.ZTR_AI_MOCK ? mockModelFactory : undefined);
}

/** Whether the scripted model is the active factory. */
export function aiMockActive(): boolean {
  return modelFactory === mockModelFactory;
}

export interface AiMeta {
  provider: AiConfig['provider'];
  /** The provider's id in the catalogue (`@ztr/ai` AI_VENDORS); absent on rows saved before it existed. */
  vendor?: string;
  model: string;
  baseUrl?: string;
}

export interface AiCredentialRow {
  meta: AiMeta | null;
  status: 'valid' | 'invalid' | 'unchecked';
  checkedAt: Date | null;
}

export async function aiCredentialRow(tx: Tx): Promise<AiCredentialRow | null> {
  const t = schema.credential;
  const [row] = await tx
    .select({ meta: t.meta, status: t.status, checkedAt: t.checkedAt })
    .from(t)
    .where(eq(t.name, AI_CREDENTIAL))
    .limit(1);
  if (!row) return null;
  return { meta: (row.meta as AiMeta | null) ?? null, status: row.status, checkedAt: row.checkedAt };
}

/** The most one AI step can cost with the saved AI (the size of every estimate, ticket and hold); null when none is saved. */
export async function aiStepMax(tx: Tx): Promise<number | null> {
  const meta = (await aiCredentialRow(tx))?.meta;
  return meta ? aiStepMaxMicros(meta.vendor ?? meta.provider, meta.model) : null;
}

/** The workspace's model, or `null` when no AI key is configured. */
export async function workspaceModel(tx: Tx): Promise<{ model: AiModel; meta: AiMeta } | null> {
  const row = await aiCredentialRow(tx);
  if (!row?.meta) return null;
  const apiKey = await getCredential(tx, AI_CREDENTIAL);
  if (!apiKey) return null;
  const cfg: AiConfig = {
    provider: row.meta.provider,
    model: row.meta.model,
    apiKey,
    ...(row.meta.baseUrl ? { baseUrl: row.meta.baseUrl } : {}),
  };
  return { model: modelFactory(cfg), meta: row.meta };
}

/**
 * Where a run's usage rows commit on their own: the model has billed whatever happens to the
 * caller's transaction, so the row must survive its rollback (the pattern `tools/router.ts` uses
 * for provider usage). The caller's transaction still sees it (read committed) for the breakers.
 */
export interface CommitUsage {
  db: Db;
  workspaceId: string;
}

/**
 * Budget and ledger hooks for one run: `checkBudget` throws `quota_exhausted` when a breaker trips.
 * With `commit` (the app-role pool), every attempt also reserves money first: the
 * estimate bounded by the size of one AI step, on its own committed connection (`usage/reserve.ts`). A
 * refused reservation throws `budget_exceeded` before the model is called; the hold is settled with
 * the reported usage, or at the held amount when the model reports none.
 */
export function aiHooks(tx: Tx, runId: string, provider?: string, commit?: CommitUsage): RunHooks {
  const usageOf = (u: { inputTokens: number; outputTokens: number; costMicros: number }): UsageInput => ({
    kind: 'ai' as const,
    ...(provider ? { provider } : {}),
    units: { inputTokens: u.inputTokens, outputTokens: u.outputTokens },
    costMicros: u.costMicros,
    runId,
  });
  const hooks: RunHooks = {
    async checkBudget(estimateMicros) {
      const r = await checkBudget(tx, { kind: 'ai', runId, costMicros: estimateMicros });
      if (!r.ok) throw new ZtrError('quota_exhausted', 'the AI budget is exhausted', { reason: r.reason });
    },
    async record(u) {
      const usage = usageOf(u);
      if (commit) await withWorkspace(commit.db, commit.workspaceId, (own) => recordUsage(own, usage));
      else await recordUsage(tx, usage);
    },
  };
  if (!commit) return hooks;
  hooks.reserve = async (estimateMicros) => {
    const micros = Math.max(0, Math.min(Math.ceil(estimateMicros), (await aiStepMax(tx)) ?? Infinity));
    const r = await reserve(commit.db, commit.workspaceId, { kind: 'ai', micros, ...(provider ? { provider } : {}), runId });
    if (!r.ok) {
      throw new ZtrError('budget_exceeded', `the ${r.reason} spend limit is reached`, {
        reason: r.reason,
        estimateMicros: micros,
        remainingMicros: r.remainingMicros,
      });
    }
    const reservationId = r.reservationId;
    return { micros, settle: (u) => settle(commit.db, commit.workspaceId, reservationId, usageOf(u)) };
  };
  return hooks;
}

export interface RunAiInput<T> {
  task: string;
  system: string;
  trusted: string;
  untrusted?: { label: string; text: string }[];
  schema: z.ZodType<T>;
  runId: string;
  maxOutputTokens?: number;
  /** Commit the run's usage rows outside the caller's transaction (see `CommitUsage`). */
  commitUsage?: CommitUsage;
}

/** One structured model call for the workspace. Throws `tool_inactive` when no key is configured. */
export async function runAi<T>(tx: Tx, i: RunAiInput<T>, resolved?: { model: AiModel; meta: AiMeta } | null): Promise<T> {
  const m = resolved === undefined ? await workspaceModel(tx) : resolved;
  if (!m) throw new ZtrError('tool_inactive', 'AI is not configured', { hint: 'run ai.configure' });
  return runStructured({
    model: m.model,
    ...(m.meta.vendor ? { vendor: m.meta.vendor } : {}),
    task: i.task,
    system: i.system,
    trusted: i.trusted,
    ...(i.untrusted ? { untrusted: i.untrusted } : {}),
    schema: i.schema,
    ...(i.maxOutputTokens !== undefined ? { maxOutputTokens: i.maxOutputTokens } : {}),
    hooks: aiHooks(tx, i.runId, m.meta.provider, i.commitUsage),
  });
}

const promptCache = new Map<string, string>();

/**
 * Loads `prompts/<name>.md`. The core build copies the prompts next to the compiled code
 * (`dist/ai/prompts/`, which the image ships without `src/`); the `src/ai/prompts/` fallback
 * serves a dist built before that copy existed and running from source.
 */
export function loadPrompt(name: 'offer' | 'draft' | 'classify'): string {
  const hit = promptCache.get(name);
  if (hit) return hit;
  const candidates = [
    fileURLToPath(new URL(`./prompts/${name}.md`, import.meta.url)),
    fileURLToPath(new URL(`../../src/ai/prompts/${name}.md`, import.meta.url)),
  ];
  const file = candidates.find((p) => existsSync(p));
  if (!file) throw new ZtrError('unavailable', `prompt "${name}" is missing`);
  const text = readFileSync(file, 'utf8').trim();
  promptCache.set(name, text);
  return text;
}
