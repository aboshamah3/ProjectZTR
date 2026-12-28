// Provider-neutral OAuth 2 helper: authorization-code grant and refresh, over plain
// `fetch`. Used by the Gmail transport and the Microsoft Graph transport.
//
// - The OAuth client (id + secret) is a workspace credential the human enters through a secure
//   link (`secrets.request_link`), never a tool argument. Self-hosters bring their own app.
// - Tokens are stored as encrypted credentials (`putCredential`); access tokens live only in
//   memory. No token, code or secret is ever logged or put into an error message.
// - `state` is an HMAC-signed, expiring blob that names the workspace, so the unauthenticated
//   callback knows where to store the grant and cannot be forged.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { workspaceKey } from '../crypto/keys.js';
import { getCredential, putCredential } from '../credentials/broker.js';
import { rememberSecret } from '../credentials/redact.js';

export type OAuthProviderId = 'google' | 'microsoft';
export const OAUTH_PROVIDERS: readonly OAuthProviderId[] = ['google', 'microsoft'];

export interface OAuthEndpoints {
  authorize: string;
  token: string;
}

export interface OAuthProvider {
  id: OAuthProviderId;
  endpoints: OAuthEndpoints;
  scopes: readonly string[];
  /** Extra query parameters on the authorize URL (Google: offline access, always ask for consent). */
  authorizeParams: Record<string, string>;
}

/** Exactly these two scopes: send, and read for reply detection. Nothing else is requested. */
export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
] as const;

export const GOOGLE_OAUTH_ENDPOINTS: OAuthEndpoints = {
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
};

export function googleProvider(endpoints: OAuthEndpoints = GOOGLE_OAUTH_ENDPOINTS): OAuthProvider {
  return {
    id: 'google',
    endpoints,
    scopes: GOOGLE_SCOPES,
    // `prompt=consent` makes Google return a refresh token on every connect, also a reconnect.
    authorizeParams: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false' },
  };
}

/** Default credential name of the Google OAuth client (fields `client_id`, `client_secret`). */
export const GOOGLE_CLIENT_CREDENTIAL = 'google-oauth-client';

/** Exactly these three scopes (Microsoft Graph): send, read for reply detection, and a refresh token. */
export const MICROSOFT_SCOPES = ['Mail.Send', 'Mail.Read', 'offline_access'] as const;

/**
 * Microsoft identity platform v2 endpoints. `{tenant}` is replaced by the OAuth client's
 * `tenant_id` (single-tenant apps), else `common` (any work, school or personal account).
 */
export const MICROSOFT_OAUTH_ENDPOINTS: OAuthEndpoints = {
  authorize: 'https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize',
  token: 'https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token',
};

export function microsoftProvider(endpoints: OAuthEndpoints = MICROSOFT_OAUTH_ENDPOINTS, tenant?: string): OAuthProvider {
  const t = tenant && /^[\w.-]{1,100}$/.test(tenant) ? tenant : 'common';
  return {
    id: 'microsoft',
    endpoints: { authorize: endpoints.authorize.replace('{tenant}', t), token: endpoints.token.replace('{tenant}', t) },
    scopes: MICROSOFT_SCOPES,
    authorizeParams: { response_mode: 'query', prompt: 'select_account' },
  };
}

/** Default credential name of the Microsoft app registration (fields `client_id`, `client_secret`, optional `tenant_id`). */
export const MICROSOFT_CLIENT_CREDENTIAL = 'microsoft-oauth-client';

export const defaultClientCredential = (p: OAuthProviderId): string =>
  p === 'microsoft' ? MICROSOFT_CLIENT_CREDENTIAL : GOOGLE_CLIENT_CREDENTIAL;

/** Callback path; the redirect URI is `<ZTR_BASE_URL>` + this path (Caddy sends `/api/*` to core). */
export const OAUTH_CALLBACK_PATH = '/api/v1/mailboxes/oauth/google/callback';

/** Callback path per provider (`OAUTH_CALLBACK_PATH` for Google). */
export const oauthCallbackPath = (p: OAuthProviderId): string => `/api/v1/mailboxes/oauth/${p}/callback`;

export function redirectUriFor(baseUrl: string, provider: OAuthProviderId = 'google'): string {
  return `${baseUrl.replace(/\/+$/, '')}${oauthCallbackPath(provider)}`;
}

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
  /** Microsoft only: directory (tenant) id of a single-tenant app. */
  tenantId?: string;
}

/**
 * The OAuth client stored under `name`. A secure link with a non-secret `client_id` field and a
 * secret `client_secret` field stores the secret as the value and the id in `meta`; a link that
 * marks both secret stores a JSON object. Both shapes are accepted. `null` when not entered yet.
 */
export async function loadOAuthClient(tx: Tx, name: string): Promise<OAuthClient | null> {
  const value = await getCredential(tx, name);
  if (value === null) return null;
  const [row] = await tx.select({ meta: schema.credential.meta }).from(schema.credential).where(eq(schema.credential.name, name));
  const meta = (row?.meta ?? {}) as { client_id?: unknown; tenant_id?: unknown };
  type Parsed = { client_id?: unknown; client_secret?: unknown; tenant_id?: unknown };
  let parsed: Parsed | null = null;
  if (value.startsWith('{')) {
    try {
      parsed = JSON.parse(value) as Parsed;
    } catch {
      parsed = null;
    }
  }
  const clientId = typeof parsed?.client_id === 'string' ? parsed.client_id : typeof meta.client_id === 'string' ? meta.client_id : null;
  const clientSecret = parsed ? (typeof parsed.client_secret === 'string' ? parsed.client_secret : null) : value;
  if (!clientId || !clientSecret) {
    throw new ZtrError('invalid_input', `credential "${name}" needs a client_id and a client_secret`);
  }
  const tenant = typeof parsed?.tenant_id === 'string' ? parsed.tenant_id : typeof meta.tenant_id === 'string' ? meta.tenant_id : '';
  return { clientId, clientSecret, ...(tenant.trim() ? { tenantId: tenant.trim() } : {}) };
}

// ---- state --------------------------------------------------------------------------------

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export interface OAuthState {
  /** Workspace the grant belongs to. */
  ws: string;
  provider: OAuthProviderId;
  /** Credential name of the OAuth client. */
  client: string;
  /** Principal that started the flow (recorded on the connect event). */
  by: string;
  /** Microsoft only: the mailbox address the admin named (login hint; used when the token names none). */
  hint?: string;
  /** Expiry, epoch ms. */
  exp: number;
  nonce: string;
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** Domain-separated MAC over the payload with the workspace's derived key. */
function mac(ws: string, payload: string): Buffer {
  return createHmac('sha256', workspaceKey('secret-link', ws)).update(`oauth-state\u0000${payload}`, 'utf8').digest();
}

export function signState(s: Omit<OAuthState, 'exp' | 'nonce'>, now: Date): string {
  const full: OAuthState = { ...s, exp: now.getTime() + OAUTH_STATE_TTL_MS, nonce: randomBytes(12).toString('hex') };
  const payload = b64u(JSON.stringify(full));
  return `${payload}.${b64u(mac(full.ws, payload))}`;
}

/** Verifies signature and expiry; throws `forbidden` otherwise. */
export function verifyState(state: string, now: Date): OAuthState {
  const bad = () => new ZtrError('forbidden', 'the sign-in link is invalid or has expired; start again');
  const dot = state.indexOf('.');
  if (dot <= 0 || state.length > 2000) throw bad();
  const payload = state.slice(0, dot);
  let s: OAuthState;
  try {
    s = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as OAuthState;
  } catch {
    throw bad();
  }
  if (!s || typeof s.ws !== 'string' || !s.ws || !OAUTH_PROVIDERS.includes(s.provider) || typeof s.client !== 'string') throw bad();
  const want = mac(s.ws, payload);
  const got = Buffer.from(state.slice(dot + 1), 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw bad();
  if (typeof s.exp !== 'number' || s.exp < now.getTime()) throw bad();
  return s;
}

// ---- grants -------------------------------------------------------------------------------

export function authorizeUrl(p: OAuthProvider, client: OAuthClient, redirectUri: string, state: string): string {
  const u = new URL(p.endpoints.authorize);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', client.clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('scope', p.scopes.join(' '));
  u.searchParams.set('state', state);
  for (const [k, v] of Object.entries(p.authorizeParams)) u.searchParams.set(k, v);
  return u.toString();
}

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresAt: Date;
  scope?: string;
}

/** The provider no longer accepts the grant (expired, revoked, or the client was deleted). */
export function reauthRequired(message: string): ZtrError {
  return new ZtrError('auth_expired', message, { reason: 'needs_reauth' });
}
export const isReauthRequired = (err: unknown): boolean =>
  err instanceof ZtrError && (err.details as { reason?: unknown } | undefined)?.reason === 'needs_reauth';

async function tokenRequest(
  p: OAuthProvider,
  body: Record<string, string>,
  now: Date,
  doFetch: typeof fetch,
): Promise<TokenSet> {
  let res: Response;
  try {
    res = await doFetch(p.endpoints.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(body).toString(),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ZtrError('unavailable', `cannot reach the ${p.id} sign-in service`);
  }
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
  };
  if (!res.ok) {
    // Only the error code is surfaced: a token endpoint error description can echo request data.
    const code = typeof data.error === 'string' ? data.error.replace(/[^\w.-]/g, '').slice(0, 60) : `http_${res.status}`;
    if (code === 'invalid_grant' || code === 'invalid_client' || code === 'unauthorized_client') {
      throw reauthRequired(`the ${p.id} sign-in is no longer valid (${code}); reconnect the mailbox`);
    }
    if (res.status === 429) throw new ZtrError('throttled', `the ${p.id} sign-in service asked to retry later`);
    if (res.status >= 500) throw new ZtrError('unavailable', `the ${p.id} sign-in service is unavailable (${res.status})`);
    throw new ZtrError('invalid_input', `the ${p.id} sign-in service refused the request (${code})`);
  }
  if (typeof data.access_token !== 'string') throw new ZtrError('unavailable', `the ${p.id} sign-in service returned no access token`);
  rememberSecret(data.access_token);
  if (typeof data.refresh_token === 'string') rememberSecret(data.refresh_token);
  const ttl = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600;
  return {
    accessToken: data.access_token,
    ...(typeof data.refresh_token === 'string' ? { refreshToken: data.refresh_token } : {}),
    expiresAt: new Date(now.getTime() + ttl * 1000),
    ...(typeof data.scope === 'string' ? { scope: data.scope } : {}),
  };
}

export function exchangeCode(
  p: OAuthProvider,
  client: OAuthClient,
  code: string,
  redirectUri: string,
  now: Date,
  doFetch: typeof fetch = fetch,
): Promise<TokenSet> {
  return tokenRequest(
    p,
    { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: client.clientId, client_secret: client.clientSecret },
    now,
    doFetch,
  );
}

export function refreshAccessToken(
  p: OAuthProvider,
  client: OAuthClient,
  refreshToken: string,
  now: Date,
  doFetch: typeof fetch = fetch,
): Promise<TokenSet> {
  return tokenRequest(
    p,
    { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: client.clientId, client_secret: client.clientSecret },
    now,
    doFetch,
  );
}

/** Credential name of a mailbox's stored grant. */
export const grantCredentialName = (provider: OAuthProviderId, address: string): string =>
  `oauth-${provider}-${address.toLowerCase()}`.slice(0, 100);

export interface StoredGrant {
  refreshToken: string;
  /** OAuth client credential the grant was issued to. */
  client: string;
}

export async function storeGrant(tx: Tx, name: string, grant: StoredGrant): Promise<void> {
  await putCredential(tx, { name, kind: 'api_key', value: { refresh_token: grant.refreshToken, client: grant.client } });
}

export async function loadGrant(tx: Tx, name: string, defaultClient: string = GOOGLE_CLIENT_CREDENTIAL): Promise<StoredGrant | null> {
  const raw = await getCredential(tx, name);
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as { refresh_token?: unknown; client?: unknown };
    if (typeof v.refresh_token !== 'string') return null;
    return { refreshToken: v.refresh_token, client: typeof v.client === 'string' ? v.client : defaultClient };
  } catch {
    return null;
  }
}
