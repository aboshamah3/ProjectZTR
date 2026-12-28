import { asc } from 'drizzle-orm';
import { z } from 'zod';
import { defineAction, isUnusedMember, remedyFor, type ActionDef, type Remedy } from '@ztr/sdk';
import { schema } from '@ztr/db';
import { vendorOf } from '@ztr/ai';
import type { ExecuteDeps } from '../registry/execute.js';
import { listCredentials } from '../credentials/broker.js';
import { AI_CREDENTIAL, aiCredentialRow } from '../ai/service.js';
import { defaultClientCredential } from '../email/oauth.js';
import { toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';
import { ConnectionView as ToolConnectionView, listToolsDetailed, toolStatus } from '../tools/lifecycle.js';
import { loadWizardState } from '../wizard/engine.js';
import { destinationView, listDestinations } from '../notifications/store.js';
import { TELEGRAM_CREDENTIAL } from '../notifications/telegram.js';
import { DEFAULT_PROFILE, STARTER_SETS, TOOL_REASONS } from '../wizard/starter-sets.js';

/** `Remedy` (`@ztr/sdk` states.ts) as it crosses the wire. */
export const RemedySchema: z.ZodType<Remedy> = z.union([
  z.object({ kind: z.literal('enable'), toolId: z.string() }),
  z.object({ kind: z.literal('connect'), toolId: z.string(), credentialName: z.string(), provider: z.string() }),
  z.object({ kind: z.enum(['recheck', 'resume']), toolId: z.string() }),
  z.object({ kind: z.literal('reconnect'), toolId: z.string(), mailboxId: z.string().optional() }),
  z.object({ kind: z.literal('upgrade'), toolId: z.string() }),
  z.object({ kind: z.literal('none') }),
]);

export const ConnectionView = z.object({
  /** `tool:<id>`, `mailbox:<id>`, `ai`, `oauth:<google|microsoft>` or `notify:<destination id>`. */
  id: z.string(),
  /** `oauth`: your own Google or Microsoft app registration, used to sign mailboxes in. `notify`: a notification destination. */
  kind: z.enum(['tool_key', 'mailbox', 'ai_key', 'oauth', 'notify']),
  title: z.string(),
  usedFor: z.string(),
  toolId: z.string().nullable(),
  /** The credential's name (never its value); null for a mailbox. */
  credentialName: z.string().nullable(),
  status: z.enum(['connected', 'missing', 'failed', 'needs_reauth']),
  detail: z.string(),
  checkedAt: z.string().nullable(),
  remedy: RemedySchema,
  /** A tool's connected providers (default first, as `tools.status` shows them); empty for every other row. */
  connections: z.array(ToolConnectionView),
});
export type ConnectionView = z.infer<typeof ConnectionView>;

export const ConnectionListInput = z.object({});
export const ConnectionListOutput = z.object({
  connections: z.array(ConnectionView),
  /** Tools the workspace's starter set recommends that are not installed yet (Settings, "Recommended, not installed"). */
  recommended: z.array(z.object({ toolId: z.string(), name: z.string(), why: z.string() })),
});

const iso = (d: Date | string | null | undefined): string | null => {
  if (!d) return null;
  const t = d instanceof Date ? d : new Date(d);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);


/**
 * `connections.list`: every connection the workspace depends on, in one table, each with the one
 * thing to do about it (`remedy`, computed with the same `remedyFor` the web app uses). Joins the
 * stored credentials (names and status only), `tools.list` / `tools.status`, the mailboxes and the
 * AI key. A credential value is never read.
 */
export function connectionActions(deps: ExecuteDeps & { modules?: ToolRuntime }): ActionDef<any, any>[] {
  const rt = (): ToolRuntime => deps.modules ?? toolRuntimeFromEnv();
  return [
    defineAction({
      id: 'connections.list',
      version: 1,
      title: 'List connections',
      description:
        "Every installed tool's key, every mailbox and the AI key, with status, last check and the one remedy (connect, reconnect, re-check, resume, upgrade). A tool's row lists its connected providers in connections[] (provider, state, message, checkedAt, default). Never returns a credential value.",
      input: ConnectionListInput,
      output: ConnectionListOutput,
      effects: ['read'],
      permissions: ['modules:read', 'messages:read'],
      idempotent: true,
      async handler(ctx) {
        const creds = new Map((await listCredentials(ctx.tx)).map((c) => [c.name, c]));
        const out: ConnectionView[] = [];

        // Tools: one row per installed tool that runs on a key of its own.
        const { modules } = await listToolsDetailed(ctx, rt());
        for (const t of modules) {
          if (t.source !== 'registry' || t.state === 'available' || isUnusedMember(t, modules)) continue;
          const st = await toolStatus(ctx, rt(), { id: t.id });
          const providerId = st.providerId ?? st.recommendedProviderId;
          const provider = st.providers.find((p) => p.id === providerId) ?? null;
          // A keyless provider, or one that runs on the workspace AI key (that row is the AI key's),
          // unless another connected provider of the tool runs on a key of its own.
          const keyedConnection = st.connections.some((c) => st.providers.find((p) => p.id === c.providerId)?.needsKey === true);
          if (t.state !== 'needs_key' && !provider?.needsKey && !keyedConnection) continue;
          if (t.state === 'needs_key' && t.reason === 'AI key required') continue;
          const remedy = remedyFor({ id: t.id, state: t.state, reason: t.reason }, st);
          const credentialName = st.credentialName ?? (remedy.kind === 'connect' && remedy.credentialName ? remedy.credentialName : null);
          const cred = credentialName ? creds.get(credentialName) : undefined;
          const status: ConnectionView['status'] =
            t.state === 'active' ? 'connected' : t.state === 'paused' ? (remedy.kind === 'resume' ? 'connected' : 'failed') : 'missing';
          const detail =
            t.state === 'active'
              ? (provider?.name ?? '')
              : t.state === 'paused'
                ? remedy.kind === 'resume'
                  ? 'Paused'
                  : (st.lastError ?? t.reason)
                : t.state === 'needs_key'
                  ? `${provider?.name ?? 'Its'} key is not added yet`
                  : t.reason === 'run check'
                    ? 'Connection not checked yet'
                    : 'Not set up yet';
          out.push({
            id: `tool:${t.id}`,
            kind: 'tool_key',
            title: provider ? `${t.name} (${provider.name})` : t.name,
            usedFor: TOOL_REASONS[t.id] ?? t.summary,
            toolId: t.id,
            credentialName,
            status,
            detail,
            checkedAt: iso(st.healthCheckedAt ?? cred?.checkedAt ?? null),
            remedy,
            connections: st.connections,
          });
        }

        // Mailboxes.
        const boxes = await ctx.tx.select().from(schema.channelAccount).orderBy(asc(schema.channelAccount.address));
        for (const m of boxes) {
          const health = isObj(m.health) ? m.health : {};
          const lastError = typeof health.lastError === 'string' ? health.lastError : '';
          const signIn = m.kind === 'gmail' ? 'Google' : m.kind === 'microsoft' ? 'Microsoft' : null;
          const status: ConnectionView['status'] =
            m.status === 'needs_reauth' ? 'needs_reauth' : m.status === 'disconnected' ? 'failed' : 'connected';
          out.push({
            id: `mailbox:${m.id}`,
            kind: 'mailbox',
            title: m.displayName ? `${m.displayName} <${m.address}>` : m.address,
            usedFor: 'Sending email and reading replies',
            toolId: null,
            credentialName: null,
            status,
            detail:
              m.status === 'needs_reauth'
                ? `The ${signIn ?? 'mailbox'} sign-in expired or was revoked`
                : m.status === 'disconnected'
                  ? lastError || 'The login was refused'
                  : m.status === 'paused'
                    ? 'Paused'
                    : '',
            checkedAt: iso(typeof health.checkedAt === 'string' ? health.checkedAt : null),
            remedy: status === 'connected' ? { kind: 'none' } : { kind: 'reconnect', toolId: m.id, mailboxId: m.id },
            connections: [],
          });
        }

        // Your own Google / Microsoft app registration, when one was entered.
        for (const p of ['google', 'microsoft'] as const) {
          const c = creds.get(defaultClientCredential(p));
          if (!c) continue;
          out.push({
            id: `oauth:${p}`,
            kind: 'oauth',
            title: p === 'google' ? 'Google sign-in app' : 'Microsoft sign-in app',
            usedFor: p === 'google' ? 'Connecting Gmail mailboxes' : 'Connecting Microsoft 365 mailboxes',
            toolId: null,
            credentialName: c.name,
            status: c.status === 'invalid' ? 'failed' : 'connected',
            detail: '',
            checkedAt: iso(c.checkedAt),
            remedy: { kind: 'none' },
            connections: [],
          });
        }

        // The workspace AI key.
        const ai = await aiCredentialRow(ctx.tx);
        const configured = !!ai?.meta;
        const providerName = ai?.meta ? vendorOf(ai.meta).name : 'AI provider';
        out.push({
          id: 'ai',
          kind: 'ai_key',
          title: configured ? `AI key: ${providerName}` : 'AI key',
          usedFor: 'Drafting messages, the setup interview and AI tools',
          toolId: null,
          credentialName: AI_CREDENTIAL,
          status: !configured ? 'missing' : ai?.status === 'invalid' ? 'failed' : 'connected',
          detail: !configured ? 'No AI key yet' : ai?.status === 'invalid' ? 'The last check failed' : (ai?.meta?.model ?? ''),
          checkedAt: iso(ai?.checkedAt ?? null),
          // Entered (or replaced) on Settings, AI; `toolId` names the AI key, not a tool.
          remedy:
            !configured || ai?.status === 'invalid'
              ? { kind: 'connect', toolId: 'ai', credentialName: AI_CREDENTIAL, provider: providerName }
              : { kind: 'none' },
          connections: [],
        });

        // Notification destinations. The remedy is in `detail` (the Remedy union has no
        // notification kind): pair or verify an unverified one, test a paused one to resume it.
        for (const row of await listDestinations(ctx.tx)) {
          const v = destinationView(row);
          const where = v.channel === 'telegram' ? 'Telegram' : v.channel === 'email' ? `email ${String(v.address.to ?? '')}` : `webhook ${String(v.address.host ?? '')}`;
          out.push({
            id: `notify:${v.id}`,
            kind: 'notify',
            title: `Notifications: ${where}`,
            usedFor: `Telling you about: ${v.categories.join(', ')}`,
            toolId: null,
            credentialName: v.channel === 'telegram' ? TELEGRAM_CREDENTIAL : row.secretRef,
            status: v.status === 'active' ? 'connected' : v.status === 'unverified' ? 'missing' : 'failed',
            detail:
              v.status === 'active'
                ? ''
                : v.status === 'paused'
                  ? `Paused after ${v.failures} failed deliveries; notifications.destinations.test resumes it`
                  : v.status === 'locked'
                    ? 'Locked after 5 wrong codes; remove it and add it again'
                    : v.channel === 'telegram'
                      ? 'Not paired yet: notifications.telegram.pair'
                      : 'Not verified yet: notifications.email.verify',
            checkedAt: v.verifiedAt,
            remedy: { kind: 'none' },
            connections: [],
          });
        }

        // Recommended for this workspace's profile and not installed.
        const profile = (await loadWizardState(ctx)).profile ?? DEFAULT_PROFILE;
        const byId = new Map(modules.map((m) => [m.id, m]));
        const recommended = STARTER_SETS[profile].toolIds.flatMap((id) => {
          const m = byId.get(id);
          if (!m || m.state !== 'available' || m.status !== 'published') return [];
          return [{ toolId: id, name: m.name, why: TOOL_REASONS[id] ?? m.summary }];
        });

        return { connections: out, recommended };
      },
    }),
  ];
}
