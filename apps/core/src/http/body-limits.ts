// Every request body core reads is capped while it streams in (Hono `bodyLimit`
// counts chunked bodies too), so one huge request cannot fill core's memory. The public first-run
// claim gets the smallest cap; the CSV import (base64, up to `MAX_CSV_BYTES`) and MCP (which can
// carry the same import) get the large one; every other JSON route gets the default. Ingress
// (`/f`, `/u`, `/s`, `/in`) keeps its own caps (`ingress/routes.ts`). Caddy caps everything at the
// edge too (`deploy/Caddyfile`, `request_body max_size`).
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppEnv } from './context.js';
import { MAX_CSV_BASE64 } from '../import/csv.js';

/** The two calls with the token of a one-time link: the first-run claim and the password reset. */
export const MAX_CLAIM_BODY_BYTES = 16 * 1024;
/** Sign-in, consent and the other auth forms. */
export const MAX_AUTH_BODY_BYTES = 64 * 1024;
/** Any other JSON action input. */
export const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;
/** A CSV import (base64 of up to 20 MB) with room for the JSON around it. */
export const MAX_UPLOAD_BODY_BYTES = MAX_CSV_BASE64 + 1024 * 1024;

const ONE_TIME_LINK_PATHS = new Set(['/api/v1/system/claim', '/api/v1/system/reset-password']);

/** Action ids whose input carries a file. */
const UPLOAD_ACTIONS = new Set(['import.csv.preview', 'import.csv.start']);

const tooLarge = (c: Context) => c.json({ error: { code: 'invalid_input', message: 'request body is too large' } }, 413);
const limit = (maxSize: number): MiddlewareHandler => bodyLimit({ maxSize, onError: tooLarge });

const claim = limit(MAX_CLAIM_BODY_BYTES);
const auth = limit(MAX_AUTH_BODY_BYTES);
const json = limit(MAX_JSON_BODY_BYTES);
const upload = limit(MAX_UPLOAD_BODY_BYTES);

/** Mounts the caps; call before the routes are mounted. */
export function mountBodyLimits(app: Hono<AppEnv>): void {
  const methods = ['POST', 'PUT', 'PATCH', 'DELETE'];
  app.on(methods, [...ONE_TIME_LINK_PATHS], claim);
  app.on(methods, '/api/auth/*', auth);
  app.on(methods, ['/mcp', '/mcp/*'], upload);
  app.on(methods, '/api/v1/actions/:id', (c, next) => (UPLOAD_ACTIONS.has(c.req.param('id')) ? upload(c, next) : json(c, next)));
  // Every other API route (tool routes, OAuth callbacks and the rest).
  app.on(methods, '/api/*', async (c, next) => {
    const p = c.req.path;
    if (ONE_TIME_LINK_PATHS.has(p) || p.startsWith('/api/auth/') || p.startsWith('/api/v1/actions/')) return next();
    return json(c, next);
  });
}
