import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { ZtrError } from '@ztr/sdk';
import { requirePrincipal } from '../http/actions-routes.js';
import type { AppEnv } from '../http/context.js';
import { clientIp } from '../http/client-ip.js';
import { claimInstance, getSystemStatus, type ClaimInput } from './bootstrap.js';
import { resetPassword, type ResetInput } from './password-reset.js';
import { createPairedKey, PAIRING_POLL_SECONDS, Pairings, type AllowedBy } from './pairing.js';

/** The Better Auth surface the app mounts. */
export interface AuthHandler {
  handler(request: Request): Promise<Response>;
}

/**
 * Mounts Better Auth at `/api/auth/*` and its discovery documents at `/.well-known/*`
 * (OAuth authorization-server metadata, OIDC configuration and the MCP protected-resource
 * metadata). The sign-in and consent pages are served by the web server, not here.
 */
export function mountAuth(app: Hono<AppEnv>, auth: AuthHandler): void {
  app.all('/api/auth/*', (c) => auth.handler(withClientIp(c.req.raw, clientIp(c))));
  app.on(['GET', 'HEAD'], '/.well-known/*', (c) => auth.handler(withClientIp(withoutTrailingSlash(c.req.raw), clientIp(c))));
}

/** A client given `<origin>/mcp/` may look for the metadata of `/mcp` with that slash. */
function withoutTrailingSlash(req: Request): Request {
  const url = new URL(req.url);
  if (!url.pathname.endsWith('/')) return req;
  url.pathname = url.pathname.replace(/\/+$/, '');
  return new Request(url, { method: req.method, headers: req.headers });
}

/**
 * Header Better Auth reads the client address from (auth.config.ts `ipAddressHeaders`). Core
 * always overwrites it with the address resolved through the trusted proxy chain, so a client
 * cannot set it, and Better Auth's own limiter keys on the real client instead of collapsing
 * every multi-hop `X-Forwarded-For` into one shared bucket (SR-1).
 */
export const CLIENT_IP_HEADER = 'x-ztr-client-ip';

function withClientIp(req: Request, ip: string): Request {
  const headers = new Headers(req.headers);
  headers.set(CLIENT_IP_HEADER, ip);
  return new Request(req, { headers });
}

async function objectOf(c: Context<AppEnv>): Promise<object> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new ZtrError('invalid_input', 'Body must be JSON');
  }
  if (typeof body !== 'object' || body === null) throw new ZtrError('invalid_input', 'Body must be an object');
  return body;
}

/**
 * Public endpoints: `GET /api/v1/system/status`, and two that need the token of a one-time link made on the server:
 * `POST /api/v1/system/claim` (`ztr setup-link`) and `POST /api/v1/system/reset-password` (`ztr reset-password`).
 */
export function mountSystem(app: Hono<AppEnv>): void {
  app.get('/api/v1/system/status', async (c) => c.json(await getSystemStatus(c.get('deps'))));
  app.post('/api/v1/system/claim', async (c) => {
    const result = await claimInstance(c.get('deps'), (await objectOf(c)) as ClaimInput);
    return c.json(result, 201);
  });
  app.post('/api/v1/system/reset-password', async (c) => {
    const result = await resetPassword(c.get('deps'), (await objectOf(c)) as ResetInput);
    c.header('cache-control', 'no-store');
    return c.json(result);
  });
}

const CollectInput = z.object({ secret: z.string().min(1).max(200) });
const PairingCode = z.string().min(1).max(40);
const AnswerInput = z.object({ code: PairingCode, allow: z.boolean() });
/** Two of these routes are open to anybody, and none carries more than a code or a secret. */
const MAX_PAIRING_BODY_BYTES = 4 * 1024;

async function bodyOf<T extends z.ZodType>(c: Context<AppEnv>, shape: T): Promise<z.output<T>> {
  const parsed = shape.safeParse(await c.req.json().catch(() => undefined));
  // Never echo the input: it may carry the terminal's secret.
  if (!parsed.success) throw new ZtrError('invalid_input', 'Invalid pairing request');
  return parsed.data;
}

/** Only the owner answers a terminal, signed in to the web app: no key, no assistant, no other member. */
function ownerOf(c: Context<AppEnv>): AllowedBy {
  const p = c.get('principal');
  if (p?.kind !== 'user' || !p.userId || p.role !== 'owner') throw new ZtrError('forbidden', 'Only the workspace owner may allow a terminal');
  return { userId: p.userId, workspaceId: p.workspaceId };
}

const notWaiting = () => new ZtrError('not_found', 'No terminal is waiting with this code');

/**
 * Pairing the terminal (`pairing.ts`):
 * - `POST /api/v1/pairing/start`     the terminal: a code to show and a secret to keep (works before the claim);
 * - `POST /api/v1/pairing/collect`   the terminal, with its secret: `waiting`, `denied`, `expired`, or `allowed` with the key, once;
 * - `GET  /api/v1/pairing/request`   the owner's page: the waiting request with `?code=`;
 * - `POST /api/v1/pairing/answer`    the owner's page: `{ code, allow }`, same origin only.
 */
export function mountPairing(app: Hono<AppEnv>, pairings: Pairings): void {
  app.use(
    '/api/v1/pairing/*',
    bodyLimit({ maxSize: MAX_PAIRING_BODY_BYTES, onError: (c) => c.json({ error: { code: 'invalid_input', message: 'request body is too large' } }, 413) }),
    async (c, next) => {
      await next();
      c.header('cache-control', 'no-store');
    },
  );
  app.use('/api/v1/pairing/request', requirePrincipal);
  app.use('/api/v1/pairing/answer', requirePrincipal);

  app.post('/api/v1/pairing/start', (c) => {
    const { code, secret, expiresAt } = pairings.start();
    // Never with the code: a link that carries one could come from a stranger, for the stranger's terminal.
    const pairUrl = `${c.get('deps').env.ZTR_BASE_URL}/pair`;
    return c.json({ code, secret, pairUrl, expiresAt, pollSeconds: PAIRING_POLL_SECONDS }, 201);
  });

  app.post('/api/v1/pairing/collect', async (c) => {
    const { secret } = await bodyOf(c, CollectInput);
    const r = pairings.collect(secret);
    if (r.status !== 'allowed') return c.json({ status: r.status });
    return c.json({ status: r.status, key: await createPairedKey(c.get('deps'), r.by) });
  });

  app.get('/api/v1/pairing/request', (c) => {
    ownerOf(c);
    const code = PairingCode.safeParse(c.req.query('code'));
    const request = code.success ? pairings.waiting(code.data) : null;
    if (!request) throw notWaiting();
    return c.json(request);
  });

  app.post('/api/v1/pairing/answer', async (c) => {
    const owner = ownerOf(c);
    const { code, allow } = await bodyOf(c, AnswerInput);
    if (!pairings.answer(code, allow ? owner : 'denied')) throw notWaiting();
    return c.json({ status: allow ? 'allowed' : 'denied' });
  });
}
