// Step 4 `recommend`: the starter set for the workspace's business profile, deterministic (no AI).
// Every tool of the set is shown; `planned` ones are shown as "coming later" and cannot be
// selected. Input `{ toolIds }` records the selection that `install` then installs.
import { z } from 'zod';
import { ZtrError, toJsonSchema, type BusinessProfile } from '@ztr/sdk';
import type { RegistryIndex } from '../../tools/registry-index.js';
import { DEFAULT_PROFILE, TOOL_REASONS, STARTER_SETS } from '../starter-sets.js';
import { parseStepInput, type WizardCtx, type WizardStep } from '../engine.js';
import { listToolsOrNull } from './install.js';
import { recommendedTools } from '../../routes/candidates.js';

export interface Recommendation {
  id: string;
  name: string;
  summary: string;
  reason: string;
  availability: 'installable' | 'planned';
  /** The tool's recommended provider (from the registry index / manifest); null when not known yet. */
  recommendedProviderId: string | null;
}

/** The index fields `recommend` reads (a `RegistryIndex` or the `tools.list` output). */
export type RecommendIndex = {
  modules: (Pick<RegistryIndex['tools'][number], 'id' | 'name' | 'summary' | 'status'> & { recommendedProviderId?: string | null })[];
};

/**
 * Every tool of the profile's starter set, in set order; unpublished ones are `planned`. The list
 * comes from the route rules (`recommendedTools`), so the wizard and the route suggestions agree.
 */
export function recommend(profile: BusinessProfile, index: RecommendIndex): Recommendation[] {
  const byId = new Map(index.modules.map((m) => [m.id, m]));
  return recommendedTools(profile).map((id) => {
    const m = byId.get(id);
    return {
      id,
      name: m?.name ?? id,
      summary: m?.summary ?? '',
      reason: TOOL_REASONS[id] ?? 'Part of the starter set for this kind of business.',
      availability: m?.status === 'published' ? 'installable' : 'planned',
      recommendedProviderId: m?.recommendedProviderId ?? null,
    };
  });
}

export const RecommendInput = z.object({ toolIds: z.array(z.string().min(1).max(64)).max(30) }).strict();
const INPUT_SCHEMA = toJsonSchema(RecommendInput, 'input');

/** `workspace_settings.wizard.recommend`: the selection. */
export const RecommendState = z.object({ selected: z.array(z.string()) });

export async function wizardProfile(ctx: WizardCtx): Promise<BusinessProfile> {
  return (await ctx.state()).profile ?? DEFAULT_PROFILE;
}

/**
 * The registry tools as `tools.list` reports them (the configured registry, never cached).
 * When the registry cannot be read the index is empty, so every recommendation is `planned`.
 */
export async function registryTools(ctx: WizardCtx): Promise<RecommendIndex & { reachable: boolean }> {
  const listed = await listToolsOrNull<RecommendIndex['modules'][number]>(ctx);
  return { modules: listed?.modules ?? [], reachable: listed !== null };
}

export async function selectedTools(ctx: WizardCtx): Promise<string[] | null> {
  const parsed = RecommendState.safeParse((await ctx.state()).recommend);
  return parsed.success ? parsed.data.selected : null;
}

export const recommendStep: WizardStep = {
  id: 'recommend',
  canSkip: false,
  async isComplete(ctx) {
    return (await selectedTools(ctx)) !== null;
  },
  async view(ctx) {
    const profile = await wizardProfile(ctx);
    const index = await registryTools(ctx);
    const recs = recommend(profile, index);
    const selected = await selectedTools(ctx);
    return {
      title: 'Recommended tools',
      instructions:
        `These tools fit a ${profile} business. Choose the ones to install with { toolIds }; ` +
        'tools marked "coming later" are planned and cannot be selected yet. An empty list installs nothing.' +
        (index.reachable ? '' : ' The tool registry cannot be reached right now, so nothing is installable.'),
      inputSchema: INPUT_SCHEMA,
      options: recs.map((r) => ({
        id: r.id,
        label: r.availability === 'planned' ? `${r.name} (coming later)` : r.name,
        description: r.recommendedProviderId ? `${r.reason} Recommended provider: ${r.recommendedProviderId}.` : r.reason,
      })),
      status: selected === null ? 'needs_input' : 'complete',
      summary: {
        profile,
        firstOutcome: STARTER_SETS[profile].firstOutcome,
        modules: recs,
        selected,
        registryReachable: index.reachable,
      },
    };
  },
  async submit(ctx, input) {
    const v = parseStepInput('recommend', RecommendInput, input);
    const recs = recommend(await wizardProfile(ctx), await registryTools(ctx));
    const byId = new Map(recs.map((r) => [r.id, r]));
    const planned = v.toolIds.filter((id) => byId.get(id)?.availability === 'planned');
    if (planned.length > 0) {
      throw new ZtrError('invalid_input', `planned tools cannot be selected yet: ${planned.join(', ')}`, { planned });
    }
    const unknown = v.toolIds.filter((id) => !byId.has(id));
    if (unknown.length > 0) {
      throw new ZtrError('invalid_input', `not part of the starter set: ${unknown.join(', ')}`, { unknown });
    }
    const selected = recs.map((r) => r.id).filter((id) => v.toolIds.includes(id));
    await ctx.patch({ recommend: { selected } });
  },
};
