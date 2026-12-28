// Desired sidecar state: which sidecar containers the installed tools call for. The pure
// function is the tested core; the action reads installs + manifests and applies it. The core
// process never touches the Docker socket: `ztr apply` turns this into a compose file.
import { z } from 'zod';
import { defineAction, type ActionDef, type ManifestV1 } from '@ztr/sdk';
import { schema } from '@ztr/db';
import type { ExecuteDeps } from '../registry/execute.js';
import { toolDir, toolRuntimeFromEnv, readInstalledManifest, type ToolRuntime } from './install.js';

/** Port every sidecar listens on inside the internal network (manifest v1 has no port field). */
export const SIDECAR_INTERNAL_PORT = 8080;
/** Memory limit when the manifest gives none. */
export const SIDECAR_DEFAULT_MEMORY_MB = 512;

export const DesiredSidecar = z.object({
  toolId: z.string(),
  providerId: z.string(),
  /** Digest-pinned (`@sha256:<64 hex>`). */
  image: z.string().regex(/@sha256:[0-9a-f]{64}$/),
  memoryMb: z.number().int().positive(),
  /** Environment variable NAMES only; values come from the operator's environment. */
  env: z.array(z.string()),
  internalPort: z.number().int().positive(),
});
export type DesiredSidecar = z.infer<typeof DesiredSidecar>;

export const DesiredStateInput = z.object({});
export const DesiredStateOutput = z.object({ sidecars: z.array(DesiredSidecar) });
export type DesiredState = z.infer<typeof DesiredStateOutput>;

export interface InstallEntry {
  toolId: string;
  /** The default provider. */
  providerId: string | null;
  manifest: ManifestV1;
  /** Every connected provider (`tool_connection`); the default counts too when it is not listed. */
  connectedProviderIds?: readonly string[];
}

/** Upper-snake token variable name for one sidecar, e.g. `ZTR_SIDECAR_TOKEN_BOX_MAIN`. */
export function sidecarTokenEnv(toolId: string, providerId: string): string {
  return `ZTR_SIDECAR_TOKEN_${`${toolId}_${providerId}`.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

/** Pure: one sidecar per connected provider with `mode: 'sidecar'`, sorted by tool and provider id. */
export function computeDesiredState(entries: readonly InstallEntry[]): DesiredState {
  const sidecars: DesiredSidecar[] = [];
  for (const e of entries) {
    const ids = new Set([...(e.providerId !== null ? [e.providerId] : []), ...(e.connectedProviderIds ?? [])]);
    for (const id of ids) {
      const p = e.manifest.providers.find((x) => x.id === id);
      if (!p || p.mode !== 'sidecar' || p.image === undefined) continue;
      sidecars.push({
        toolId: e.toolId,
        providerId: p.id,
        image: p.image,
        memoryMb: p.memoryMb ?? SIDECAR_DEFAULT_MEMORY_MB,
        env: [sidecarTokenEnv(e.toolId, p.id)],
        internalPort: SIDECAR_INTERNAL_PORT,
      });
    }
  }
  sidecars.sort((a, b) => (a.toolId + a.providerId).localeCompare(b.toolId + b.providerId));
  return { sidecars };
}

/** `system.desired_state` (read; owner/admin or operator). */
export function desiredStateActions(deps: ExecuteDeps & { modules?: ToolRuntime }): ActionDef<any, any>[] {
  const rt = (): ToolRuntime => deps.modules ?? toolRuntimeFromEnv();
  return [
    defineAction({
      id: 'system.desired_state',
      version: 1,
      title: 'Desired sidecar state',
      description: 'Sidecar containers the installed tools call for: digest-pinned image, memory, env names and internal port. Names only, never values.',
      input: DesiredStateInput,
      output: DesiredStateOutput,
      effects: ['read'],
      permissions: ['modules:manage'],
      idempotent: true,
      mcp: 'hidden',
      async handler(ctx) {
        const runtime = rt();
        const rows = await ctx.tx.select().from(schema.toolInstall);
        const c = schema.toolConnection;
        const conns = await ctx.tx.select({ toolId: c.toolId, providerId: c.providerId }).from(c);
        const entries: InstallEntry[] = [];
        for (const row of rows) {
          const manifest = await readInstalledManifest(toolDir(runtime, row.toolId, row.version)).catch(() => null);
          const connectedProviderIds = conns.filter((x) => x.toolId === row.toolId).map((x) => x.providerId);
          if (manifest) entries.push({ toolId: row.toolId, providerId: row.providerId, manifest, connectedProviderIds });
        }
        return computeDesiredState(entries);
      },
    }),
  ];
}
