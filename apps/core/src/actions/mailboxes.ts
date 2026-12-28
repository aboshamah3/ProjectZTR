import { z } from 'zod';
import { and, asc, eq } from 'drizzle-orm';
import { BRAND, ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { getCredential } from '../credentials/broker.js';
import { emitEvent } from '../registry/events.js';
import { assertMayLoosen } from '../usage/limits.js';
import { isUuid } from '../registry/approval.js';
import { connectBoughtMailbox, connectSmtpMailbox, type MailLookup } from '../email/connect.js';
import { checkDomainDns, type DnsResolver } from '../email/dns.js';
import {
  connectionOf,
  domainOf,
  healthOf,
  verifyImap,
  verifySmtp,
  type ChannelAccount,
  type MailboxHealth,
} from '../email/accounts.js';
import { gmailAccessToken, gmailHealthOf, startGmailConnect, type GmailDeps, type GoogleEndpoints } from '../email/gmail.js';
import { graphAccessToken, graphHealthOf, startMicrosoftConnect, type GraphDeps, type MicrosoftEndpoints } from '../email/graph.js';
import {
  GOOGLE_SCOPES,
  MICROSOFT_SCOPES,
  defaultClientCredential,
  isReauthRequired,
  loadOAuthClient,
  redirectUriFor,
} from '../email/oauth.js';
import { sendTestMail } from '../email/test-send.js';

const Endpoint = z.object({ host: z.string().min(1), port: z.number().int().min(1).max(65_535), secure: z.boolean() });
const Status = z.enum(['active', 'paused', 'disconnected', 'needs_reauth']);
const Kind = z.enum(['smtp_imap', 'gmail', 'microsoft']);
const Provider = z.enum(['google', 'microsoft']);

export const MailboxConnectInput = z.object({
  address: z.string().email(),
  displayName: z.string().max(200).optional(),
  smtp: Endpoint,
  imap: Endpoint,
  /** Login name when it differs from the address. */
  username: z.string().min(1).max(320).optional(),
  credentialName: z.string().min(1).max(100),
});
export const MailboxConnectBoughtInput = z.object({
  /** The mailbox provider it was bought from (`inboxkit`), or `<toolId>/<providerId>`. */
  providerId: z.string().min(1).max(200),
  /** The provider's reference of the mailbox, as the order shows it. */
  reference: z.string().min(1).max(200),
  displayName: z.string().max(200).optional(),
});
export const MailboxView = z.object({
  id: z.string(),
  kind: Kind,
  address: z.string(),
  displayName: z.string().nullable(),
  status: Status,
  dailyCap: z.number(),
  health: z.unknown(),
  lastSyncedAt: z.date().nullable(),
});
export const MailboxIdInput = z.object({ id: z.string() });
export const MailboxListInput = z.object({});
export const MailboxListOutput = z.object({ mailboxes: z.array(MailboxView) });
const CredentialName = z.string().min(1).max(100);
export const MailboxOAuthInfoInput = z.object({ provider: Provider.default('google') });
export const MailboxOAuthInfoOutput = z.object({
  provider: Provider,
  /** Register this exact URI as an authorized redirect URI of the OAuth client (Google) or app registration (Microsoft). */
  redirectUri: z.string().nullable(),
  scopes: z.array(z.string()),
  credentialName: z.string(),
  /** Whether the OAuth client (id + secret) has been entered through a secure link. */
  clientConfigured: z.boolean(),
});
export const MailboxOAuthStartInput = z.object({
  provider: Provider.default('google'),
  /**
   * Credential holding the OAuth client; entered through `secrets.request_link`, never here.
   * Defaults to `google-oauth-client` / `microsoft-oauth-client`.
   */
  credentialName: CredentialName.optional(),
  /** Microsoft only: the mailbox to connect (login hint; the address when Microsoft names none). */
  address: z.string().email().max(320).optional(),
});
export const MailboxOAuthStartOutput = z.object({ authorizeUrl: z.string(), redirectUri: z.string(), expiresAt: z.date() });
/** The recipient is not an input: the test goes to the workspace owner's own sign-in address. */
export const MailboxSendTestInput = z.object({ id: z.string() }).strict();
export const MailboxSendTestOutput = z.object({ sentTo: z.string(), messageId: z.string() });
export const MailboxUpdateCapInput = z.object({ id: z.string(), dailyCap: z.number().int().min(1).max(200) });

const view = (a: ChannelAccount): z.infer<typeof MailboxView> => ({
  id: a.id,
  kind: a.kind,
  address: a.address,
  displayName: a.displayName,
  status: a.status,
  dailyCap: a.dailyCap,
  health: a.health,
  lastSyncedAt: a.lastSyncedAt,
});

export interface MailboxActionDeps {
  /** Resolver for the DNS checks (tests inject one). */
  dnsResolver?: DnsResolver;
  /** Public base URL; defaults to the `<prefix>BASE_URL` environment variable. */
  baseUrl?: string;
  /** Application database (the Gmail token refresh records needs_reauth in its own transaction). */
  db?: GmailDeps['db'];
  /** Google endpoints and fetch for `gmail` mailboxes (tests point them at a stub server). */
  google?: GoogleEndpoints;
  /** Microsoft endpoints for `microsoft` mailboxes (tests point them at a stub server). */
  microsoft?: MicrosoftEndpoints;
  fetch?: typeof fetch;
  /** Resolver for the SMTP/IMAP host check (tests inject one). */
  lookup?: MailLookup;
}

async function load(tx: Tx, id: string): Promise<ChannelAccount> {
  if (!isUuid(id)) throw new ZtrError('not_found', `mailbox "${id}" not found`);
  const [a] = await tx.select().from(schema.channelAccount).where(eq(schema.channelAccount.id, id));
  if (!a) throw new ZtrError('not_found', `mailbox "${id}" not found`);
  return a;
}

async function setStatus(
  tx: Tx,
  workspaceId: string,
  actor: string,
  id: string,
  status: 'active' | 'paused',
): Promise<ChannelAccount> {
  const a = await load(tx, id);
  const [row] = await tx
    .update(schema.channelAccount)
    .set({ status, updatedAt: new Date() })
    .where(eq(schema.channelAccount.id, id))
    .returning();
  await emitEvent(tx, workspaceId, {
    type: `mailbox.${status === 'paused' ? 'paused' : 'resumed'}`,
    actor,
    entityType: 'channel_account',
    entityId: id,
    payload: { id, address: a.address, from: a.status },
  });
  return row!;
}

/** `mailboxes.connect|connect_bought|list|check|pause|resume|update_cap|send_test|oauth_info|oauth_start`. */
export function mailboxActions(deps: MailboxActionDeps = {}): ActionDef<any, any>[] {
  const baseUrl = () => deps.baseUrl ?? process.env[`${BRAND.envPrefix}BASE_URL`];
  const gmailDeps = (db: GmailDeps['db']): GmailDeps => ({
    db,
    ...(deps.google ? { google: deps.google } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });

  const graphDeps = (db: GraphDeps['db']): GraphDeps => ({
    db,
    ...(deps.microsoft ? { microsoft: deps.microsoft } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });

  /**
   * OAuth mailbox check (Gmail, Microsoft): refreshes the access token (a refused grant moves the
   * mailbox to needs_reauth, in its own transaction). The action transaction only records the outcome.
   */
  async function checkOAuth(tx: Tx, workspaceId: string, actor: string, a: ChannelAccount, now: Date): Promise<ChannelAccount> {
    let error: string | null = null;
    let status = a.status;
    const db = deps.db;
    const ms = a.kind === 'microsoft';
    if (!db) throw new ZtrError('unavailable', `the ${ms ? 'Microsoft' : 'Gmail'} check needs the database handle`);
    try {
      if (ms) await graphAccessToken(graphDeps(db), a, { force: true });
      else await gmailAccessToken(gmailDeps(db), a, { force: true });
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      if (isReauthRequired(err)) status = 'needs_reauth';
    }
    const result = error === null ? 'ok' : 'failed';
    const health = ms
      ? { ...graphHealthOf(a), graph: result, checkedAt: now.toISOString(), lastError: error }
      : { ...gmailHealthOf(a), gmail: result, checkedAt: now.toISOString(), lastError: error };
    const [row] = await tx
      .update(schema.channelAccount)
      .set({ health, status, updatedAt: new Date() })
      .where(eq(schema.channelAccount.id, a.id))
      .returning();
    await emitEvent(tx, workspaceId, {
      type: 'mailbox.checked',
      actor,
      entityType: 'channel_account',
      entityId: a.id,
      payload: { id: a.id, status, [ms ? 'graph' : 'gmail']: result },
    });
    return row!;
  }

  const oauthInfo = defineAction({
    id: 'mailboxes.oauth_info',
    version: 1,
    title: 'Mailbox OAuth setup',
    description:
      'Shows what a Gmail (provider google) or Microsoft 365 (provider microsoft) connection needs: the redirect URI to register on your own Google Cloud OAuth client or Microsoft Entra app registration, the scopes (gmail.send, gmail.readonly; or Mail.Send, Mail.Read, offline_access) and whether the client id and secret are stored. For Google: Choose Internal (Google Workspace) if you can. Do not leave an External app on Testing, or Google ends the sign-in after 7 days. Enter the client id and secret with secrets.request_link (fields client_id, client_secret, and for Microsoft an optional tenant_id), never as a tool argument.',
    input: MailboxOAuthInfoInput,
    output: MailboxOAuthInfoOutput,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    async handler(ctx, input) {
      const base = baseUrl();
      const credentialName = defaultClientCredential(input.provider);
      let configured = false;
      try {
        configured = (await loadOAuthClient(ctx.tx, credentialName)) !== null;
      } catch {
        configured = false;
      }
      return {
        provider: input.provider,
        redirectUri: base ? redirectUriFor(base, input.provider) : null,
        scopes: input.provider === 'microsoft' ? [...MICROSOFT_SCOPES] : [...GOOGLE_SCOPES],
        credentialName,
        clientConfigured: configured,
      };
    },
  });

  const oauthStart = defineAction({
    id: 'mailboxes.oauth_start',
    version: 1,
    title: 'Connect Gmail or Microsoft 365',
    description:
      'Admin only: returns the Google (provider google) or Microsoft (provider microsoft) sign-in URL (valid 10 minutes) for connecting or reconnecting a mailbox. A human opens it in the browser; the provider redirects back and the mailbox is stored. The OAuth client must be stored first through secrets.request_link. For Microsoft, pass the mailbox address as a sign-in hint.',
    input: MailboxOAuthStartInput,
    output: MailboxOAuthStartOutput,
    effects: ['admin'],
    permissions: ['credentials:manage'],
    idempotent: false,
    async handler(ctx, input) {
      const common = {
        workspaceId: ctx.workspaceId,
        principalId: ctx.principal.id,
        baseUrl: baseUrl(),
        clientCredential: input.credentialName ?? defaultClientCredential(input.provider),
        now: ctx.now(),
      };
      if (input.provider === 'microsoft') {
        return startMicrosoftConnect(ctx.tx, {
          ...common,
          ...(input.address ? { address: input.address } : {}),
          ...(deps.microsoft ? { microsoft: deps.microsoft } : {}),
        });
      }
      return startGmailConnect(ctx.tx, { ...common, ...(deps.google ? { google: deps.google } : {}) });
    },
  });

  const connect = defineAction({
    id: 'mailboxes.connect',
    version: 1,
    title: 'Connect mailbox',
    description:
      'Admin only: connects an SMTP/IMAP mailbox. Reads its password from the named credential, verifies both logins and the domain DNS (MX, SPF, DMARC). A domain without SPF or MX creates the mailbox paused (gate reason dns_failed).',
    input: MailboxConnectInput,
    output: MailboxView,
    effects: ['admin'],
    permissions: ['credentials:manage'],
    idempotent: false,
    async handler(ctx, input) {
      return view(await connectSmtpMailbox(ctx, input, deps));
    },
  });

  const connectBought = defineAction({
    id: 'mailboxes.connect_bought',
    version: 1,
    title: 'Connect a bought mailbox',
    description:
      'Admin only: connects a mailbox bought through a mailbox provider: { providerId, reference }, the provider and the reference of the mailbox there. ZTR gets the password from the provider itself, stores it encrypted, tests both logins and the domain DNS, and never shows it. Safe to repeat. A Microsoft mailbox is connected with the Microsoft sign-in (mailboxes.oauth_start) instead.',
    input: MailboxConnectBoughtInput,
    output: MailboxView,
    effects: ['admin'],
    permissions: ['credentials:manage'],
    idempotent: false,
    async handler(ctx, input) {
      return view(await connectBoughtMailbox(ctx, input, deps));
    },
  });

  const list = defineAction({
    id: 'mailboxes.list',
    version: 1,
    title: 'List mailboxes',
    description: 'Lists connected mailboxes with status, daily cap and last health check.',
    input: MailboxListInput,
    output: MailboxListOutput,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    async handler(ctx) {
      const rows = await ctx.tx.select().from(schema.channelAccount).orderBy(asc(schema.channelAccount.address));
      return { mailboxes: rows.map(view) };
    },
  });

  const check = defineAction({
    id: 'mailboxes.check',
    version: 1,
    title: 'Check mailbox',
    description:
      'Re-verifies the SMTP and IMAP logins and the domain DNS and stores the result as the mailbox health. A refused login marks the mailbox disconnected.',
    input: MailboxIdInput,
    output: MailboxView,
    effects: ['write'],
    permissions: ['messages:send'],
    idempotent: false,
    async handler(ctx, input) {
      const a = await load(ctx.tx, input.id);
      if (a.kind === 'gmail' || a.kind === 'microsoft') return view(await checkOAuth(ctx.tx, ctx.workspaceId, ctx.principal.id, a, ctx.now()));
      const connection = connectionOf(a);
      const [cred] = a.credentialId
        ? await ctx.tx.select({ name: schema.credential.name }).from(schema.credential).where(eq(schema.credential.id, a.credentialId))
        : [];
      const password = cred ? await getCredential(ctx.tx, cred.name) : null;
      const health: MailboxHealth = { ...(healthOf(a) as MailboxHealth), checkedAt: ctx.now().toISOString(), lastError: null };
      let status = a.status;
      if (password === null) {
        health.smtp = 'failed';
        health.imap = 'failed';
        health.lastError = 'the credential is missing';
        status = 'disconnected';
      } else {
        for (const [k, fn] of [
          ['smtp', verifySmtp],
          ['imap', verifyImap],
        ] as const) {
          try {
            await fn(connection, a.address, password);
            health[k] = 'ok';
          } catch (err) {
            health[k] = 'failed';
            health.lastError = err instanceof Error ? err.message : String(err);
            if (err instanceof ZtrError && err.code === 'auth_expired') status = 'disconnected';
          }
        }
      }
      try {
        health.dns = await checkDomainDns(domainOf(a.address), deps.dnsResolver);
      } catch (err) {
        health.lastError = health.lastError ?? `DNS lookup failed: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (status === 'disconnected' && a.status === 'disconnected' && health.smtp === 'ok' && health.imap === 'ok') {
        status = 'paused'; // reconnected: an admin resumes it explicitly
      }
      const [row] = await ctx.tx
        .update(schema.channelAccount)
        .set({ health, status, updatedAt: new Date() })
        .where(eq(schema.channelAccount.id, a.id))
        .returning();
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'mailbox.checked',
        actor: ctx.principal.id,
        entityType: 'channel_account',
        entityId: a.id,
        payload: { id: a.id, status, smtp: health.smtp, imap: health.imap },
      });
      return view(row!);
    },
  });

  const pause = defineAction({
    id: 'mailboxes.pause',
    version: 1,
    title: 'Pause mailbox',
    description: 'Stops sending from a mailbox (queued sends wait; nothing is dropped).',
    input: MailboxIdInput,
    output: MailboxView,
    effects: ['write'],
    permissions: ['messages:send'],
    idempotent: true,
    async handler(ctx, input) {
      return view(await setStatus(ctx.tx, ctx.workspaceId, ctx.principal.id, input.id, 'paused'));
    },
  });

  const resume = defineAction({
    id: 'mailboxes.resume',
    version: 1,
    title: 'Resume mailbox',
    description: 'Resumes sending from a paused mailbox. The gate still blocks it while its DNS check fails.',
    input: MailboxIdInput,
    output: MailboxView,
    effects: ['write'],
    permissions: ['messages:send'],
    idempotent: true,
    async handler(ctx, input) {
      const a = await load(ctx.tx, input.id);
      if (a.status === 'disconnected') {
        throw new ZtrError('conflict', 'the mailbox is disconnected; run mailboxes.check after fixing its credentials');
      }
      if (a.status === 'needs_reauth') {
        throw new ZtrError('conflict', 'the mailbox must be reconnected first; run mailboxes.oauth_start');
      }
      return view(await setStatus(ctx.tx, ctx.workspaceId, ctx.principal.id, input.id, 'active'));
    },
  });

  const updateCap = defineAction({
    id: 'mailboxes.update_cap',
    version: 1,
    title: 'Set mailbox daily cap',
    description: 'Admin only: sets the mailbox daily send cap (1 to 200).',
    input: MailboxUpdateCapInput,
    output: MailboxView,
    effects: ['admin'],
    permissions: ['policy:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const current = await load(ctx.tx, input.id);
      // Raising a cap loosens the send policy: only a person does it.
      if (input.dailyCap > current.dailyCap) assertMayLoosen(ctx.principal, 'dailyCap');
      const [row] = await ctx.tx
        .update(schema.channelAccount)
        .set({ dailyCap: input.dailyCap, updatedAt: new Date() })
        .where(and(eq(schema.channelAccount.id, input.id)))
        .returning();
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'mailbox.cap_updated',
        actor: ctx.principal.id,
        entityType: 'channel_account',
        entityId: input.id,
        payload: { id: input.id, dailyCap: input.dailyCap },
      });
      return view(row!);
    },
  });

  const sendTest = defineAction({
    id: 'mailboxes.send_test',
    version: 1,
    title: 'Send a test mail',
    description:
      "Sends one short test mail from a connected mailbox to the workspace owner's own sign-in address, and nowhere else: { id } (the mailbox id). The mailbox must be healthy, and the mail counts toward its daily cap. Called again within a minute it sends no second mail and answers with the first one.",
    input: MailboxSendTestInput,
    output: MailboxSendTestOutput,
    effects: ['outbound'],
    permissions: ['messages:send'],
    idempotent: false,
    async handler(ctx, input) {
      if (!isUuid(input.id)) throw new ZtrError('not_found', `mailbox "${input.id}" not found`);
      if (!deps.db) throw new ZtrError('unavailable', 'the test mail needs the database handle');
      const { address, repeated, ...sent } = await sendTestMail(
        {
          db: deps.db,
          ...(deps.google ? { google: deps.google } : {}),
          ...(deps.microsoft ? { microsoft: deps.microsoft } : {}),
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
        },
        { tx: ctx.tx, principal: ctx.principal, now: ctx.now() },
        input.id,
      );
      if (repeated) return sent;
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'mailbox.test_sent',
        actor: ctx.principal.id,
        entityType: 'channel_account',
        entityId: input.id,
        payload: { id: input.id, address },
      });
      return sent;
    },
  });

  return [connect, connectBought, list, check, pause, resume, updateCap, sendTest, oauthInfo, oauthStart];
}
