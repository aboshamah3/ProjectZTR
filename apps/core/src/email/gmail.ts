// Gmail API transport and inbox sync, capability `message.send@1` for `gmail` mailboxes.
// Plain `fetch` against the Gmail REST API with an OAuth grant (`email/oauth.ts`); the scopes are
// exactly `gmail.send` and `gmail.readonly`.
//
// Send error mapping: 429 or a rate-limit 403 -> throttled; 401 -> one token refresh, then
// auth_expired; a refused grant -> the mailbox moves to `needs_reauth` (Today shows it); other
// 4xx -> blocked_by_policy; 5xx or a connection lost after the request went out ->
// outcome_unknown (reconciliation looks the Message-ID up with `findByMessageId`, never resends
// blindly); a connection that could not be opened -> unavailable.
//
// Sync: the history cursor (`{ historyId }`) lives in `channel_account.imap_cursor` (the
// mailbox's sync cursor column). Each message goes through the same `ingestMail` as IMAP, so
// threading, classification and effects are identical, and the unique rfc_message_id keeps a
// re-sync idempotent.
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
  GOOGLE_OAUTH_ENDPOINTS,
  OAUTH_STATE_TTL_MS,
  authorizeUrl,
  exchangeCode,
  googleProvider,
  grantCredentialName,
  isReauthRequired,
  loadGrant,
  loadOAuthClient,
  redirectUriFor,
  refreshAccessToken,
  signState,
  storeGrant,
  verifyState,
  type OAuthEndpoints,
} from './oauth.js';

export const GMAIL_API = 'https://gmail.googleapis.com';

export interface GoogleEndpoints extends OAuthEndpoints {
  /** Gmail REST API base URL. */
  gmail: string;
}
export const GOOGLE_ENDPOINTS: GoogleEndpoints = { ...GOOGLE_OAUTH_ENDPOINTS, gmail: GMAIL_API };

export interface GmailDeps {
  db: Db;
  /** Public base URL for unsubscribe links (`ZTR_BASE_URL`). */
  baseUrl?: string;
  /** Google endpoints; tests point them at a local stub server. */
  google?: GoogleEndpoints;
  fetch?: typeof fetch;
  clock?: { now(): Date };
}

/** What a Gmail mailbox keeps in `channel_account.health` (no SMTP/IMAP connection settings). */
export interface GmailHealth {
  provider: 'gmail';
  /** Credential holding the refresh token. */
  grant: string;
  gmail?: 'ok' | 'failed';
  checkedAt?: string;
  lastError?: string | null;
  [k: string]: unknown;
}

export interface GmailCursor {
  historyId: string;
}

const TIMEOUT_MS = 30_000;
const endpointsOf = (deps: GmailDeps) => deps.google ?? GOOGLE_ENDPOINTS;
const nowOf = (deps: GmailDeps) => deps.clock?.now() ?? new Date();
const fetchOf = (deps: GmailDeps) => deps.fetch ?? fetch;

export function gmailHealthOf(account: Pick<ChannelAccount, 'health' | 'address'>): GmailHealth {
  const h = account.health as Partial<GmailHealth> | null;
  return {
    ...(h ?? {}),
    provider: 'gmail',
    grant: typeof h?.grant === 'string' ? h.grant : grantCredentialName('google', account.address),
  } as GmailHealth;
}

function cursorOf(v: unknown): GmailCursor | null {
  const c = v as Partial<GmailCursor> | null;
  return c && typeof c.historyId === 'string' && c.historyId ? (c as GmailCursor) : null;
}

// ---- access tokens ------------------------------------------------------------------------

/** In-memory access tokens per mailbox (never persisted, never logged). */
const accessTokens = new Map<string, { token: string; expiresAt: number }>();

/** Moves the mailbox to `needs_reauth`; sending and sync stop until a human reconnects it. */
export async function markNeedsReauth(db: Db, account: Pick<ChannelAccount, 'id' | 'workspaceId'>, why: string, now: Date): Promise<void> {
  accessTokens.delete(account.id);
  await withWorkspace(db, account.workspaceId, async (tx) => {
    const [row] = await tx.select().from(schema.channelAccount).where(eq(schema.channelAccount.id, account.id)).for('update');
    if (!row || row.status === 'needs_reauth') return;
    const health = { ...gmailHealthOf(row), gmail: 'failed', lastError: why, checkedAt: now.toISOString() };
    await tx
      .update(schema.channelAccount)
      .set({ status: 'needs_reauth', health, updatedAt: now })
      .where(eq(schema.channelAccount.id, row.id));
    await emitEvent(tx, account.workspaceId, {
      type: 'mailbox.needs_reauth',
      actor: 'system:gmail',
      entityType: 'channel_account',
      entityId: row.id,
      payload: { id: row.id, address: row.address, from: row.status },
    });
  });
}

/** A valid access token for the mailbox, refreshing it when needed. */
export async function gmailAccessToken(deps: GmailDeps, account: ChannelAccount, opts: { force?: boolean } = {}): Promise<string> {
  const now = nowOf(deps);
  const cached = accessTokens.get(account.id);
  if (!opts.force && cached && cached.expiresAt - 60_000 > now.getTime()) return cached.token;
  const loaded = await withWorkspace(deps.db, account.workspaceId, async (tx) => {
    const grant = await loadGrant(tx, gmailHealthOf(account).grant);
    const client = grant ? await loadOAuthClient(tx, grant.client) : null;
    return { grant, client };
  });
  if (!loaded.grant || !loaded.client) {
    const why = !loaded.grant ? 'the Google sign-in for this mailbox is missing' : 'the Google OAuth client credential is missing';
    await markNeedsReauth(deps.db, account, why, now);
    throw new ZtrError('auth_expired', why, { reason: 'needs_reauth' });
  }
  const p = googleProvider(endpointsOf(deps));
  try {
    const t = await refreshAccessToken(p, loaded.client, loaded.grant.refreshToken, now, fetchOf(deps));
    accessTokens.set(account.id, { token: t.accessToken, expiresAt: t.expiresAt.getTime() });
    return t.accessToken;
  } catch (err) {
    if (isReauthRequired(err)) await markNeedsReauth(deps.db, account, (err as Error).message, now);
    throw err;
  }
}

/** Forgets cached access tokens (tests; a reconnect replaces the grant). */
export function forgetGmailToken(accountId?: string): void {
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

/** Authorized call with one refresh-and-retry on 401. */
async function gmailCall(deps: GmailDeps, account: ChannelAccount, path: string, init: RequestInit = {}): Promise<Attempt> {
  const url = `${endpointsOf(deps).gmail.replace(/\/+$/, '')}${path}`;
  const withAuth = (token: string): RequestInit => ({
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${token}`, accept: 'application/json' },
  });
  const first = await attempt(fetchOf(deps), url, withAuth(await gmailAccessToken(deps, account)));
  if (first.kind !== 'response' || first.res.status !== 401) return first;
  return attempt(fetchOf(deps), url, withAuth(await gmailAccessToken(deps, account, { force: true })));
}

async function errorReason(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: { errors?: { reason?: string }[]; status?: string } } | null;
  return body?.error?.errors?.[0]?.reason ?? body?.error?.status ?? '';
}

/** Maps a non-2xx Gmail response for a read call. */
async function readError(res: Response, what: string): Promise<ZtrError> {
  const reason = await errorReason(res);
  if (res.status === 429 || /rateLimit/i.test(reason)) return new ZtrError('throttled', `Gmail asked to retry ${what} later`);
  if (res.status === 401) return new ZtrError('auth_expired', `Gmail refused the sign-in for ${what}`);
  if (res.status === 404) return new ZtrError('not_found', `Gmail has no such resource (${what})`);
  if (res.status >= 500) return new ZtrError('unavailable', `Gmail is unavailable (${res.status}) for ${what}`);
  return new ZtrError('forbidden', `Gmail refused ${what} (${res.status}${reason ? ` ${reason}` : ''})`);
}

const unreachable = (what: string) => new ZtrError('unavailable', `cannot reach Gmail for ${what}`);

async function readJson<T>(deps: GmailDeps, account: ChannelAccount, path: string, what: string): Promise<T> {
  const r = await gmailCall(deps, account, path);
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

/** Sends one message through the Gmail API, with the error mapping above. Not exported: it checks no recipient. */
async function deliverGmail(deps: GmailDeps, account: ChannelAccount, mail: SendMailOptions): Promise<{ providerRef: string }> {
  const raw = await compose(mail);
  let r: Attempt;
  try {
    r = await gmailCall(deps, account, '/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ raw: raw.toString('base64url') }),
    });
  } catch (err) {
    // Token refresh failed before anything was sent.
    if (err instanceof ZtrError) throw err;
    throw unreachable('sending');
  }
  if (r.kind === 'not_sent') throw unreachable('sending');
  if (r.kind === 'lost') throw new ZtrError('outcome_unknown', 'the connection to Gmail dropped after the message was sent');
  const res = r.res;
  if (res.ok) {
    const body = (await res.json().catch(() => ({}))) as { id?: unknown };
    if (typeof body.id !== 'string') throw new ZtrError('outcome_unknown', 'Gmail answered without a message id');
    return { providerRef: body.id };
  }
  const reason = await errorReason(res);
  if (res.status === 429 || (res.status === 403 && /rateLimit|quota/i.test(reason))) {
    throw new ZtrError('throttled', `Gmail asked to retry later (${res.status}${reason ? ` ${reason}` : ''})`);
  }
  if (res.status === 401) {
    await markNeedsReauth(deps.db, account, 'Gmail refused the sign-in after a token refresh', nowOf(deps));
    throw new ZtrError('auth_expired', 'Gmail refused the sign-in', { reason: 'needs_reauth' });
  }
  // A 5xx after the request went out may still have been sent: never resend blindly.
  if (res.status >= 500) throw new ZtrError('outcome_unknown', `Gmail failed while sending (${res.status})`);
  throw new ZtrError('blocked_by_policy', `Gmail refused the message (${res.status}${reason ? ` ${reason}` : ''})`);
}

/** Owner mail from a Gmail mailbox. The recipient is read from the database here, before any request. */
export async function sendGmailToOwner(deps: GmailDeps, i: OwnerSendInput): Promise<{ providerRef: string }> {
  const { account } = i;
  const to = await withWorkspace(deps.db, account.workspaceId, (tx) => assertOwnerAddress(tx, account.workspaceId, i.to));
  return deliverGmail(deps, account, ownerMessage(account, to, i));
}

export function createGmailTransport(deps: GmailDeps): Transport {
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
      return deliverGmail(deps, account, {
        from: account.displayName ? { name: account.displayName, address: account.address } : account.address,
        to: i.to,
        subject: i.subject,
        text: built.text,
        ...(built.html !== undefined ? { html: built.html } : {}),
        messageId: i.messageId,
        headers: extra,
      });
    },

    sendToOwner: (i) => sendGmailToOwner(deps, i),

    async findByMessageId(account: ChannelAccount, messageId: string): Promise<{ found: boolean; providerRef?: string }> {
      const id = messageId.replace(/^<|>$/g, '');
      const q = new URLSearchParams({ q: `rfc822msgid:${id}`, includeSpamTrash: 'true', maxResults: '5' });
      const body = await readJson<{ messages?: { id: string }[] }>(deps, account, `/gmail/v1/users/me/messages?${q}`, 'the message lookup');
      const hit = body.messages?.[0];
      return hit ? { found: true, providerRef: hit.id } : { found: false };
    },
  };
}

// ---- sync ---------------------------------------------------------------------------------

/** Most messages handled per sync run; the rest wait for the next run. */
export const GMAIL_SYNC_BATCH = 200;

interface HistoryPage {
  history?: { id?: string; messagesAdded?: { message: { id: string; labelIds?: string[] } }[] }[];
  historyId?: string;
  nextPageToken?: string;
}

async function loadAccount(db: Db, workspaceId: string, id: string): Promise<ChannelAccount> {
  return withWorkspace(db, workspaceId, async (tx: Tx) => {
    const [a] = await tx.select().from(schema.channelAccount).where(eq(schema.channelAccount.id, id));
    if (!a) throw new ZtrError('not_found', `channel account "${id}" not found`);
    return a;
  });
}

/**
 * Syncs one Gmail mailbox by history id. The first run only records where the mailbox is (no
 * backfill, like a new IMAP cursor). A history id Gmail no longer knows (404) restarts from the
 * current one. `disconnected` and `needs_reauth` mailboxes are skipped.
 */
export async function gmailSync(deps: GmailDeps, account: Pick<ChannelAccount, 'id' | 'workspaceId'>): Promise<SyncResult> {
  const a = await loadAccount(deps.db, account.workspaceId, account.id);
  const result: SyncResult = { fetched: 0, matched: 0, unmatched: 0 };
  if (a.kind !== 'gmail' || a.status === 'disconnected' || a.status === 'needs_reauth') return result;
  const setCursor = (historyId: string) =>
    withWorkspace(deps.db, a.workspaceId, (tx) =>
      tx
        .update(schema.channelAccount)
        .set({ imapCursor: { historyId } satisfies GmailCursor, lastSyncedAt: nowOf(deps) })
        .where(eq(schema.channelAccount.id, a.id)),
    );

  const cursor = cursorOf(a.imapCursor);
  const profile = async () =>
    (await readJson<{ historyId: string }>(deps, a, '/gmail/v1/users/me/profile', 'the mailbox profile')).historyId;
  if (!cursor) {
    await setCursor(await profile());
    return result;
  }

  const ids: string[] = [];
  let latest = cursor.historyId;
  let full = false;
  let pageToken: string | undefined;
  do {
    const q = new URLSearchParams({ startHistoryId: cursor.historyId, historyTypes: 'messageAdded', labelId: 'INBOX' });
    if (pageToken) q.set('pageToken', pageToken);
    let page: HistoryPage;
    try {
      page = await readJson<HistoryPage>(deps, a, `/gmail/v1/users/me/history?${q}`, 'the mailbox history');
    } catch (err) {
      if (err instanceof ZtrError && err.code === 'not_found') {
        await setCursor(await profile());
        return result;
      }
      throw err;
    }
    for (const h of page.history ?? []) {
      for (const added of h.messagesAdded ?? []) {
        const m = added.message;
        if (m.labelIds?.includes('SENT') || ids.includes(m.id)) continue;
        ids.push(m.id);
      }
      if (ids.length >= GMAIL_SYNC_BATCH) {
        // Batch full: resume from this record next run (re-reading it is harmless).
        full = true;
        if (h.id) latest = h.id;
        break;
      }
    }
    if (!full && page.historyId) latest = page.historyId;
    pageToken = full ? undefined : page.nextPageToken;
  } while (pageToken);

  for (const id of ids.slice(0, GMAIL_SYNC_BATCH)) {
    let raw: string;
    try {
      raw = (await readJson<{ raw: string }>(deps, a, `/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=raw`, 'a message')).raw;
    } catch (err) {
      if (err instanceof ZtrError && err.code === 'not_found') continue; // deleted meanwhile
      throw err;
    }
    const mail = await simpleParser(Buffer.from(raw, 'base64url'));
    const kind = await withWorkspace(deps.db, a.workspaceId, (tx) => ingestMail(tx, deps, a, mail, `gmail:${a.id}:${id}`));
    result.fetched++;
    if (kind === 'none') result.unmatched++;
    else result.matched++;
  }
  // A crash before this line re-reads the same history: ingestMail is idempotent per Message-ID.
  await setCursor(latest);
  return result;
}

/** Health check for a Gmail mailbox: the grant still yields a token and the profile answers. */
export async function gmailCheck(deps: GmailDeps, workspaceId: string, channelAccountId: string): Promise<{ ok: boolean; status: ChannelAccount['status'] }> {
  const a = await loadAccount(deps.db, workspaceId, channelAccountId);
  const now = nowOf(deps);
  let error: string | null = null;
  try {
    await readJson(deps, a, '/gmail/v1/users/me/profile', 'the mailbox profile');
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return withWorkspace(deps.db, workspaceId, async (tx) => {
    const [row] = await tx.select().from(schema.channelAccount).where(eq(schema.channelAccount.id, a.id)).for('update');
    if (!row) throw new ZtrError('not_found', `channel account "${a.id}" not found`);
    const health = { ...gmailHealthOf(row), gmail: error === null ? 'ok' : 'failed', lastError: error, checkedAt: now.toISOString() };
    await tx.update(schema.channelAccount).set({ health, updatedAt: now }).where(eq(schema.channelAccount.id, row.id));
    return { ok: error === null, status: row.status };
  });
}

// ---- connect (OAuth authorization-code flow) ------------------------------------------------

export interface GmailConnectStart {
  authorizeUrl: string;
  redirectUri: string;
  expiresAt: Date;
}

/**
 * Builds the Google authorize URL for the workspace. The OAuth client must already be stored as
 * credential `clientCredential` (entered through `secrets.request_link`).
 */
export async function startGmailConnect(
  tx: Tx,
  o: { workspaceId: string; principalId: string; baseUrl: string | undefined; clientCredential: string; now: Date; google?: GoogleEndpoints },
): Promise<GmailConnectStart> {
  if (!o.baseUrl) throw new ZtrError('unavailable', 'ZTR_BASE_URL is required to build the Google redirect URI');
  const client = await loadOAuthClient(tx, o.clientCredential);
  if (!client) {
    throw new ZtrError('not_found', `the Google OAuth client "${o.clientCredential}" is not stored yet; request a secure link with secrets.request_link`, {
      credentialName: o.clientCredential,
      hint: 'use secrets.request_link',
    });
  }
  const redirectUri = redirectUriFor(o.baseUrl);
  const state = signState({ ws: o.workspaceId, provider: 'google', client: o.clientCredential, by: o.principalId }, o.now);
  const p = googleProvider(o.google ?? GOOGLE_ENDPOINTS);
  return { authorizeUrl: authorizeUrl(p, client, redirectUri, state), redirectUri, expiresAt: new Date(o.now.getTime() + OAUTH_STATE_TTL_MS) };
}

/**
 * The OAuth callback: verifies `state`, exchanges the code, reads the Gmail address and history
 * id, stores the refresh token as an encrypted credential and upserts the `gmail` mailbox as
 * `active` (a reconnect of a `needs_reauth` mailbox makes it active again).
 */
export async function completeGmailConnect(
  deps: GmailDeps,
  q: { code: string; state: string },
): Promise<{ workspaceId: string; channelAccountId: string; address: string }> {
  const now = nowOf(deps);
  const s = verifyState(q.state, now);
  if (s.provider !== 'google') throw new ZtrError('forbidden', 'the sign-in link is invalid or has expired; start again');
  if (!deps.baseUrl) throw new ZtrError('unavailable', 'ZTR_BASE_URL is required to complete the Google sign-in');
  const client = await withWorkspace(deps.db, s.ws, (tx) => loadOAuthClient(tx, s.client));
  if (!client) throw new ZtrError('not_found', 'the Google OAuth client credential is missing');
  const p = googleProvider(endpointsOf(deps));
  const tokens = await exchangeCode(p, client, q.code, redirectUriFor(deps.baseUrl), now, fetchOf(deps));
  if (!tokens.refreshToken) {
    throw new ZtrError('invalid_input', 'Google returned no refresh token; remove the app from the Google account and connect again');
  }
  if (tokens.scope) {
    const granted = new Set(tokens.scope.split(/\s+/));
    const missing = p.scopes.filter((x) => !granted.has(x));
    if (missing.length > 0) throw new ZtrError('forbidden', `Google did not grant ${missing.join(', ')}; allow both permissions`);
  }
  const url = `${endpointsOf(deps).gmail.replace(/\/+$/, '')}/gmail/v1/users/me/profile`;
  let res: Response;
  try {
    res = await fetchOf(deps)(url, { headers: { authorization: `Bearer ${tokens.accessToken}`, accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw unreachable('the mailbox profile');
  }
  if (!res.ok) throw await readError(res, 'the mailbox profile');
  const profile = (await res.json()) as { emailAddress?: string; historyId?: string };
  if (typeof profile.emailAddress !== 'string') throw new ZtrError('unavailable', 'Gmail returned no address');
  const address = profile.emailAddress.trim().toLowerCase();
  const grant = grantCredentialName('google', address);

  const row = await withWorkspace(deps.db, s.ws, async (tx) => {
    await storeGrant(tx, grant, { refreshToken: tokens.refreshToken!, client: s.client });
    const [cred] = await tx.select({ id: schema.credential.id }).from(schema.credential).where(eq(schema.credential.name, grant));
    const health: GmailHealth = { provider: 'gmail', grant, gmail: 'ok', checkedAt: now.toISOString(), lastError: null };
    const values = {
      kind: 'gmail' as const,
      status: 'active' as const,
      health,
      credentialId: cred!.id,
      ...(typeof profile.historyId === 'string' ? { imapCursor: { historyId: profile.historyId } satisfies GmailCursor } : {}),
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
      payload: { id: r!.id, address, status: 'active', provider: 'gmail' },
    });
    return r!;
  });
  accessTokens.set(row.id, { token: tokens.accessToken, expiresAt: tokens.expiresAt.getTime() });
  return { workspaceId: s.ws, channelAccountId: row.id, address };
}
