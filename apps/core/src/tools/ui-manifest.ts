// UI manifest and system description. Panels come from every installed tool that a person has
// not switched off: `active`, and also `installed`, `needs_key` and paused by a failed health check.
// A tool that is not `active` is shown but does not work (the executor still refuses its actions);
// the web app reads `tools[].state` and `reason` to say so on the tool's pages.
import { readFile } from 'node:fs/promises';
import { asc } from 'drizzle-orm';
import { z } from 'zod';
import { Panel, PanelSlot, isUnusedMember, type ManifestV1 } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { CORE_API } from './core-api.js';
import { FILES_MISSING, loadIndex, toolDir, readInstalledManifest, type ToolRuntime } from './install.js';
import { InstallSettings, ProviderView, providerViews, readToolConnections, recommendedOf } from './lifecycle.js';

// The tool API version and its range matcher live in core-api.ts (install.ts reads them too).
export { CORE_API, coreApiSatisfied } from './core-api.js';

export const ToolPanel = Panel.extend({ toolId: z.string() });
export type ToolPanel = z.infer<typeof ToolPanel>;

const ToolState = z.enum(['available', 'installed', 'needs_key', 'active', 'paused']);
/** `name` is the manifest name (the tool id when its files are missing). */
export const ToolStateView = z.object({ id: z.string(), name: z.string(), state: ToolState, reason: z.string() });

/** ui.manifest v2. `tools`: every installed tool with name, state and reason. */
export const UiManifest = z.object({
  panels: z.record(PanelSlot, z.array(ToolPanel)),
  tools: z.array(ToolStateView),
});
export type UiManifest = z.infer<typeof UiManifest>;

type InstallRow = typeof schema.toolInstall.$inferSelect;

/**
 * Whether an installed tool's panels are shown. Hidden: paused by a person,
 * waiting for re-approval or a risk acknowledgement, or files that cannot load in this core.
 */
export function showsInUi(row: Pick<InstallRow, 'state' | 'settings'>): boolean {
  if (row.state !== 'paused') return true;
  const s = InstallSettings.safeParse(row.settings ?? {});
  if (!s.success) return false;
  return s.data.lastCheck === 'failed' && !s.data.pausedByUser && !s.data.reapproval && !s.data.incompatible;
}

async function installs(tx: Tx, rt: ToolRuntime): Promise<{ row: InstallRow; manifest: ManifestV1 | null }[]> {
  const t = schema.toolInstall;
  const rows = await tx.select().from(t).orderBy(asc(t.createdAt), asc(t.toolId));
  return Promise.all(
    rows.map(async (row) => ({
      row,
      manifest: await readInstalledManifest(toolDir(rt, row.toolId, row.version)).catch(() => null),
    })),
  );
}

export async function buildUiManifest(tx: Tx, rt: ToolRuntime): Promise<UiManifest> {
  const panels = Object.fromEntries(PanelSlot.options.map((s) => [s, [] as ToolPanel[]])) as UiManifest['panels'];
  const tools: UiManifest['tools'] = [];
  const all = await installs(tx, rt);
  const states = all.map(({ row }) => ({ id: row.toolId, state: row.state, reason: row.reason }));
  for (const { row, manifest } of all) {
    const missing = manifest === null;
    tools.push({
      id: row.toolId,
      name: manifest?.name ?? row.toolId,
      state: missing ? 'paused' : row.state,
      reason: missing ? FILES_MISSING : (row.reason ?? ''),
    });
    if (missing || !showsInUi(row)) continue;
    // A part nobody uses is quiet in the hubs: its panels could only say that its key is missing.
    const unused = isUnusedMember({ id: row.toolId, state: row.state, reason: row.reason }, states);
    for (const panel of manifest.ui) {
      if (unused && !panel.slot.startsWith('settings.')) continue;
      panels[panel.slot].push({ ...panel, toolId: row.toolId });
    }
  }
  return { panels, tools };
}

export const SystemDescription = z.object({
  core: z.object({ version: z.string(), coreApi: z.string() }),
  capabilities: z.array(
    z.object({ name: z.string(), providers: z.array(z.object({ toolId: z.string(), providerId: z.string() })) }),
  ),
  modules: z.array(
    ToolStateView.extend({
      version: z.string().nullable(),
      /** The provider the setup offers first; null only when neither the manifest nor the index names one. */
      recommendedProviderId: z.string().nullable(),
      /** From the installed manifest; empty for tools that are not installed. */
      providers: z.array(ProviderView),
    }),
  ),
});
export type SystemDescription = z.infer<typeof SystemDescription>;

let cachedVersion: string | undefined;
async function coreVersion(): Promise<string> {
  if (cachedVersion === undefined) {
    // src/tools/ and dist/tools/ are both two levels below the package root.
    const raw = await readFile(new URL('../../package.json', import.meta.url), 'utf8');
    cachedVersion = String((JSON.parse(raw) as { version?: unknown }).version ?? '0.0.0');
  }
  return cachedVersion;
}

/** Capabilities known to the core contracts, listed even without a provider. */
const CORE_CAPABILITIES = ['email.verify@1', 'lead.source@1', 'message.send@1'];

/**
 * The providers an active tool serves through: every active connection, the default first, then
 * the others in connect order. A tool whose stored connections show none active (written before
 * connections) serves through its default provider, as before.
 */
async function activeConnectionIds(tx: Tx, row: InstallRow): Promise<string[]> {
  const conns = await readToolConnections(tx, row);
  const ids = conns.filter((c) => c.state === 'active').map((c) => c.providerId);
  if (ids.length === 0) return row.providerId ? [row.providerId] : [];
  return row.providerId && ids.includes(row.providerId) ? [row.providerId, ...ids.filter((id) => id !== row.providerId)] : ids;
}

/**
 * Core version and tool API, every capability with the active providers serving it (install
 * order), and every tool (registry index merged with this workspace's installs) with state
 * and reason. When the registry index cannot be read, only installed tools are listed.
 */
export async function describeSystem(tx: Tx, rt: ToolRuntime): Promise<SystemDescription> {
  const inst = await installs(tx, rt);
  const names = new Set(CORE_CAPABILITIES);
  const providers = new Map<string, { toolId: string; providerId: string }[]>();
  const modules: SystemDescription['modules'] = [];
  const seen = new Set<string>();
  for (const { row, manifest } of inst) {
    seen.add(row.toolId);
    modules.push({
      id: row.toolId,
      name: manifest?.name ?? row.toolId,
      version: row.version,
      state: manifest ? row.state : 'paused',
      reason: manifest ? (row.reason ?? '') : FILES_MISSING,
      recommendedProviderId: recommendedOf(manifest),
      providers: providerViews(manifest),
    });
    for (const c of manifest?.provides ?? []) names.add(c);
    if (!manifest || row.state !== 'active') continue;
    const serving = await activeConnectionIds(tx, row);
    for (const c of manifest.provides) {
      const list = providers.get(c) ?? [];
      for (const providerId of serving) list.push({ toolId: row.toolId, providerId });
      providers.set(c, list);
    }
  }
  try {
    const { index } = await loadIndex(rt);
    for (const m of index.tools) {
      for (const c of m.provides) names.add(c);
      if (seen.has(m.id)) {
        // Installed with files missing: the index still knows the recommended provider.
        const listed = modules.find((x) => x.id === m.id);
        if (listed && listed.recommendedProviderId === null) listed.recommendedProviderId = m.recommendedProviderId ?? null;
        continue;
      }
      modules.push({
        id: m.id,
        name: m.name,
        version: null,
        state: 'available',
        reason: m.status === 'planned' ? 'planned' : 'not installed',
        recommendedProviderId: recommendedOf(null, m),
        providers: [],
      });
    }
  } catch {
    // Registry unreachable or untrusted: installed tools only.
  }
  return {
    core: { version: await coreVersion(), coreApi: CORE_API },
    capabilities: [...names].sort().map((name) => ({ name, providers: providers.get(name) ?? [] })),
    modules,
  };
}
