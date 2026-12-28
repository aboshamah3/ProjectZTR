// Microsoft Graph transport and inbox sync, capability `message.send@1` for
// `microsoft` mailboxes (Microsoft 365 / Outlook.com). Plain `fetch` against Graph v1.0 with an
// OAuth grant from the Microsoft identity platform (`email/oauth.ts`); the scopes are exactly
// `Mail.Send`, `Mail.Read` and `offline_access`.
//
// Send: the RFC 5322 message (our Message-ID, List-Unsubscribe headers) goes to `/me/sendMail` as
// base64 MIME. Graph answers 202 with no body, so the providerRef is the Message-ID (like SMTP);
// `findByMessageId` finds the copy in the mailbox by `internetMessageId`.
// Error mapping: 429 -> throttled; 401 -> one token refresh, then auth_expired and the mailbox
// moves to `needs_reauth`; a refused grant -> `needs_reauth` (Today shows it); other 4xx ->
// blocked_by_policy; 5xx or a connection lost after the request went out -> outcome_unknown
// (reconciliation looks the Message-ID up, never resends blindly); no connection -> unavailable.
//
// Sync: Graph delta queries on the Inbox. The cursor in `channel_account.imap_cursor` is
// `{ since }` (no delta round yet: only mail received from then on is read, no backfill) or
// `{ link }` (the stored `@odata.nextLink` / `@odata.deltaLink`). Each message's MIME goes
// through the same `ingestMail` as IMAP and Gmail.
import { eq } from 'drizzle-orm';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import { simpleParser } from 'mailparser';
import { ZtrError } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import type { OwnerSendInput, Transport, TransportSendInput } from '../dispatch/transport.js';
import type { ChannelAccount } from './accounts.js';
import { buildHeaders } from './headers.js';
import { assertOwnerAddress, ownerMessage } from './owner-mail.js';
import { recipientContext } from './smtp.js';
import { ingestMail, type SyncResult } from './imap-sync.js';
import {
  MICROSOFT_CLIENT_CREDENTIAL,
  MICROSOFT_OAUTH_ENDPOINTS,
  OAUTH_STATE_TTL_MS,
  authorizeUrl,
  exchangeCode,
  grantCredentialName,
  isReauthRequired,
  loadGrant,
  loadOAuthClient,
  microsoftProvider,
  redirectUriFor,
  refreshAccessToken,
  signState,
  storeGrant,
  verifyState,
  type OAuthEndpoints,
} from './oauth.js';

export const GRAPH_API = 'https://graph.microsoft.com';

export interface MicrosoftEndpoints extends OAuthEndpoints {
  /** Microsoft Graph base URL (without `/v1.0`). */
  graph: string;
}
export const MICROSOFT_ENDPOINTS: MicrosoftEndpoints = { ...MICROSOFT_OAUTH_ENDPOINTS, graph: GRAPH_API };

export interface GraphDeps {
  db: Db;
  /** Public base URL for unsubscribe links (`ZTR_BASE_URL`). */
  baseUrl?: string;
  /** Microsoft endpoints; tests point them at a local stub server. */
  microsoft?: MicrosoftEndpoints;
  fetch?: typeof fetch;
  clock?: { now(): Date };
}

/** What a Microsoft mailbox keeps in `channel_account.health` (no SMTP/IMAP connection settings). */
export interface GraphHealth {
  provider: 'microsoft';
  /** Credential holding the refresh token. */
  grant: string;
  graph?: 'ok' | 'failed';
  checkedAt?: string;
  lastError?: string | null;
  [k: string]: unknown;
}

export type GraphCursor = { since: string } | { link: string };

const TIMEOUT_MS = 30_000;
const endpointsOf = (deps: Pick<GraphDeps, 'microsoft'>) => deps.microsoft ?? MICROSOFT_ENDPOINTS;
const graphBase = (deps: Pick<GraphDeps, 'microsoft'>) => endpointsOf(deps).graph.replace(/\/+$/, '');
const nowOf = (deps: GraphDeps) => deps.clock?.now() ?? new Date();
const fetchOf = (deps: GraphDeps) => deps.fetch ?? fetch;

export function graphHealthOf(account: Pick<ChannelAccount, 'health' | 'address'>): GraphHealth {
  const h = account.health as Partial<GraphHealth> | null;
  return {
    ...(h ?? {}),
    provider: 'microsoft',
    grant: typeof h?.grant === 'string' ? h.grant : grantCredentialName('microsoft', account.address),
  } as GraphHealth;
}

function cursorOf(v: unknown): GraphCursor | null {
  const c = v as { since?: unknown; link?: unknown } | null;
  if (c && typeof c.link === 'string' && c.link) return { link: c.link };
  if (c && typeof c.since === 'string' && c.since) return { since: c.since };
  return null;
}

// ---- access tokens ------------------------------------------------------------------------

/** In-memory access tokens per mailbox (never persisted, never logged). */
const accessTokens = new Map<string, { token: string; expiresAt: number }>();

/** Moves the mailbox to `needs_reauth`; sending and sync stop until a human reconnects it. */
export async function markGraphNeedsReauth(db: Db, account: Pick<ChannelAccount, 'id' | 'workspaceId'>, why: string, now: Date): Promise<void> {
  accessTokens.delete(account.id);
  await withWorkspace(db, account.workspaceId, async (tx) => {
    const [row] = await tx.select().from(schema.channelAccount).where(eq(schema.channelAccount.id, account.id)).for('update');
    if (!row || row.status === 'needs_reauth') return;
    const health = { ...graphHealthOf(row), graph: 'failed', lastError: why, checkedAt: now.toISOString() };
    await tx
      .update(schema.channelAccount)
      .set({ status: 'needs_reauth', health, updatedAt: now })
      .where(eq(schema.channelAccount.id, row.id));
    await emitEvent(tx, account.workspaceId, {
      type: 'mailbox.needs_reauth',
      actor: 'system:microsoft',
      entityType: 'channel_account',
      entityId: row.id,
      payload: { id: row.id, address: row.address, from: row.status },
    });
  });
}

/** A valid access token for the mailbox, refreshing it when needed (a rotated refresh token is stored). */
export async function graphAccessToken(deps: GraphDeps, account: ChannelAccount, opts: { force?: boolean } = {}): Promise<string> {
  const now = nowOf(deps);
  const cached = accessTokens.get(account.id);
  if (!opts.force && cached && cached.expiresAt - 60_000 > now.getTime()) return cached.token;
  const grantName = graphHealthOf(account).grant;
  const loaded = await withWorkspace(deps.db, account.workspaceId, async (tx) => {
    const grant = await loadGrant(tx, grantName, MICROSOFT_CLIENT_CREDENTIAL);
    const client = grant ? await loadOAuthClient(tx, grant.client) : null;
    return { grant, client };
  });
  if (!loaded.grant || !loaded.client) {
    const why = !loaded.grant ? 'the Microsoft sign-in for this mailbox is missing' : 'the Microsoft OAuth client credential is missing';
    await markGraphNeedsReauth(deps.db, account, why, now);
    throw new ZtrError('auth_expired', why, { reason: 'needs_reauth' });
  }
  const p = microsoftProvider(endpointsOf(deps), loaded.client.tenantId);
  try {
    const t = await refreshAccessToken(p, loaded.client, loaded.grant.refreshToken, now, fetchOf(deps));
    accessTokens.set(account.id, { token: t.accessToken, expiresAt: t.expiresAt.getTime() });
    if (t.refreshToken && t.refreshToken !== loaded.grant.refreshToken) {
      const client = loaded.grant.client;
      await withWorkspace(deps.db, account.workspaceId, (tx) => storeGrant(tx, grantName, { refreshToken: t.refreshToken!, client }));
    }
    return t.accessToken;
  } catch (err) {
    if (isReauthRequired(err)) await markGraphNeedsReauth(deps.db, account, (err as Error).message, now);
    throw err;
  }
}

/** Forgets cached access tokens (tests; a reconnect replaces the grant). */
export function forgetGraphToken(accountId?: string): void {
  if (accountId) accessTokens.delete(accountId);
  else accessTokens.clear();
}

// ---- REST helper ----------------------------------------------------------------------------

type Attempt = { kind: 'response'; res: Response } | { kind: 'not_sent' } | { kind: 'lost' };

const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

/** Distinguishes "never connected" (safe to retry) from "lost after the request went out". */
async function attempt(doFetch: typeof fetch, url: string, init: RequestInit): Promise<Attempt> {
  try {
    return { kind: 'response', res: await doFetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }) };
  } catch (err) {
    const cause = (err as { cause?: { code?: string } })?.cause;
    if (cause?.code && NOT_CONNECTED.has(cause.code)) return { kind: 'not_sent' };
    return { kind: 'lost' };
  }
}

/**
 * Authorized call with one refresh-and-retry on 401. `target` is a path under the Graph base, or
 * an absolute link Graph handed out (next/delta link); a link elsewhere is refused so the token
 * never leaves for another host.
 */
async function graphCall(deps: GraphDeps, account: ChannelAccount, target: string, init: RequestInit = {}): Promise<Attempt> {
  const base = graphBase(deps);
  const url = /^https?:\/\//i.test(target) ? target : `${base}${target}`;
  if (!url.startsWith(`${base}/`)) throw new ZtrError('forbidden', 'refusing a Graph link outside the Graph API');
  const withAuth = (token: string): RequestInit => ({
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${token}`, accept: 'application/json' },
  });
  const first = await attempt(fetchOf(deps), url, withAuth(await graphAccessToken(deps, account)));
  if (first.kind !== 'response' || first.res.status !== 401) return first;
  return attempt(fetchOf(deps), url, withAuth(await graphAccessToken(deps, account, { force: true })));
}

async function errorCode(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: { code?: unknown } } | null;
  const code = body?.error?.code;
  return typeof code === 'string' ? code.replace(/[^\w.-]/g, '').slice(0, 60) : '';
}

const THROTTLE_CODES = /throttl|TooManyRequests|ExceededMessageLimit|MailboxConcurrency/i;

/** Maps a non-2xx Graph response for a read call. */
async function readError(res: Response, what: string): Promise<ZtrError> {
  const code = await errorCode(res);
  if (res.status === 429 || THROTTLE_CODES.test(code)) return new ZtrError('throttled', `Microsoft Graph asked to retry ${what} later`);
  if (res.status === 401) return new ZtrError('auth_expired', `Microsoft Graph refused the sign-in for ${what}`);
  if (res.status === 404) return new ZtrError('not_found', `Microsoft Graph has no such resource (${what})`);
  if (res.status >= 500) return new ZtrError('unavailable', `Microsoft Graph is unavailable (${res.status}) for ${what}`);
  return new ZtrError('forbidden', `Microsoft Graph refused ${what} (${res.status}${code ? ` ${code}` : ''})`);
}

const unreachable = (what: string) => new ZtrError('unavailable', `cannot reach Microsoft Graph for ${what}`);

async function readJson<T>(deps: GraphDeps, account: ChannelAccount, target: string, what: string): Promise<T> {
  const r = await graphCall(deps, account, target);
  if (r.kind !== 'response') throw unreachable(what);
  if (!r.res.ok) throw await readError(r.res, what);
  return (await r.res.json()) as T;
}

// ---- transport ----------------------------------------------------------------------------

/** RFC 5322 bytes of the message, built by nodemailer's composer (no network). */
async function compose(m: SendMailOptions): Promise<Buffer> {
  const t = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'crlf' });
  const info = (await t.sendMail(m)) as { message: Buffer };
  return info.message;
}

const bracketed = (messageId: string) => `<${messageId.trim().replace(/^<|>$/g, '')}>`;

/** Sends one message through Microsoft Graph, with the error mapping above. Not exported: it checks no recipient. */
async function deliverGraph(deps: GraphDeps, account: ChannelAccount, mail: SendMailOptions): Promise<{ providerRef: string }> {
  const raw = await compose(mail);
  let r: Attempt;
  try {
    // MIME send keeps our Message-ID and List-Unsubscribe headers (the JSON form allows only X- headers).
    r = await graphCall(deps, account, '/v1.0/me/sendMail', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: raw.toString('base64'),
    });
  } catch (err) {
    // Token refresh failed before anything was sent.
    if (err instanceof ZtrError) throw err;
    throw unreachable('sending');
  }
  if (r.kind === 'not_sent') throw unreachable('sending');
  if (r.kind === 'lost') throw new ZtrError('outcome_unknown', 'the connection to Microsoft Graph dropped after the message was sent');
  const res = r.res;
  if (res.ok) {
    await res.body?.cancel().catch(() => undefined);
    // 202 Accepted carries no id: the Message-ID is the reference (findByMessageId resolves it).
    return { providerRef: bracketed(String(mail.messageId)) };
  }
  const code = await errorCode(res);
  if (res.status === 429 || THROTTLE_CODES.test(code)) {
    throw new ZtrError('throttled', `Microsoft Graph asked to retry later (${res.status}${code ? ` ${code}` : ''})`);
  }
  if (res.status === 401) {
    await markGraphNeedsReauth(deps.db, account, 'Microsoft Graph refused the sign-in after a token refresh', nowOf(deps));
    throw new ZtrError('auth_expired', 'Microsoft Graph refused the sign-in', { reason: 'needs_reauth' });
  }
  // A 5xx after the request went out may still have been sent: never resend blindly.
  if (res.status >= 500) throw new ZtrError('outcome_unknown', `Microsoft Graph failed while sending (${res.status})`);
  throw new ZtrError('blocked_by_policy', `Microsoft Graph refused the message (${res.status}${code ? ` ${code}` : ''})`);
}

/** Owner mail from a Microsoft 365 mailbox. The recipient is read from the database here, before any request. */
export async function sendGraphToOwner(deps: GraphDeps, i: OwnerSendInput): Promise<{ providerRef: string }> {
  const { account } = i;
  const to = await withWorkspace(deps.db, account.workspaceId, (tx) => assertOwnerAddress(tx, account.workspaceId, i.to));
  return deliverGraph(deps, account, ownerMessage(account, to, i));
}

export function createGraphTransport(deps: GraphDeps): Transport {
  return {
    async send(i: TransportSendInput): Promise<{ providerRef: string }> {
      const account = i.account;
      if (!deps.baseUrl) throw new ZtrError('unavailable', 'ZTR_BASE_URL is required to send (unsubscribe links)');
      const ctx = await withWorkspace(deps.db, account.workspaceId, (tx) => recipientContext(tx, i));
      if (!ctx.contactPointId) throw new ZtrError('not_found', 'the recipient contact point was not found');
      const built = buildHeaders({
        workspaceId: account.workspaceId,
        contactPointId: ctx.contactPointId,
        purpose: ctx.purpose,
        messageId: i.messageId,
        baseUrl: deps.baseUrl,
        text: i.text,
        html: i.html,
        postalAddress: ctx.postalAddress,
      });
      const { 'Message-ID': _id, ...extra } = { ...i.headers, ...built.headers };
      return deliverGraph(deps, account, {
        from: account.displayName ? { name: account.displayName, address: account.address } : account.address,
        to: i.to,
        subject: i.subject,
        text: built.text,
        ...(built.html !== undefined ? { html: built.html } : {}),
        messageId: i.messageId,
        headers: extra,
      });
    },

    sendToOwner: (i) => sendGraphToOwner(deps, i),

    async findByMessageId(account: ChannelAccount, messageId: string): Promise<{ found: boolean; providerRef?: string }> {
      const filter = `internetMessageId eq '${bracketed(messageId).replace(/'/g, "''")}'`;
      const path = `/v1.0/me/messages?$filter=${encodeURIComponent(filter)}&$select=id&$top=5`;
      const body = await readJson<{ value?: { id: string }[] }>(deps, account, path, 'the message lookup');
      const hit = body.value?.[0];
      return hit ? { found: true, providerRef: hit.id } : { found: false };
    },
  };
}

// ---- sync ---------------------------------------------------------------------------------

/** Most messages read per sync run; the rest wait for the next run (from the stored next link). */
export const GRAPH_SYNC_BATCH = 200;
const PAGE_SIZE = 50;

interface DeltaPage {
  value?: { id: string; internetMessageId?: string; isDraft?: boolean; '@removed'?: unknown }[];
  '@odata.nextLink'?: string;
  '@odata.deltaLink'?: string;
}

async function loadAccount(db: Db, workspaceId: string, id: string): Promise<ChannelAccount> {
  return withWorkspace(db, workspaceId, async (tx: Tx) => {
    const [a] = await tx.select().from(schema.channelAccount).where(eq(schema.channelAccount.id, id));
    if (!a) throw new ZtrError('not_found', `channel account "${id}" not found`);
    return a;
  });
}

function initialDeltaPath(since: string): string {
  const filter = `receivedDateTime ge ${new Date(since).toISOString()}`;
  return `/v1.0/me/mailFolders/inbox/messages/delta?$select=id,internetMessageId,isDraft&$filter=${encodeURIComponent(filter)}`;
}

/**
 * Syncs one Microsoft mailbox with Graph delta queries. A delta link Graph no longer accepts
 * (410) restarts from the last sync time. `disconnected` and `needs_reauth` mailboxes are skipped.
 */
export async function graphSync(deps: GraphDeps, account: Pick<ChannelAccount, 'id' | 'workspaceId'>): Promise<SyncResult> {
  const a = await loadAccount(deps.db, account.workspaceId, account.id);
  const result: SyncResult = { fetched: 0, matched: 0, unmatched: 0 };
  if (a.kind !== 'microsoft' || a.status === 'disconnected' || a.status === 'needs_reauth') return result;
  const now = nowOf(deps);
  const setCursor = (c: GraphCursor) =>
    withWorkspace(deps.db, a.workspaceId, (tx) =>
      tx.update(schema.channelAccount).set({ imapCursor: c, lastSyncedAt: now }).where(eq(schema.channelAccount.id, a.id)),
    );

  const cursor = cursorOf(a.imapCursor);
  const restartSince = (a.lastSyncedAt ?? now).toISOString();
  let target = cursor && 'link' in cursor ? cursor.link : initialDeltaPath(cursor?.since ?? now.toISOString());
  let processed = 0;
  for (;;) {
    const r = await graphCall(deps, a, target, { headers: { prefer: `odata.maxpagesize=${PAGE_SIZE}` } });
    if (r.kind !== 'response') throw unreachable('the mailbox changes');
    if (r.res.status === 410) {
      // The delta token expired (syncStateNotFound): start a fresh round from the last sync.
      await r.res.body?.cancel().catch(() => undefined);
      await setCursor({ since: restartSince });
      return result;
    }
    if (!r.res.ok) throw await readError(r.res, 'the mailbox changes');
    const page = (await r.res.json()) as DeltaPage;
    for (const item of page.value ?? []) {
      if (item['@removed'] !== undefined || item.isDraft) continue;
      if (item.internetMessageId) {
        const rfc = item.internetMessageId;
        const [seen] = await withWorkspace(deps.db, a.workspaceId, (tx) =>
          tx.select({ id: schema.message.id }).from(schema.message).where(eq(schema.message.rfcMessageId, rfc)).limit(1),
        );
        if (seen) continue; // already threaded (a later change to a known message)
      }
      const res = await graphCall(deps, a, `/v1.0/me/messages/${encodeURIComponent(item.id)}/$value`, { headers: { accept: 'message/rfc822' } });
      if (res.kind !== 'response') throw unreachable('a message');
      if (res.res.status === 404) continue; // deleted meanwhile
      if (!res.res.ok) throw await readError(res.res, 'a message');
      const mail = await simpleParser(Buffer.from(await res.res.arrayBuffer()));
      const kind = await withWorkspace(deps.db, a.workspaceId, (tx) => ingestMail(tx, deps, a, mail, `graph:${a.id}:${item.id}`));
      processed++;
      result.fetched++;
      if (kind === 'none') result.unmatched++;
      else result.matched++;
    }
    const next = page['@odata.nextLink'];
    const delta = page['@odata.deltaLink'];
    if (next) {
      if (processed >= GRAPH_SYNC_BATCH) {
        // Batch full: resume from the next page on the next run.
        await setCursor({ link: next });
        return result;
      }
      target = next;
      continue;
    }
    // A crash before this line re-reads the same round: ingestMail is idempotent per Message-ID.
    await setCursor(delta ? { link: delta } : { since: restartSince });
    return result;
  }
}

/** Health check for a Microsoft mailbox: the grant still yields a token and the Inbox answers. */
export async function graphCheck(deps: GraphDeps, workspaceId: string, channelAccountId: string): Promise<{ ok: boolean; status: ChannelAccount['status'] }> {
  const a = await loadAccount(deps.db, workspaceId, channelAccountId);
  const now = nowOf(deps);
  let error: string | null = null;
  try {
    await readJson(deps, a, '/v1.0/me/mailFolders/inbox?$select=id', 'the Inbox');
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return withWorkspace(deps.db, workspaceId, async (tx) => {
    const [row] = await tx.select().from(schema.channelAccount).where(eq(schema.channelAccount.id, a.id)).for('update');
    if (!row) throw new ZtrError('not_found', `channel account "${a.id}" not found`);
    const health = { ...graphHealthOf(row), graph: error === null ? 'ok' : 'failed', lastError: error, checkedAt: now.toISOString() };
    await tx.update(schema.channelAccount).set({ health, updatedAt: now }).where(eq(schema.channelAccount.id, row.id));
    return { ok: error === null, status: row.status };
  });
}

// ---- connect (OAuth authorization-code flow) ------------------------------------------------

export interface MicrosoftConnectStart {
  authorizeUrl: string;
  redirectUri: string;
  expiresAt: Date;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The signed-in account's address from the access token's claims (work and school accounts get a
 * JWT naming the `upn`). Only `Mail.*` scopes are granted, so `/me` (User.Read) is not available.
 * The token came straight from the token endpoint over TLS, so its claims are not re-verified.
 */
function addressFromToken(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const c = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
    for (const k of ['upn', 'preferred_username', 'email', 'unique_name']) {
      const v = c[k];
      if (typeof v === 'string' && EMAIL.test(v.trim())) return v.trim().toLowerCase();
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Builds the Microsoft authorize URL for the workspace. The app registration must already be
 * stored as credential `clientCredential` (entered through `secrets.request_link`). `address`
 * is a login hint, and the mailbox address when the token does not name one (personal accounts).
 */
export async function startMicrosoftConnect(
  tx: Tx,
  o: {
    workspaceId: string;
    principalId: string;
    baseUrl: string | undefined;
    clientCredential: string;
    now: Date;
    address?: string;
    microsoft?: MicrosoftEndpoints;
  },
): Promise<MicrosoftConnectStart> {
  if (!o.baseUrl) throw new ZtrError('unavailable', 'ZTR_BASE_URL is required to build the Microsoft redirect URI');
  const client = await loadOAuthClient(tx, o.clientCredential);
  if (!client) {
    throw new ZtrError('not_found', `the Microsoft OAuth client "${o.clientCredential}" is not stored yet; request a secure link with secrets.request_link`, {
      credentialName: o.clientCredential,
      hint: 'use secrets.request_link',
    });
  }
  const hint = o.address?.trim().toLowerCase();
  const redirectUri = redirectUriFor(o.baseUrl, 'microsoft');
  const state = signState(
    { ws: o.workspaceId, provider: 'microsoft', client: o.clientCredential, by: o.principalId, ...(hint ? { hint } : {}) },
    o.now,
  );
  const p = microsoftProvider(o.microsoft ?? MICROSOFT_ENDPOINTS, client.tenantId);
  const url = new URL(authorizeUrl(p, client, redirectUri, state));
  if (hint) url.searchParams.set('login_hint', hint);
  return { authorizeUrl: url.toString(), redirectUri, expiresAt: new Date(o.now.getTime() + OAUTH_STATE_TTL_MS) };
}

const normalizeScope = (s: string) => s.replace(/^https:\/\/graph\.microsoft\.com\//i, '').toLowerCase();

/**
 * The OAuth callback: verifies `state`, exchanges the code, stores the refresh token as an
 * encrypted credential and upserts the `microsoft` mailbox as `active` (a reconnect of a
 * `needs_reauth` mailbox makes it active again). Sync starts from now (no backfill).
 */
export async function completeMicrosoftConnect(
  deps: GraphDeps,
  q: { code: string; state: string },
): Promise<{ workspaceId: string; channelAccountId: string; address: string }> {
  const now = nowOf(deps);
  const s = verifyState(q.state, now);
  if (s.provider !== 'microsoft') throw new ZtrError('forbidden', 'the sign-in link is invalid or has expired; start again');
  if (!deps.baseUrl) throw new ZtrError('unavailable', 'ZTR_BASE_URL is required to complete the Microsoft sign-in');
  const client = await withWorkspace(deps.db, s.ws, (tx) => loadOAuthClient(tx, s.client));
  if (!client) throw new ZtrError('not_found', 'the Microsoft OAuth client credential is missing');
  const p = microsoftProvider(endpointsOf(deps), client.tenantId);
  const tokens = await exchangeCode(p, client, q.code, redirectUriFor(deps.baseUrl, 'microsoft'), now, fetchOf(deps));
  if (!tokens.refreshToken) {
    throw new ZtrError('invalid_input', 'Microsoft returned no refresh token; allow offline access and connect again');
  }
  if (tokens.scope) {
    const granted = new Set(tokens.scope.split(/\s+/).map(normalizeScope));
    const missing = ['Mail.Send', 'Mail.Read'].filter((x) => !granted.has(x.toLowerCase()));
    if (missing.length > 0) throw new ZtrError('forbidden', `Microsoft did not grant ${missing.join(', ')}; allow all requested permissions`);
  }
  const address = addressFromToken(tokens.accessToken) ?? (s.hint && EMAIL.test(s.hint) ? s.hint : null);
  if (!address) {
    throw new ZtrError('invalid_input', 'Microsoft did not name the mailbox address; start again and enter the address to connect');
  }
  const grant = grantCredentialName('microsoft', address);

  const row = await withWorkspace(deps.db, s.ws, async (tx) => {
    await storeGrant(tx, grant, { refreshToken: tokens.refreshToken!, client: s.client });
    const [cred] = await tx.select({ id: schema.credential.id }).from(schema.credential).where(eq(schema.credential.name, grant));
    const health: GraphHealth = { provider: 'microsoft', grant, graph: 'ok', checkedAt: now.toISOString(), lastError: null };
    const values = {
      kind: 'microsoft' as const,
      status: 'active' as const,
      health,
      credentialId: cred!.id,
      imapCursor: { since: now.toISOString() } satisfies GraphCursor,
      updatedAt: now,
    };
    const [r] = await tx
      .insert(schema.channelAccount)
      .values({ workspaceId: s.ws, address, ...values })
      .onConflictDoUpdate({ target: [schema.channelAccount.workspaceId, schema.channelAccount.address], set: values })
      .returning();
    await emitEvent(tx, s.ws, {
      type: 'mailbox.connected',
      actor: s.by,
      entityType: 'channel_account',
      entityId: r!.id,
      payload: { id: r!.id, address, status: 'active', provider: 'microsoft' },
    });
    return r!;
  });
  accessTokens.set(row.id, { token: tokens.accessToken, expiresAt: tokens.expiresAt.getTime() });
  return { workspaceId: s.ws, channelAccountId: row.id, address };
}
