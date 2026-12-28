import { count, ne } from 'drizzle-orm';
import { z } from 'zod';
import { schema } from '@ztr/db';
import { BusinessProfile, PAUSED_BY_USER, defineAction, isIncompatible, isUnusedMember, type ActionDef } from '@ztr/sdk';
import { vendorOf } from '@ztr/ai';
import { aiCredentialRow } from '../ai/service.js';
import { credentialFields } from '../credentials/fields.js';
import type { ExecuteDeps } from '../registry/execute.js';
import { toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';
import { SystemDescription as CoreSystemDescription, UiManifest, buildUiManifest, describeSystem } from '../tools/ui-manifest.js';
import { ConnectionView as ToolConnectionView, listToolsDetailed, toolStatus } from '../tools/lifecycle.js';
import { loadWizardState } from '../wizard/engine.js';
import { missingFromStarterSet } from '../wizard/starter-sets.js';

export const UiManifestInput = z.object({});
export const SystemDescribeInput = z.object({});
/** `system.describe` output: the core description plus the chosen starter set. */
export const SystemDescription = CoreSystemDescription.extend({
  /** Every tool as the core describes it, with its connected providers (default first; empty when not installed). */
  modules: z.array(CoreSystemDescription.shape.modules.element.extend({ connections: z.array(ToolConnectionView) })),
  /** The workspace's business profile (from the wizard) and the starter-set tools not active yet; null before a profile exists. */
  starterSet: z
    .object({ profile: BusinessProfile, missing: z.array(z.object({ id: z.string(), reason: z.string() })) })
    .nullable(),
  /** The AI that drafts inside the app; `configured: false` is fine when an assistant does the writing. */
  ai: z.object({ configured: z.boolean(), provider: z.string().nullable(), model: z.string().nullable(), status: z.string().nullable() }),
  /** What is still missing, most useful first: each with the call (or the place in the web app) that fixes it. */
  todo: z.array(z.object({ what: z.string(), how: z.string(), toolId: z.string().nullable() })),
});
export { UiManifest };

/** `ui.manifest` and `system.describe` (both read). */
export function uiActions(deps: ExecuteDeps & { modules?: ToolRuntime }): ActionDef<any, any>[] {
  const rt = (): ToolRuntime => deps.modules ?? toolRuntimeFromEnv();
  return [
    defineAction({
      id: 'ui.manifest',
      version: 2,
      title: 'UI manifest',
      description: 'Panels and tools for the web app. Panels come from every installed tool a person has not paused, each in a hub slot; a tool whose state is not active is shown but does not work until it is connected. Every installed tool is listed with name, state and reason.',
      input: UiManifestInput,
      output: UiManifest,
      effects: ['read'],
      permissions: [],
      idempotent: true,
      mcp: 'hidden',
      handler: (ctx) => buildUiManifest(ctx.tx, rt()),
    }),
    defineAction({
      id: 'system.describe',
      version: 1,
      title: 'Describe system',
      description:
        'Core version and tool API, capabilities with their active providers, every tool with state, reason and connections[] (each connected provider: state, message, checkedAt, default), ai (the AI used for drafting inside the app), todo (what is still missing, each with the call that fixes it), and starterSet: the workspace\'s business profile with the starter-set tools that are not active yet.',
      input: SystemDescribeInput,
      output: SystemDescription,
      effects: ['read'],
      permissions: ['modules:read'],
      idempotent: true,
      async handler(ctx) {
        const core = await describeSystem(ctx.tx, rt());
        const conns = new Map<string, ToolConnectionView[]>();
        const asks = new Map<string, string[]>();
        try {
          for (const m of (await listToolsDetailed(ctx, rt())).modules) {
            conns.set(m.id, m.connections);
            asks.set(m.id, m.newPermissions ?? []);
          }
        } catch {
          // The registry index cannot be read: ask each installed tool on its own.
          for (const m of core.modules) {
            if (m.version === null) continue;
            const st = await toolStatus(ctx, rt(), { id: m.id }).catch(() => null);
            if (!st) continue;
            conns.set(m.id, st.connections);
            asks.set(m.id, st.newPermissions ?? []);
          }
        }
        const described = { ...core, modules: core.modules.map((m) => ({ ...m, connections: conns.get(m.id) ?? [] })) };
        const profile = (await loadWizardState(ctx)).profile;
        const aiRow = await aiCredentialRow(ctx.tx);
        const aiOk = !!aiRow?.meta && aiRow.status !== 'invalid';
        const todo: { what: string; how: string; toolId: string | null }[] = [];
        for (const m of described.modules) {
          if (m.state === 'needs_key' && m.reason === 'AI key required') continue;
          if (isUnusedMember(m, described.modules)) continue;
          const provider = m.providers.find((p) => p.id === m.recommendedProviderId) ?? m.providers[0];
          if (m.state === 'needs_key') {
            const fields = credentialFields(provider?.credentialSchema).map((f) => f.name);
            const key = fields.length === 1 ? '"apiKey": "<key>"' : `"values": { ${fields.map((f) => `"${f}": "..."`).join(', ')} }`;
            todo.push({
              what: `${m.name} is installed but ${provider?.name ?? 'its provider'} has no key yet`,
              how: `tools.connect with { "id": "${m.id}", ${key} }${provider?.signupUrl ? `; the person gets a key at ${provider.signupUrl}` : ''}`,
              toolId: m.id,
            });
          } else if (m.state === 'installed') {
            todo.push({
              what: m.reason === 'run check' ? `${m.name} is set up but was never checked` : `${m.name} is installed but not set up`,
              how: m.reason === 'run check' ? `tools.check with { "id": "${m.id}" }` : `tools.connect with { "id": "${m.id}" } (add "apiKey" when its provider needs one)`,
              toolId: m.id,
            });
          } else if (m.state === 'paused' && m.reason === 're-approval required') {
            // A check or resume does not clear this, and connecting it does only for a person.
            const wants = asks.get(m.id) ?? [];
            todo.push({
              what: `${m.name} was updated and asks for new permissions. It is paused until a person allows them.${wants.length > 0 ? ` It asks to: ${wants.join(', ')}.` : ''}`,
              how: 'A person allows them in the web app: Settings, Tools & integrations, Connect. No call of an assistant does',
              toolId: m.id,
            });
          } else if (m.state === 'paused' && m.reason !== PAUSED_BY_USER) {
            todo.push({
              what: `${m.name} stopped working${m.reason ? `: ${m.reason}` : ''}`,
              how: isIncompatible(m.reason) ? `tools.upgrade with { "id": "${m.id}" }` : `tools.check with { "id": "${m.id}" }; when the key is wrong, tools.connect with a new one`,
              toolId: m.id,
            });
          }
        }
        // The email tool is only a gate: it reads active with no mailbox, but nothing can be sent until one is connected.
        if (described.modules.some((m) => m.id === 'email' && m.state === 'active')) {
          const ca = schema.channelAccount;
          const [boxes] = await ctx.tx.select({ n: count() }).from(ca).where(ne(ca.status, 'disconnected'));
          if ((boxes?.n ?? 0) === 0) {
            todo.push({
              what: 'No mailbox is connected, so no email can be sent',
              how: 'mailboxes.connect (or in the web app: Settings, Tools & integrations)',
              toolId: 'email',
            });
          }
        }
        if (!aiOk) {
          todo.push({
            what: aiRow?.meta ? 'The saved AI key was rejected by its provider' : 'No AI provider is set for drafting inside the app (optional when an assistant writes)',
            how: 'ai.configure with { "provider": "<id from ai.providers>", "apiKey": "<key>" }',
            toolId: null,
          });
        }
        return {
          ...described,
          ai: { configured: !!aiRow?.meta, provider: aiRow?.meta ? vendorOf(aiRow.meta).name : null, model: aiRow?.meta?.model ?? null, status: aiRow?.status ?? null },
          todo,
          starterSet: profile ? { profile, missing: missingFromStarterSet(profile, described.modules) } : null,
        };
      },
    }),
  ];
}
