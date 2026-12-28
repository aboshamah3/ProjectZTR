import { z } from 'zod';
import { defineAction, type ActionDef, type CostEstimate } from '@ztr/sdk';
import type { Tx } from '@ztr/db';
import type { ExecuteDeps } from '../registry/execute.js';
import { latestOffer } from '../ai/offer.js';
import { toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';
import { aiStepMax } from '../ai/service.js';
import { HUB_IDS } from '../routes/candidates.js';
import { ROUTE_ID_RE, aiAvailable, dismissOwner, loadDismissals, loadRouteState, modelRank, saveDismissal, suggestRoutes } from '../routes/suggest.js';
import { RemedySchema } from './connections.js';
import { usdAtMost } from '../registry/approval-summary.js';

export const RouteSuggestionView = z.object({
  id: z.string(),
  title: z.string(),
  why: z.string(),
  steps: z.array(z.object({ label: z.string(), href: z.string(), needs: RemedySchema.nullable() })),
  warning: z.string().nullable(),
  source: z.enum(['rules', 'ai']),
});
export const RouteSuggestInput = z
  .object({ place: z.enum(HUB_IDS).optional(), limit: z.number().int().min(1).max(6).default(3) })
  .strict();
export const RouteSuggestOutput = z.object({ suggestions: z.array(RouteSuggestionView) });
// Only the route id format (`routeId`: 16 hex characters), so the stored dismissals cannot grow with arbitrary keys.
export const RouteDismissInput = z.object({ id: z.string().regex(ROUTE_ID_RE, 'not a route id') }).strict();
export const RouteDismissOutput = z.object({ ok: z.literal(true) });

/** The most one ranking can cost: one AI step with the saved AI; 0 without an AI key. */
async function rankCostEstimate(tx: Tx): Promise<CostEstimate> {
  const max = (await aiAvailable(tx)) ? ((await aiStepMax(tx)) ?? 0) : 0;
  return {
    maxMicros: max,
    currency: 'USD',
    basis: max === 0 ? 'no AI key: the rules order is used and no model is called' : `one AI turn to order the suggestions, at most ${usdAtMost(max)} for one AI step`,
  };
}

/** `routes.suggest`, `routes.suggest_ranked` and `routes.dismiss`. */
export function routeActions(deps: ExecuteDeps & { modules?: ToolRuntime }): ActionDef<any, any>[] {
  const rt = (): ToolRuntime => deps.modules ?? toolRuntimeFromEnv();
  return [
    defineAction({
      id: 'routes.suggest',
      version: 1,
      title: 'Suggest next routes',
      description:
        'Up to { limit } (1-6, default 3) suggested next steps for { place } (a hub id; all hubs when omitted), from rules only: the offer brief, installed and connected tools and a few counts. ' +
        'Each has steps that are internal links (a place, a form prefilled); a suggestion never runs an action. Never calls a model. Suggestions the caller dismissed in the last 14 days are left out.',
      input: RouteSuggestInput,
      output: RouteSuggestOutput,
      effects: ['read'],
      permissions: [],
      idempotent: true,
      async handler(ctx, input) {
        const now = ctx.now();
        const suggestions = await suggestRoutes({
          workspaceId: ctx.workspaceId,
          state: await loadRouteState(ctx, rt()),
          ...(input.place ? { place: input.place } : {}),
          limit: input.limit,
          dismissed: await loadDismissals(ctx.tx, dismissOwner(ctx), now),
          now,
          ranked: false,
          aiAvailable: false,
        });
        return { suggestions };
      },
    }),
    defineAction({
      id: 'routes.suggest_ranked',
      version: 1,
      title: 'Suggest next routes (ordered by AI)',
      description:
        'The same suggestions as routes.suggest, ordered and reworded by the workspace model from the offer brief. The model can only reorder them and rewrite title and why; ' +
        'a reply that adds a suggestion or changes a step is ignored and the rules order is used, as on any model failure. Without an AI key no model is called. ' +
        'Cached per workspace for an hour or until the routes on offer, a tool or the offer brief change; a failed model call is cached as the rules order. Costs one AI turn: a person in the web app is covered by the workspace AI budget; a key waits for approval like any paid action.',
      input: RouteSuggestInput,
      output: RouteSuggestOutput,
      effects: ['read', 'spend'],
      permissions: [],
      idempotent: true,
      estimateCost: (ctx) => rankCostEstimate(ctx.tx),
      async handler(ctx, input) {
        const now = ctx.now();
        const hasAi = await aiAvailable(ctx.tx);
        const suggestions = await suggestRoutes({
          workspaceId: ctx.workspaceId,
          state: await loadRouteState(ctx, rt()),
          ...(input.place ? { place: input.place } : {}),
          limit: input.limit,
          dismissed: await loadDismissals(ctx.tx, dismissOwner(ctx), now),
          now,
          ranked: true,
          aiAvailable: hasAi,
          rank: async (candidates) =>
            modelRank(ctx.tx, candidates, (await latestOffer(ctx.tx))?.summary ?? null, { db: deps.db, workspaceId: ctx.workspaceId }),
        });
        return { suggestions };
      },
    }),
    defineAction({
      id: 'routes.dismiss',
      version: 1,
      title: 'Dismiss a suggested route',
      description: 'Hides one suggestion ({ id }) for the caller for 14 days. Nothing else changes; dismissing never blocks a page.',
      input: RouteDismissInput,
      output: RouteDismissOutput,
      effects: ['write'],
      permissions: [],
      idempotent: true,
      async handler(ctx, input) {
        await saveDismissal(ctx, dismissOwner(ctx), input.id, ctx.now());
        return { ok: true as const };
      },
    }),
  ];
}
