// Public, unauthenticated routes: enquiry forms (`/f`), unsubscribe (`/u`, including RFC 8058
// one-click POST), one-time secret links (`/s`), signed webhooks (`/in`) and public tool pages
// (`/p`). Every route is rate limited, signature checked, gated by a 256-bit single-use token
// (secret links) or by the tool's own unguessable page key (pages).
import { randomBytes } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { and, eq, sql } from 'drizzle-orm';
import { ZtrError, parseToolPageSlug } from '@ztr/sdk';
import { schema, withWorkspace, type Tx } from '@ztr/db';
import type { AppEnv } from '../http/context.js';
import { toErrorResponse } from '../http/errors.js';
import { enqueueWith } from '../jobs/boss.js';
import { emitEvent } from '../registry/events.js';
import { resolveEntityId } from '../people/people.js';
import { permissionHistory, recordPermission } from '../permission/ledger.js';
import { isSuppressed } from '../permission/suppression.js';
import { verifyUnsubscribe, type UnsubscribePurpose } from '../permission/unsubscribe-token.js';
import { formBySlug, readEnquiry, submitEnquiry, SLUG_RE } from './forms.js';
import { HONEYPOT_FIELD, formPage, messagePage, unsubscribePage, unsubscribedPage } from './pages.js';
import { FORM_POSTS_PER_IP, WEBHOOK_POSTS_PER_ENDPOINT, WEBHOOK_POSTS_PER_IP, hitRateLimit, hitRateLimitInTx, ipBucket } from './rate-limit.js';
import { MAX_WEBHOOK_BYTES, assertBodySize, storeReceipt, type WebhookRegistry } from './webhooks.js';
import { toolPages, type PageRegistry } from './tool-pages.js';
import { secretLinkRateLimit } from '../http/limits.js';
import { secretLinkGet, secretLinkPost } from '../credentials/secret-link.js';

const WS_RE = /^[A-Za-z0-9_-]{1,100}$/;
/** SR-10: most bytes read from a public form, unsubscribe or secret-link POST. */
export const MAX_PUBLIC_FORM_BYTES = 64 * 1024;

const htmlHeaders = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
};

const html = (body: string, status = 200, extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { ...htmlHeaders, ...extra } });

/**
 * CSP for tool pages: no scripts at all (so no remote scripts), inline styles, images from the
 * page origin, data: or https, no frames, forms post back to this origin only.
 */
export const TOOL_PAGE_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** Per-browser-session view id cookie for tool pages (random, not linked to a person). */
export const PAGE_VIEW_COOKIE = 'ztr_pv';
const VIEW_ID_RE = /^[A-Za-z0-9_-]{22}$/;

function readViewId(c: Context<AppEnv>): string | null {
  const raw = c.req.header('cookie') ?? '';
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === PAGE_VIEW_COOKIE) {
      const v = rest.join('=');
      return VIEW_ID_RE.test(v) ? v : null;
    }
  }
  return null;
}

function isHttps(c: Context<AppEnv>): boolean {
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return proto === 'https' || new URL(c.req.url).protocol === 'https:';
}

// The client address for rate limiting comes from the trusted proxy chain (ZTR_TRUSTED_PROXIES).
import { clientIp } from '../http/client-ip.js';
export { clientIp };

async function workspaceExists(c: Context<AppEnv>, workspaceId: string): Promise<boolean> {
  if (!WS_RE.test(workspaceId)) return false;
  const res = await c
    .get('deps')
    .db.execute<{ ok: number }>(sql`select 1 as ok from organization where id = ${workspaceId} limit 1`);
  return res.rows.length > 0;
}

function retryAfter(err: unknown): Record<string, string> {
  const s = (err as ZtrError).details as { retryAfterSeconds?: number } | undefined;
  return s?.retryAfterSeconds ? { 'retry-after': String(s.retryAfterSeconds) } : {};
}

/** Records withdraw + suppression for the token's contact point unless already in effect. */
async function unsubscribe(tx: Tx, workspaceId: string, contactPointId: string, purpose: UnsubscribePurpose, now: Date, surface: string) {
  const cpT = schema.contactPoint;
  const [cp] = await tx
    .select({ id: cpT.id, personId: cpT.personId, kind: cpT.kind, valueCanonical: cpT.valueCanonical })
    .from(cpT)
    .where(and(eq(cpT.id, contactPointId), eq(cpT.kind, 'email')))
    .limit(1);
  // Unknown or erased address: nothing left to withdraw; the page still confirms.
  if (!cp) return;
  const personId = await resolveEntityId(tx, 'person', cp.personId);
  const latest = (await permissionHistory(tx, personId)).find(
    (e) => e.purpose === purpose && (e.contactPointId === null || e.contactPointId === cp.id),
  );
  if (latest?.kind === 'withdraw' && (await isSuppressed(tx, 'email', cp.valueCanonical))) return;

  await recordPermission(tx, {
    personId,
    contactPointId: cp.id,
    channel: 'email',
    purpose,
    kind: 'withdraw',
    lawfulBasis: 'consent',
    surface,
    evidence: { method: surface, at: now.toISOString() },
    occurredAt: now,
  });
  await emitEvent(tx, workspaceId, {
    type: 'permission.withdrawn',
    actor: `unsubscribe:${cp.id}`,
    entityType: 'person',
    entityId: personId,
    payload: { personId, contactPointId: cp.id, purpose, channel: 'email', surface },
  });
}

export function mountIngress(app: Hono<AppEnv>, webhooks: WebhookRegistry, pages: PageRegistry = toolPages): void {
  // SR-10: public bodies are capped while they stream in (chunked requests carry no
  // Content-Length), so a large body never sits in core's memory.
  const formLimit = bodyLimit({
    maxSize: MAX_PUBLIC_FORM_BYTES,
    onError: () => html(messagePage('Too large', 'This request is too large.'), 413),
  });
  for (const path of ['/f/*', '/u/*', '/s/*']) app.on('POST', path, formLimit);
  app.on(
    'POST',
    '/in/*',
    bodyLimit({
      maxSize: MAX_WEBHOOK_BYTES,
      onError: (c) => c.json({ error: { code: 'invalid_input', message: 'webhook body is too large' } }, 400),
    }),
  );
  // ---- Enquiry forms ----
  app.get('/f/:workspaceId/:slug', async (c) => {
    const { workspaceId, slug } = c.req.param();
    if (!WS_RE.test(workspaceId) || !SLUG_RE.test(slug)) return html(messagePage('Not found', 'This form does not exist.'), 404);
    const f = await withWorkspace(c.get('deps').db, workspaceId, (tx) => formBySlug(tx, slug));
    if (!f) return html(messagePage('Not found', 'This form does not exist.'), 404);
    return html(formPage({ action: c.req.path, title: f.title, fields: f.fields, consentText: f.consentText }));
  });

  app.post('/f/:workspaceId/:slug', async (c) => {
    const deps = c.get('deps');
    const { workspaceId, slug } = c.req.param();
    if (!WS_RE.test(workspaceId) || !SLUG_RE.test(slug)) return html(messagePage('Not found', 'This form does not exist.'), 404);
    const f = await withWorkspace(deps.db, workspaceId, (tx) => formBySlug(tx, slug));
    if (!f) return html(messagePage('Not found', 'This form does not exist.'), 404);

    let body: Record<string, unknown>;
    try {
      body = (await c.req.parseBody()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const thanks = () => html(messagePage(f.title, f.successMessage));

    // Honeypot filled in: answer like a success, store nothing.
    const hp = body[HONEYPOT_FIELD];
    if (typeof hp === 'string' && hp.trim() !== '') return thanks();

    const now = deps.clock.now();
    try {
      await hitRateLimit(deps.db, workspaceId, { bucket: `form:${ipBucket(workspaceId, clientIp(c))}`, ...FORM_POSTS_PER_IP }, now);
    } catch (err) {
      if (err instanceof ZtrError && err.code === 'throttled') {
        return html(messagePage('Too many requests', 'Please try again later.'), 429, retryAfter(err));
      }
      throw err;
    }

    const page = (error: string, values: Record<string, string> = {}) =>
      html(formPage({ action: c.req.path, title: f.title, fields: f.fields, consentText: f.consentText, values, error }), 400);
    let values;
    try {
      values = readEnquiry(f, body);
    } catch (err) {
      if (err instanceof ZtrError) return page(err.message);
      throw err;
    }
    if (body.consent !== 'yes') return page('Please confirm the consent statement.', values);
    try {
      await withWorkspace(deps.db, workspaceId, (tx) => submitEnquiry(tx, workspaceId, f, values, now));
    } catch (err) {
      if (err instanceof ZtrError && err.code === 'invalid_input') return page(err.message, values);
      throw err;
    }
    return thanks();
  });

  // ---- Unsubscribe (link and RFC 8058 one-click) ----
  const badLink = () => html(messagePage('Invalid link', 'This unsubscribe link is not valid.'), 400);

  app.get('/u/:token', (c) => {
    const token = c.req.param('token');
    if (!verifyUnsubscribe(token)) return badLink();
    return html(unsubscribePage(c.req.path));
  });

  app.post('/u/:token', async (c) => {
    const deps = c.get('deps');
    const claims = verifyUnsubscribe(c.req.param('token'));
    if (!claims) return badLink();
    let oneClick = false;
    try {
      const body = (await c.req.parseBody()) as Record<string, unknown>;
      oneClick = body['List-Unsubscribe'] === 'One-Click';
    } catch {
      // Any POST to a valid link unsubscribes; the body only tells us which surface was used.
    }
    const surface = oneClick ? 'list_unsubscribe_one_click' : 'unsubscribe_link';
    await withWorkspace(deps.db, claims.workspaceId, (tx) =>
      unsubscribe(tx, claims.workspaceId, claims.contactPointId, claims.purpose, deps.clock.now(), surface),
    );
    return html(unsubscribedPage());
  });

  // ---- One-time secret links; the token is never logged ----
  app.use('/s/:token', secretLinkRateLimit());
  app.get('/s/:token', async (c) => {
    const r = await secretLinkGet(c.get('deps').db, c.req.param('token'), c.req.path, c.get('deps').clock.now());
    return html(r.body, r.status);
  });
  app.post('/s/:token', async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.parseBody()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const deps = c.get('deps');
    const r = await secretLinkPost(deps.db, c.req.param('token'), c.req.path, body, deps.clock.now());
    return html(r.body, r.status);
  });

  // ---- Webhooks ----
  // GET verification handshake (Meta WhatsApp/Graph webhooks): echo `hub.challenge` only for the
  // stored verify token. Missing or wrong token → 403; malformed request → 400.
  app.get('/in/:workspaceId/:slug', async (c) => {
    const deps = c.get('deps');
    const { workspaceId, slug } = c.req.param();
    if (!webhooks.endpoint(slug) || !(await workspaceExists(c, workspaceId))) {
      return c.json({ error: { code: 'not_found', message: 'Not found' } }, 404);
    }
    try {
      // An unauthenticated caller only spends its own per-IP budget, never the endpoint's.
      await hitRateLimit(deps.db, workspaceId, { bucket: `webhook-ip:${ipBucket(workspaceId, clientIp(c))}`, ...WEBHOOK_POSTS_PER_IP }, deps.clock.now());
    } catch (err) {
      if (err instanceof ZtrError) {
        const { status, body } = toErrorResponse(err);
        return c.json(body, status as 400, err.code === 'throttled' ? retryAfter(err) : {});
      }
      throw err;
    }
    const forbidden = () => c.json({ error: { code: 'forbidden', message: 'Forbidden' } }, 403);
    const token = c.req.query('hub.verify_token');
    if (!token) return forbidden();
    const challenge = c.req.query('hub.challenge');
    if (c.req.query('hub.mode') !== 'subscribe' || !challenge || !/^[A-Za-z0-9._-]{1,256}$/.test(challenge)) {
      return c.json({ error: { code: 'invalid_input', message: 'Not a webhook verification request' } }, 400);
    }
    const ok = await withWorkspace(deps.db, workspaceId, (tx) => webhooks.verifyChallenge(tx, workspaceId, slug, token));
    if (!ok) return forbidden();
    return c.text(challenge, 200, { 'cache-control': 'no-store' });
  });

  app.post('/in/:workspaceId/:slug', async (c) => {
    const deps = c.get('deps');
    const { workspaceId, slug } = c.req.param();
    const fail = (err: unknown) => {
      const { status, body } = toErrorResponse(err);
      return c.json(body, status as 400, err instanceof ZtrError && err.code === 'throttled' ? retryAfter(err) : {});
    };
    if (!webhooks.endpoint(slug) || !(await workspaceExists(c, workspaceId))) {
      return c.json({ error: { code: 'not_found', message: 'Not found' } }, 404);
    }
    try {
      // Before the signature check only a cheap per-IP limit applies, so a stranger flooding the
      // URL cannot use up the endpoint's budget and delay real payments, replies and bookings.
      await hitRateLimit(deps.db, workspaceId, { bucket: `webhook-ip:${ipBucket(workspaceId, clientIp(c))}`, ...WEBHOOK_POSTS_PER_IP }, deps.clock.now());
      const declared = Number(c.req.header('content-length') ?? '0');
      if (Number.isFinite(declared)) assertBodySize(declared);
      const rawBody = new Uint8Array(await c.req.arrayBuffer());
      assertBodySize(rawBody.byteLength);
      const headers = c.req.raw.headers;
      const enqueue = enqueueWith(deps.boss);
      const res = await withWorkspace(deps.db, workspaceId, async (tx) => {
        if (!(await webhooks.verifyWebhook(tx, workspaceId, slug, rawBody, headers, deps.clock.now()))) {
          throw new ZtrError('unauthenticated', 'invalid webhook signature');
        }
        // The endpoint's shared limit is charged only for a verified delivery.
        await hitRateLimitInTx(tx, workspaceId, { bucket: `webhook:${slug}`, ...WEBHOOK_POSTS_PER_ENDPOINT }, deps.clock.now());
        return storeReceipt(tx, enqueue, { workspaceId, slug, rawBody, headers });
      });
      return c.json({ received: true, duplicate: res.duplicate });
    } catch (err) {
      if (err instanceof ZtrError) return fail(err);
      throw err;
    }
  });

  // ---- Public tool pages (`/p/<toolId>.<workspaceId>.<key>`) ----
  app.get('/p/:slug', async (c) => {
    const notFound = () => html(messagePage('Not found', 'This page does not exist.'), 404);
    const parsed = parseToolPageSlug(c.req.param('slug'));
    if (!parsed) return notFound();
    const render = pages.renderer(parsed.toolId);
    if (!render || !(await workspaceExists(c, parsed.workspaceId))) return notFound();

    const existing = readViewId(c);
    const viewId = existing ?? randomBytes(16).toString('base64url');
    const cookie: Record<string, string> = existing
      ? {}
      : {
          'set-cookie': `${PAGE_VIEW_COOKIE}=${viewId}; Path=/p/; HttpOnly; SameSite=Lax${isHttps(c) ? '; Secure' : ''}`,
        };
    let page;
    try {
      page = await withWorkspace(c.get('deps').db, parsed.workspaceId, (tx) =>
        render(tx, parsed.workspaceId, { key: parsed.key, viewId }),
      );
    } catch {
      return html(messagePage('Unavailable', 'This page cannot be shown right now.'), 500);
    }
    if (!page || typeof page.html !== 'string') return notFound();
    const status = Number.isInteger(page.status) && page.status! >= 200 && page.status! <= 599 ? page.status! : 200;
    return html(page.html, status, { 'content-security-policy': TOOL_PAGE_CSP, ...cookie });
  });
}
