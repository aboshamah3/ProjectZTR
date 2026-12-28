import { asc } from 'drizzle-orm';
import { z } from 'zod';
import { ProspectingSource, defineAction, type ActionDef } from '@ztr/sdk';
import { schema } from '@ztr/db';
import type { ExecuteDeps } from '../registry/execute.js';
import { readInstalledManifest, toolDir, toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';
import { connectionHealthPaused, readToolConnections } from '../tools/lifecycle.js';
import { showsInUi } from '../tools/ui-manifest.js';

export const ProspectingSourcesListInput = z.object({}).strict();
/**
 * One provider of a source's tool, for the provider picker: connected ones first (the default,
 * then connect order), then the ones not connected yet. `state` is the connection's (`active`,
 * `needs_key`, `failed`, `paused`), null when not connected. `connected` is false while the
 * connection still waits for its key (`needs_key`). Pass `providerId` to the source's
 * actions to use only that provider; a result names the provider it came from.
 */
export const ProspectingProviderView = z.object({
  providerId: z.string(),
  name: z.string(),
  connected: z.boolean(),
  state: z.string().nullable(),
  default: z.boolean(),
  signupUrl: z.string().nullable(),
  /** The filter fields this provider supports (its manifest `filterFields`); null when it does not say, which means all. */
  filterFields: z.array(z.string()).nullable(),
});
/** A source with the tool that declares it, that tool's install state (`active`, `needs_key`, ...) and its providers. */
export const ProspectingSourceView = ProspectingSource.extend({
  toolId: z.string(),
  toolName: z.string(),
  state: z.string(),
  providers: z.array(ProspectingProviderView),
});
export const ProspectingSourcesListOutput = z.object({ sources: z.array(ProspectingSourceView) });

/** `prospecting.sources.list` (read). Core reads installed manifests from disk; it never imports a tool. */
export function prospectingActions(deps: ExecuteDeps & { modules?: ToolRuntime }): ActionDef<any, any>[] {
  const rt = (): ToolRuntime => deps.modules ?? toolRuntimeFromEnv();
  return [
    defineAction({
      id: 'prospecting.sources.list',
      version: 1,
      title: 'List prospecting sources',
      description:
        'Every prospecting source of the installed tools that are shown in the app, in install order, each with the tool id, tool name, state and providers (connected ones first, the default first, each with its state and the filter fields it supports, filterFields, null meaning all; then the ones not connected yet). A source whose tool is not active (for example needs_key) is listed but does not work until the tool is connected. Tools a person paused are left out.',
      input: ProspectingSourcesListInput,
      output: ProspectingSourcesListOutput,
      effects: ['read'],
      permissions: [],
      idempotent: true,
      async handler(ctx) {
        const t = schema.toolInstall;
        const rows = await ctx.tx.select().from(t).orderBy(asc(t.createdAt), asc(t.toolId));
        const sources: z.infer<typeof ProspectingSourceView>[] = [];
        for (const row of rows) {
          if (!showsInUi(row)) continue;
          const manifest = await readInstalledManifest(toolDir(rt(), row.toolId, row.version)).catch(() => null);
          if (!manifest?.prospecting) continue;
          const conns = await readToolConnections(ctx.tx, row);
          const decls = manifest.providers.filter((p) => p.mode !== 'sidecar');
          const connected = [...conns]
            .sort((a, b) => Number(b.providerId === row.providerId) - Number(a.providerId === row.providerId))
            .flatMap((c) => {
              const d = decls.find((p) => p.id === c.providerId);
              if (!d) return [];
              const state = c.state === 'active' && connectionHealthPaused(c) ? 'paused' : c.state;
              // A row that still waits for its key (install saves the recommended provider) is not connected.
              return [{ providerId: d.id, name: d.name, connected: c.state !== 'needs_key', state, default: d.id === row.providerId, signupUrl: d.signupUrl ?? null, filterFields: d.filterFields ?? null }];
            });
          const rest = decls
            .filter((d) => !conns.some((c) => c.providerId === d.id))
            .map((d) => ({ providerId: d.id, name: d.name, connected: false, state: null, default: false, signupUrl: d.signupUrl ?? null, filterFields: d.filterFields ?? null }));
          const providers = [...connected, ...rest];
          for (const source of manifest.prospecting.sources) {
            sources.push({ ...source, toolId: row.toolId, toolName: manifest.name, state: row.state, providers });
          }
        }
        return { sources };
      },
    }),
  ];
}
