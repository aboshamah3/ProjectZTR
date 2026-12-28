// Step 6 `configure`: one sub-step per installed tool that is not `active`. Choose the
// provider (code or API where both exist), then give the key now (a one-time secret link the
// human fills in) or later (`key: 'later'` leaves the tool `needs_key`, so its panels stay out
// of the CRM). A tool whose key has arrived is checked with `tools.check`. A tool can have
// several connected providers (`connections`); it counts as configured while any of them is
// active. The step never connects a provider on its own: install connected the recommended one,
// and a person or agent picks any other here.
import { z } from 'zod';
import { ZtrError, toJsonSchema } from '@ztr/sdk';
import { AI_LINK_REQUEST } from './ai-key.js';
import { installedSelection } from './install.js';
import { parseStepInput, type WizardCtx, type WizardStep } from '../engine.js';
import { toolCredentialName, vendorCredentialName } from '../../tools/lifecycle.js';

export const ConfigureInput = z
  .object({
    toolId: z.string().min(1).max(64),
    providerId: z.string().min(1).max(64).optional(),
    key: z.enum(['now', 'later']).default('now'),
  })
  .strict();
const INPUT_SCHEMA = toJsonSchema(ConfigureInput, 'input');

/** `workspace_settings.wizard.configure`: tools whose key the user will give later. */
export const ConfigureState = z.object({ later: z.array(z.string()) });

interface Provider {
  id: string;
  mode: 'code' | 'api' | 'sidecar';
  needsKey: boolean;
  recommended?: boolean;
  recommendedReason?: string | null;
  signupUrl?: string | null;
}
interface ListItem {
  id: string;
  name: string;
  state: string;
  reason: string;
  providers: Provider[];
  recommendedProviderId?: string | null;
}
interface Connection {
  providerId: string;
  state: string;
  message: string | null;
  default: boolean;
}
interface Status {
  id: string;
  name: string;
  state: string;
  reason: string;
  providerId: string | null;
  credentialName: string | null;
  /** Each provider with its vendor (`tools.status`): a keyed provider's key is `vendor.<vendor>`. */
  providers?: { id: string; vendor?: string }[];
  lastError: string | null;
  /** Every connected provider, the default first (`tools.status`). */
  connections?: Connection[];
}

/** A connection as the view shows it. */
const connectionOf = (c: Connection) => ({ providerId: c.providerId, state: c.state, message: c.message, default: c.default });

/** "hunter (needs_key: API key required), builtin (active)": the tool's connections, for instructions. */
const describeConnections = (cs: Connection[]) =>
  cs.map((c) => `${c.providerId} (${c.state}${c.message ? `: ${c.message}` : ''}${c.default ? ', default' : ''})`).join(', ');

/** The tool's recommended provider: the manifest's choice, never inferred from provider order. */
function recommendedOf(item: ListItem | undefined, providers: Provider[]): string | undefined {
  const id = item?.recommendedProviderId ?? providers.find((p) => p.recommended)?.id;
  return id && providers.some((p) => p.id === id) ? id : undefined;
}

/** Credential name the wizard uses for a tool provider's own API key (install uses it too). */
export { toolCredentialName };

async function later(ctx: WizardCtx): Promise<string[]> {
  const parsed = ConfigureState.safeParse((await ctx.state()).configure);
  return parsed.success ? parsed.data.later : [];
}

async function listItem(ctx: WizardCtx, id: string): Promise<ListItem | undefined> {
  const listed = await ctx.action.run<Record<string, never>, { modules: ListItem[] }>('tools.list', {});
  return listed.modules.find((m) => m.id === id);
}

const status = (ctx: WizardCtx, id: string) => ctx.action.run<{ id: string }, Status>('tools.status', { id });

/**
 * Current state of every installed selected tool that is not an unused part of its module. A tool with a provider chosen whose
 * prerequisites are met but that has not been checked yet (`installed`) is checked first.
 */
async function refresh(ctx: WizardCtx): Promise<Status[]> {
  const out: Status[] = [];
  for (const m of await installedSelection(ctx)) {
    if (m.unused) continue;
    let s = await status(ctx, m.id);
    if (s.providerId && s.state === 'installed') s = await ctx.action.run<{ id: string }, Status>('tools.check', { id: m.id });
    out.push(s);
  }
  return out;
}

const pendingOf = (all: Status[], deferred: string[]) => all.filter((s) => s.state !== 'active' && !deferred.includes(s.id));

/**
 * The `secrets_request_link` arguments for the key a tool waits for: the vendor key
 * (`vendor.<vendor>`, one key for that vendor's provider in every tool). A tool in `needs_key`
 * has neither that key nor one of its own, so the vendor key is the one to ask for.
 */
function linkRequestFor(s: Status): Record<string, unknown> {
  if (s.reason === 'AI key required') return { ...AI_LINK_REQUEST };
  const providerId = s.providerId ?? 'default';
  const vendor = s.providers?.find((p) => p.id === providerId)?.vendor ?? providerId;
  return {
    credentialName: vendorCredentialName(vendor),
    kind: 'api_key',
    label: `${s.name} API key`,
    fields: [{ name: 'api_key', label: 'API key', secret: true }],
  };
}

export const configureStep: WizardStep = {
  id: 'configure',
  canSkip: true,
  async isComplete(ctx) {
    if (((await ctx.state()).skipped ?? []).includes('configure')) return true;
    return pendingOf(await refresh(ctx), await later(ctx)).length === 0;
  },
  async view(ctx) {
    const all = await refresh(ctx);
    const deferred = await later(ctx);
    const modules = all.map((s) => ({ id: s.id, name: s.name, state: s.state, reason: s.reason, keyLater: deferred.includes(s.id) }));
    const [cur] = pendingOf(all, deferred);
    if (!cur) {
      return {
        title: 'Configure tools',
        instructions:
          all.length === 0
            ? 'No tool needs configuring.'
            : 'Every installed tool is configured. Tools marked keyLater wait for their key and stay hidden until it is given.',
        inputSchema: INPUT_SCHEMA,
        status: 'complete',
        summary: { modules },
      };
    }
    const item = await listItem(ctx, cur.id);
    const providers = (item?.providers ?? []).filter((p) => p.mode !== 'sidecar');
    const recommendedId = recommendedOf(item, providers);
    const ordered = [...providers.filter((p) => p.id === recommendedId), ...providers.filter((p) => p.id !== recommendedId)];
    const connections = cur.connections ?? [];
    const base = {
      toolId: cur.id,
      name: cur.name,
      state: cur.state,
      reason: cur.reason,
      providerId: cur.providerId,
      connections: connections.map(connectionOf),
    };
    const connectedNote =
      connections.length > 1 ? ` Connected providers: ${describeConnections(connections)}; the tool works once any of them is active.` : '';
    const options = ordered.map((p) => {
      const recommended = p.id === recommendedId;
      const conn = connections.find((c) => c.providerId === p.id);
      return {
        id: p.id,
        label: `${p.id} (${p.mode === 'code' ? 'code' : 'API'})${recommended ? ' (recommended)' : ''}`,
        description: p.needsKey ? 'needs an API key' : 'no key of its own',
        recommended,
        ...(recommended && p.recommendedReason ? { recommendedReason: p.recommendedReason } : {}),
        ...(p.signupUrl ? { signupUrl: p.signupUrl } : {}),
        connected: conn !== undefined,
        ...(conn ? { connection: connectionOf(conn) } : {}),
      };
    });
    if (cur.providerId && cur.state === 'needs_key') {
      // Install saved the recommended provider; it waits for its key. Another provider can still be chosen.
      return {
        title: `Configure ${cur.name}: key`,
        instructions:
          `This tool runs on "${cur.providerId}" and waits for its key.${connectedNote} Never paste a key into chat or into this wizard: an agent calls secrets_request_link ` +
          'with summary.linkRequest and gives the human the returned URL. This step waits until the key is saved. ' +
          `Or submit { toolId: "${cur.id}", key: "later" } to give it later; the tool then stays needs_key and hidden from the CRM.` +
          (options.length > 1 ? ` Or submit { toolId: "${cur.id}", providerId } with another of the options to run it differently.` : ''),
        inputSchema: INPUT_SCHEMA,
        options,
        status: 'waiting',
        summary: { current: base, linkRequest: linkRequestFor(cur), modules, recommendedProviderId: recommendedId ?? null },
      };
    }
    return {
      title: `Configure ${cur.name}`,
      instructions:
        (cur.lastError ? `The last check failed: ${cur.lastError}. ` : '') +
        (connectedNote ? `${connectedNote.trim()} ` : '') +
        `Choose how ${cur.name} runs: submit { toolId: "${cur.id}", providerId, key: "now" | "later" }. ` +
        'Code providers run here and need no key; API providers need your key, which you give now through a secret link or later.' +
        (recommendedId ? ` The recommended provider is "${recommendedId}" and is used when you submit no providerId.` : ''),
      inputSchema: INPUT_SCHEMA,
      options,
      status: 'needs_input',
      summary: { current: base, modules, recommendedProviderId: recommendedId ?? null },
    };
  },
  async submit(ctx, input) {
    const v = parseStepInput('configure', ConfigureInput, input);
    if (!(await installedSelection(ctx)).some((m) => m.id === v.toolId)) {
      throw new ZtrError('invalid_input', `tool "${v.toolId}" is not one of the installed tools`, { fields: ['toolId'] });
    }
    const s = await status(ctx, v.toolId);
    const item = await listItem(ctx, v.toolId);
    const providers = item?.providers ?? [];
    const providerId = v.providerId ?? s.providerId ?? recommendedOf(item, providers);
    if (!providerId) {
      throw new ZtrError('invalid_input', `choose a provider for "${v.toolId}"`, { providers: providers.map((p) => p.id) });
    }
    if (providerId !== s.providerId) {
      const needsKey = providers.find((p) => p.id === providerId)?.needsKey ?? false;
      await ctx.action.run('tools.configure', {
        id: v.toolId,
        providerId,
        ...(needsKey ? { credentialName: toolCredentialName(v.toolId, providerId) } : {}),
      });
    }
    const deferred = new Set(await later(ctx));
    if (v.key === 'later') deferred.add(v.toolId);
    else deferred.delete(v.toolId);
    await ctx.patch({ configure: { later: [...deferred] } });
  },
};
