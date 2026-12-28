import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import { OPTION_RESOURCE, OptionsPage, ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { schema } from '@ztr/db';
import { putCredential } from '../credentials/broker.js';
import { acceptSecret } from '../credentials/entry.js';
import { credentialFields, credentialValue } from '../credentials/fields.js';
import { emitEvent } from '../registry/events.js';
import type { ExecuteDeps } from '../registry/execute.js';
import type { WebhookRegistry } from '../ingress/webhooks.js';
import type { PrivacyHookList } from '../privacy/hooks.js';
import { registerConditionalSpend, updatesAtOnce } from '../registry/approval.js';
import { FILES_MISSING, filesMissingError, toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';
import { afterToolCodeLoaded, codeLeftBehind, recycleScheduled } from '../tools/memory-guard.js';
import { listToolOptions } from '../tools/options.js';
import { ToolResolveInput, ToolResolveOutput, resolveTools } from '../tools/resolve.js';
import { loadTool, prepareTool, unloadUnusedTool, type LoaderDeps } from '../tools/loader.js';
import {
  ConnectionView as ToolConnectionView,
  ToolListItem,
  ToolStatusView,
  ProbeResult,
  acknowledgeToolRisk,
  checkTool,
  deepProbeCost,
  configureTool,
  connectProvider,
  disconnectProvider,
  setDefaultProvider,
  installTool,
  listToolsDetailed,
  toolCredentialName,
  toolStatus,
  vendorConnections,
  vendorCredentialName,
  setToolPaused,
  completeModule,
  lockModule,
  uninstallModule,
  upgradeTool,
  type LifecycleLoader,
} from '../tools/lifecycle.js';

const ToolId = z.string().regex(/^[a-z][a-z0-9-]{1,40}$/, 'a tool id');
const Version = z.string().min(1).max(64);

export const ToolListInput = z.object({});
export const ToolListOutput = z.object({
  modules: z.array(ToolListItem),
  /** False when a non-bundled index is unsigned, or any index's signature does not verify: browsing works, installs are refused. */
  registryTrusted: z.boolean(),
  /** `registry_unsigned` or `registry_signature_invalid` when `registryTrusted` is false. */
  registryUntrustedReason: z.string().nullable(),
  /** More than one workspace on this server: they share one version of each module, the newest installed. */
  severalWorkspaces: z.boolean(),
  /**
   * The list the modules come from: its date (null when it has none), whether it came with this version of
   * ProjectZTR (`image`) or core found a newer one since (`live`), and whether it is more than six months old.
   */
  list: z.object({ date: z.iso.datetime().nullable(), source: z.enum(['image', 'live']), old: z.boolean() }),
});
export const ToolIdInput = z.object({ id: ToolId });
export const ToolInstallInput = z.object({ id: ToolId, version: Version.optional() });
/** An action an install made available (registered by the tool, not hidden from MCP). */
export const NewActionView = z.object({ id: z.string(), title: z.string(), effects: z.array(z.string()) });
/** `tools.install`: the tool's status plus the actions it added, usable at once through the meta tools. */
export const ToolInstallOutput = ToolStatusView.extend({ newActions: z.array(NewActionView) });
export { ToolResolveInput, ToolResolveOutput };
/** A person's yes to the permissions an updated module waits for: the names as `newPermissions` gives them. Assistants are refused. */
const AllowNewPermissions = z.array(z.string().min(1).max(300)).max(500).optional();
export const ToolConfigureInput = z.object({
  id: ToolId,
  /** Omitted: the tool's `recommendedProviderId`. */
  providerId: z.string().min(1).max(64).optional(),
  settings: z.unknown().optional(),
  /** Name of a credential stored with `credentials.set`; never the value. */
  credentialName: z.string().min(1).max(100).optional(),
  allowNewPermissions: AllowNewPermissions,
});
export const ToolConnectInput = z
  .object({
    id: ToolId,
    /** Omitted: the tool's default provider, else its `recommendedProviderId`. */
    providerId: z.string().min(1).max(64).optional(),
    /** The provider's own settings (merged into what is saved for it). */
    settings: z.unknown().optional(),
    /** The key, for a provider whose key is one value. Omitted when the key is already saved. */
    apiKey: z.string().min(1).max(65_536).optional(),
    /** For a key with several parts: field name to value (the error of a first call lists the fields). */
    values: z.record(z.string(), z.string().max(65_536)).optional(),
    /** Also make it the tool's default (used first). A tool without a default always takes the new one. */
    makeDefault: z.boolean().optional(),
    allowNewPermissions: AllowNewPermissions,
  })
  .refine((i) => !(i.apiKey !== undefined && i.values !== undefined), 'give apiKey or values, not both');
/** `tools.connect`: the tool as `tools.status` shows it, plus the connection just made. */
export const ToolConnectOutput = ToolStatusView.extend({
  connection: ToolConnectionView,
  /** The provider's free test call after a passing check; null when it has none or the check did not run. */
  probe: ProbeResult.nullable().optional(),
});
export const ToolProviderInput = z.object({ id: ToolId, providerId: z.string().min(1).max(64) });
export const ToolCheckInput = z.object({
  id: ToolId,
  /** Omitted: the default provider. */
  providerId: z.string().min(1).max(64).optional(),
  /** Also run the provider's test call when it costs money (behind the spend gate: approval_required with its maximum cost for keys). */
  deep: z.boolean().optional(),
});
/** `tools.check`: the tool as `tools.status` shows it, plus what the provider's test call did. */
export const ToolCheckOutput = ToolStatusView.extend({ probe: ProbeResult.nullable() });
export const ToolUpgradeInput = z.object({ id: ToolId, version: Version.optional() });
export const ToolUninstallInput = z.object({ id: ToolId, purgeData: z.boolean() });
export const ToolUninstallOutput = z.object({ id: z.string(), uninstalled: z.boolean(), purged: z.boolean() });
/** `tools.options`: one page of a named provider's own list (`resource`), for a field that offers choices. */
export const ToolOptionsInput = z.object({
  id: ToolId,
  providerId: z.string().min(1).max(64),
  resource: z.string().regex(OPTION_RESOURCE),
  search: z.string().max(200).optional(),
  cursor: z.string().max(500).optional(),
  dependencies: z.record(z.string(), z.union([z.string().max(200), z.number()])).optional(),
});
export const ToolOptionsOutput = OptionsPage;
export const ToolRiskAckInput = z.object({ id: ToolId, providerId: z.string().min(1).max(64) });
export const ToolRiskAckOutput = z.object({
  toolId: z.string(),
  providerId: z.string(),
  acknowledgedAt: z.date(),
  acknowledgedBy: z.string(),
  /** False when the provider was already acknowledged (the first record is kept). */
  created: z.boolean(),
  state: ToolStatusView.shape.state,
});
export { ToolStatusView, ToolConnectionView };

/**
 * `tools.*`. Mutations carry only the `admin` effect: the executor requires owner/admin, and
 * the operator scope over MCP. The ztr_owner database and registry env come from
 * `deps.tools` when the caller supplies it, else from the process environment on first use.
 */
export function toolActions(
  deps: ExecuteDeps & { modules?: ToolRuntime; webhooks?: WebhookRegistry; hooks?: PrivacyHookList },
): ActionDef<any, any>[] {
  const rt = (): ToolRuntime => deps.modules ?? toolRuntimeFromEnv();
  // install / upgrade load the tool into this registry; uninstall unloads it when unused.
  // `onPrepared` hears which actions an update is about to bring: they are registered only once it is saved.
  const loader = (onPrepared?: (actions: readonly ActionDef<any, any>[]) => void): LifecycleLoader => {
    const ld: LoaderDeps = {
      db: deps.db,
      registry: deps.registry,
      modules: rt(),
      exec: deps,
      ...(deps.webhooks ? { webhooks: deps.webhooks } : {}),
      ...(deps.hooks ? { hooks: deps.hooks } : {}),
      ...(deps.clock ? { clock: deps.clock } : {}),
    };
    return {
      load: (id, version) => loadTool(ld, id, version),
      async prepare(id, version) {
        const next = await prepareTool(ld, id, version);
        onPrepared?.(next.actions);
        return {
          swap() {
            next.swap();
            // The replaced version stays in memory: restart cleanly before a bulk upgrade fills the heap.
            codeLeftBehind();
            afterToolCodeLoaded();
          },
        };
      },
      unloadUnused(id, keepPrivacy) {
        codeLeftBehind();
        return unloadUnusedTool(ld, id, keepPrivacy);
      },
    };
  };
  const admin = { effects: ['admin' as const], permissions: ['modules:manage'], idempotent: false, mcp: 'listed' as const };

  const check = defineAction({
    id: 'tools.check',
    version: 1,
    title: 'Check tool',
    description:
      'Admin only: runs a connected provider\'s health check (the default one when providerId is left out) and records the result. ' +
      'When the provider has a free test call (one small real request), it runs after a passing check; a failing one marks the connection failed with the reason. ' +
      'A test call that costs money runs only with deep: true: for a key or agent that returns approval_required with its maximum cost, and runs once a person approves it. ' +
      'The result carries probe (ran, paid, maxMicros, ok, message), or null when the provider has no test call.',
    input: ToolCheckInput,
    output: ToolCheckOutput,
    effects: ['admin', 'spend'],
    permissions: ['modules:manage'],
    idempotent: false,
    mcp: 'listed',
    async estimateCost(ctx, input) {
      const p = await deepProbeCost(ctx.tx, rt(), input);
      return {
        maxMicros: p?.maxMicros ?? 0,
        ...(p?.billing === 'credits' ? { moneyMicros: 0 } : {}),
        currency: 'USD',
        basis: p ? `one test call of ${p.toolId} (${p.providerId})${p.basis ? `: ${p.basis}` : ''}` : 'a health check, no paid test call',
      };
    },
    handler: (ctx, input) => checkTool(ctx, rt(), input, deps.db),
  });
  // Spends only with deep: true on a provider whose test call costs money; every other check runs
  // as before (admin only). The handler refuses a paid test call that no approval covers.
  registerConditionalSpend(check, async (tx, input) => (await deepProbeCost(tx, rt(), input as z.infer<typeof ToolCheckInput>)) !== null);

  /** While a clean restart is on its way, new tool code waits for the fresh process (nothing is cut off mid-way). */
  const refuseWhileRestarting = (): void => {
    if (recycleScheduled()) {
      throw new ZtrError('unavailable', 'core is restarting to free memory after tool upgrades; try again in a few seconds', { retryAfterMs: 15_000 });
    }
  };

  return [
    defineAction({
      id: 'tools.list',
      version: 1,
      title: 'List tools',
      description: 'Every registry tool merged with this workspace\'s installs, with state and reason. An assistant gets it in short: tools.status { id } has the providers of a tool and its recommendedProviderId, which configuring without a choice uses.',
      input: ToolListInput,
      output: ToolListOutput,
      effects: ['read'],
      permissions: ['modules:read'],
      idempotent: true,
      async handler(ctx) {
        return await listToolsDetailed(ctx, rt());
      },
    }),
    defineAction({
      id: 'tools.status',
      version: 1,
      title: 'Tool status',
      description: 'One tool: state, reason, version, provider, last health check and last error. Names its recommendedProviderId, which configuring without a choice uses.',
      input: ToolIdInput,
      output: ToolStatusView,
      effects: ['read'],
      permissions: ['modules:read'],
      idempotent: true,
      handler: (ctx, input) => toolStatus(ctx, rt(), input),
    }),
    defineAction({
      id: 'tools.options',
      version: 1,
      title: "List a provider's choices",
      description:
        'Lists what one connected provider offers for a setting or filter (its accounts, campaigns, lists): one page of up to 50 { value, label } choices and nextCursor (null on the last page). ' +
        'Use it instead of asking the human for an id. Only the provider named answers, never another one; only a list the provider declares (resource), each a free read at the vendor. ' +
        'search narrows the list, cursor is the nextCursor of the previous page, dependencies carries values the list depends on (for example the account just picked). ' +
        'Works for a connection whose key is saved but not checked yet. Errors: not_found (no such provider on the tool), invalid_input (no such list), needs_key, auth_expired, ' +
        'forbidden (the vendor refused, or the account risk is not accepted), unavailable (the vendor failed). The key is never returned.',
      input: ToolOptionsInput,
      output: ToolOptionsOutput,
      effects: ['read'],
      permissions: ['modules:manage'],
      idempotent: true,
      mcp: 'listed',
      handler: (ctx, input) => listToolOptions(ctx, rt(), input),
    }),
    defineAction({
      id: 'tools.install',
      version: 1,
      title: 'Install tool',
      description:
        'Admin only: fetches, verifies and installs a first-party tool from the trusted registry, then saves its recommendedProviderId: a keyless provider turns it active, a keyed one leaves it needs_key (its key is the vendor key vendor.<vendor>, the vendor tools.status shows for the provider; no check until the key is there); a risk "high" recommendation is never applied. Idempotent. ' +
        'A module comes with its parts: VoyCiv (voyciv) is part of Cold Email (sequencers), and either id installs both. note says when the other one could not be installed.',
      input: ToolInstallInput,
      output: ToolInstallOutput,
      ...admin,
      handler: async (ctx, input) => {
        refuseWhileRestarting();
        const before = new Set(deps.registry.list().map((d) => d.id));
        const prepared: ActionDef<any, any>[][] = [];
        const ld = loader((actions) => prepared.push([...actions]));
        await lockModule(ctx.tx, input.id);
        // The one asked for first: when it fails, the call fails and nothing was installed.
        const view = await installTool(ctx, rt(), input, ld);
        const { note } = await completeModule(ctx, rt(), input.id, ld);
        // Files that were missing come back as an update: its swap looks at the memory itself.
        if (prepared.length === 0) afterToolCodeLoaded();
        const newActions = [...deps.registry.list(), ...prepared.flat()]
          .filter((d) => !before.has(d.id) && d.mcp !== 'hidden')
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((d) => ({ id: d.id, title: d.title, effects: [...d.effects] }));
        return { ...view, ...(note === undefined ? {} : { note }), newActions };
      },
    }),
    defineAction({
      id: 'tools.resolve',
      version: 1,
      title: 'Find the tool for a job',
      description:
        'Read: from exactly one of capability (for example prospecting, email_sender, inbox_channel:telegram, people.search@1), goal (find_prospects, launch_campaign, handle_replies) or query (free text) ' +
        'to the active tools that already do it (active: toolId, providerId) and the candidates to set up, the preferred first. Each candidate names its recommended provider (vendor, needsKey, keySaved, risk, signupUrl), ' +
        'the calls to make in order (steps: manage_tools install, then connect, flat { operation, ...input }) and human: what a person must supply first (a key, accepting a high account risk in the web app, ' +
        'or fixing an untrusted registry, in which case there is no install step), or null. Never returns a key value.',
      input: ToolResolveInput,
      output: ToolResolveOutput,
      effects: ['read'],
      permissions: ['modules:manage'],
      idempotent: true,
      mcp: 'listed',
      handler: (ctx, input) => resolveTools(ctx, rt(), input),
    }),
    defineAction({
      id: 'tools.configure',
      version: 1,
      title: 'Configure tool',
      description:
        'Admin only: connects this provider and makes it the default in place of the previous default (other connections stay), with its settings and the credential name, then runs the health check. Without a providerId the tool\'s recommendedProviderId is used. To add a provider next to the default, use tools.connect.',
      input: ToolConfigureInput,
      output: ToolStatusView,
      ...admin,
      handler: (ctx, input) => configureTool(ctx, rt(), input),
    }),
    defineAction({
      id: 'tools.connect',
      version: 1,
      title: 'Connect a provider',
      description:
        'Admin only: connects one provider of an installed tool, next to the ones already connected, and runs its check. A tool can have several connected providers; ' +
        'the default one is used first, the others when it fails. Give apiKey (or values for a key with several parts) to save the key encrypted in the same call: ' +
        'as the vendor key vendor.<vendor> (one key per vendor, used by that vendor\'s provider in every tool), or under tool.<id>.<provider> when this tool already has its own key there. ' +
        'A new vendor key the check refuses never replaces one that works (invalid_input, the previous key is kept). ' +
        'Leave both out when the key is already saved or the provider needs none. settings are the provider\'s own settings. ' +
        'makeDefault: true also makes it the default (a tool without a default takes it anyway). ' +
        'allowNewPermissions is for a person only, who allows what an updated tool newly asks for. Returns the tool with connections[] and the connection just made. ' +
        'The key is never returned. The tool must be installed (tools.install).',
      input: ToolConnectInput,
      output: ToolConnectOutput,
      effects: ['admin' as const],
      permissions: ['modules:manage', 'credentials:manage'],
      idempotent: false,
      mcp: 'listed' as const,
      async handler(ctx, input) {
        await acceptSecret(ctx, input.apiKey ?? input.values);
        const st = await toolStatus(ctx, rt(), { id: input.id });
        if (st.state === 'available') {
          throw new ZtrError('invalid_input', `tool "${input.id}" is not installed`, { hint: `run tools.install with { "id": "${input.id}" } first` });
        }
        if (st.reason === FILES_MISSING && st.providers.length === 0) throw filesMissingError();
        const providerId = input.providerId ?? st.providerId ?? st.recommendedProviderId;
        const provider = st.providers.find((p) => p.id === providerId);
        if (!provider) {
          throw new ZtrError('invalid_input', `tool "${input.id}" has no provider "${providerId ?? ''}"`, { providers: st.providers.map((p) => p.id) });
        }
        // A typed key replacing a vendor key that works somewhere: refused by this check, it is not kept.
        let keepWorkingVendorKey = false;
        if (provider.needsKey) {
          const own = toolCredentialName(input.id, provider.id);
          const vendorName = vendorCredentialName(provider.vendor);
          const typedKey = input.apiKey !== undefined || input.values !== undefined;
          // Already saved: the tool's own key, or the vendor's key (`vendor.<vendor>`), which serves every tool.
          const existing = (
            await ctx.tx.select({ name: schema.credential.name }).from(schema.credential).where(inArray(schema.credential.name, [own, vendorName]))
          ).map((r) => r.name);
          const saved = !typedKey && existing.length > 0;
          // A typed key replaces the tool's own key when it has one; else it is the vendor's key.
          const name = existing.includes(own) ? own : vendorName;
          if (typedKey && name === vendorName && existing.includes(vendorName)) {
            keepWorkingVendorKey = (await vendorConnections(ctx.tx, rt(), provider.vendor)).tools.some((t) => !t.ownKey && t.state === 'active');
          }
          if (!saved) {
            const fields = credentialFields(provider.credentialSchema);
            const secretFields = fields.filter((f) => f.required);
            const typed = input.values ?? (input.apiKey !== undefined && secretFields.length <= 1 ? { [(secretFields[0] ?? fields[0]!).name]: input.apiKey } : {});
            const { value, meta } = credentialValue(fields, typed);
            await putCredential(ctx.tx, { name, kind: 'api_key', value, ...(meta ? { meta } : {}) });
            await emitEvent(ctx.tx, ctx.workspaceId, {
              type: 'credential.set',
              actor: ctx.principal.id,
              entityType: 'credential',
              entityId: name,
              payload: { name, kind: 'api_key', via: ctx.principal.via },
            });
          }
        }
        let probe: ProbeResult | null = null;
        const view = await connectProvider(
          ctx,
          rt(),
          { id: input.id, providerId: provider.id, ...(input.settings !== undefined ? { settings: input.settings } : {}), allowNewPermissions: input.allowNewPermissions },
          { ...(input.makeDefault ? { makeDefault: true } : {}), onProbe: (p) => (probe = p) },
        );
        const connection = view.connections.find((c) => c.providerId === provider.id);
        if (!connection) throw new ZtrError('unavailable', `provider "${provider.id}" of tool "${input.id}" was not connected`);
        if (keepWorkingVendorKey && connection.state === 'failed') {
          // Throwing rolls the whole action back: the previous vendor key and every connection stay.
          throw new ZtrError(
            'invalid_input',
            `The new ${provider.vendor} key did not work: ${connection.message ?? 'the check failed'}. Your previous key is kept, so the tools that use it keep working.`,
            { kept: true, toolId: input.id, providerId: provider.id },
          );
        }
        return { ...view, connection, probe };
      },
    }),
    defineAction({
      id: 'tools.disconnect',
      version: 1,
      title: 'Disconnect a provider',
      description:
        'Admin only: removes one connected provider of an installed tool. Its saved key stays (credentials.delete removes it). When it was the default, the next working connection becomes the default; ' +
        'without any connection left the tool is installed but not set up until a provider is connected again.',
      input: ToolProviderInput,
      output: ToolStatusView,
      ...admin,
      handler: (ctx, input) => disconnectProvider(ctx, rt(), input),
    }),
    defineAction({
      id: 'tools.set_default',
      version: 1,
      title: 'Set the default provider',
      description: 'Admin only: makes a connected provider the tool\'s default, the one used first. Connect it first (tools.connect).',
      input: ToolProviderInput,
      output: ToolStatusView,
      ...admin,
      handler: (ctx, input) => setDefaultProvider(ctx, rt(), input),
    }),
    defineAction({
      id: 'tools.acknowledge_risk',
      version: 1,
      title: 'Acknowledge provider risk',
      description:
        'A person only (web app): records that this workspace accepts the risk of a provider marked risk "high" (e.g. account restrictions on LinkedIn or WhatsApp automation). Until then tools.configure refuses that provider and the core never uses it. Agents, API keys, operator keys and tools are refused.',
      input: ToolRiskAckInput,
      output: ToolRiskAckOutput,
      effects: ['admin'],
      permissions: ['modules:manage'],
      idempotent: true,
      mcp: 'hidden',
      handler: (ctx, input) => acknowledgeToolRisk(ctx, rt(), input),
    }),
    check,
    defineAction({
      id: 'tools.pause',
      version: 1,
      title: 'Pause tool',
      description: 'Admin only: pauses a tool; its actions refuse with tool_inactive.',
      input: ToolIdInput,
      output: ToolStatusView,
      ...admin,
      handler: (ctx, input) => setToolPaused(ctx, rt(), input, true),
    }),
    defineAction({
      id: 'tools.resume',
      version: 1,
      title: 'Resume tool',
      description: 'Admin only: resumes a tool paused by a user.',
      input: ToolIdInput,
      output: ToolStatusView,
      ...admin,
      handler: (ctx, input) => setToolPaused(ctx, rt(), input, false),
    }),
    defineAction({
      id: 'tools.upgrade',
      version: 1,
      title: 'Upgrade tool',
      description:
        'Admin only: upgrades to a newer version (default latest). When an assistant asks for it, a person is asked first: the call gives an approval to show them, and nothing changes before their yes. ' +
        'On failure the old version stays. A version that asks for new permissions stays paused until a person allows them in the web app (Connect); newPermissions names them. ' +
        'It updates this one tool; what is missing of its module (Cold Email and its part VoyCiv) is installed with it, and note says when that did not work.',
      input: ToolUpgradeInput,
      output: ToolStatusView,
      ...admin,
      handler: async (ctx, input) => {
        refuseWhileRestarting();
        // An approved call names its version. Without one, a caller who has to ask is here only because the
        // gate found nothing to update.
        const unseen = input.version === undefined && !updatesAtOnce(ctx.principal, false);
        const ld = loader();
        await lockModule(ctx.tx, input.id);
        const view = await upgradeTool(ctx, rt(), { ...input, ...(unseen ? { onlyInstalled: true } : {}) }, ld);
        const { added, note } = await completeModule(ctx, rt(), input.id, ld);
        if (added.length > 0) afterToolCodeLoaded();
        return { ...view, ...(note === undefined ? {} : { note }) };
      },
    }),
    defineAction({
      id: 'tools.uninstall',
      version: 1,
      title: 'Uninstall tool',
      description:
        'Admin only: uninstalls a tool and cancels its jobs. purgeData also deletes its data, schema and credential. A tool that waits for new permissions is removed only by a person. ' +
        'A module goes with its parts: removing Cold Email (sequencers) also removes VoyCiv, and with purgeData the data of both, so name both when you ask the person. VoyCiv alone is not removed: disconnect it.',
      input: ToolUninstallInput,
      output: ToolUninstallOutput,
      ...admin,
      handler: (ctx, input) => uninstallModule(ctx, rt(), input, loader()),
    }),
  ];
}
