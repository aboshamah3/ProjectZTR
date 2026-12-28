import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { Tx } from '@ztr/db';
import { ZtrError, type ActionDescription, type Capabilities, type Principal } from '@ztr/sdk';
import type { AppDeps } from '../app.js';
import { resolvePrincipal } from '../auth/principal.js';
import { authorize } from '../registry/authorize.js';
import { executeAction, type ExecuteDeps } from '../registry/execute.js';
import { enqueueWith } from '../jobs/boss.js';
import type { AppEnv } from './context.js';
import { buildOpenApi } from './openapi.js';
import { brokerSecrets } from '../credentials/broker.js';
import { resolveCapability, type CapabilityCaller } from '../tools/router.js';

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function originOf(value: string): string | null {
  try {
    const o = new URL(value).origin;
    return o === 'null' ? null : o;
  } catch {
    return null;
  }
}

/**
 * CSRF for cookie sessions: the `Origin` header must equal the configured `ZTR_WEB_ORIGIN`.
 * It is never compared with the request Host, URL or `X-Forwarded-*` headers. Verified
 * API-key principals are exempt (browsers cannot attach them cross-site).
 */
export function assertSameOrigin(req: Request, principal: Principal, webOrigin: string): void {
  if (principal.kind === 'api_key') return;
  if (!UNSAFE_METHODS.has(req.method.toUpperCase())) return;
  const expected = originOf(webOrigin);
  const header = req.headers.get('origin');
  const actual = header === null ? null : originOf(header);
  if (expected === null || actual === null || actual !== expected) {
    throw new ZtrError('forbidden', 'Cross-origin request refused');
  }
}

/** Resolves the caller (401 when absent), applies CSRF and stores the principal. */
export const requirePrincipal: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get('principal')) return next();
  const deps = c.get('deps');
  const resolved = await resolvePrincipal(deps, c.req.raw, 'rest');
  // A cookie session is the web app; API keys stay `rest`.
  const principal: Principal = resolved.kind === 'user' ? { ...resolved, via: 'web' } : resolved;
  assertSameOrigin(c.req.raw, principal, deps.env.ZTR_WEB_ORIGIN);
  c.set('principal', principal);
  await next();
};

export function executeDepsOf(deps: AppDeps): ExecuteDeps {
  const { modules, clock } = deps;
  return {
    db: deps.db,
    registry: deps.registry,
    clock,
    enqueue: enqueueWith(deps.boss),
    secrets: brokerSecrets,
    // Tool capabilities (`ctx.capability`), e.g. `tool_jobs.cancel` over REST/MCP.
    ...(modules
      ? { capability: (tx: Tx, ws: string, name: keyof Capabilities, caller?: CapabilityCaller) =>
        resolveCapability({ modules, clock }, tx, ws, name, caller) }
      : {}),
  };
}

function principalOf(c: Context<AppEnv>): Principal {
  const p = c.get('principal');
  if (!p) throw new ZtrError('unauthenticated', 'Not signed in');
  return p;
}

function mayRun(deps: AppDeps, id: string, principal: Principal): boolean {
  const def = deps.registry.get(id);
  if (!def) return false;
  try {
    authorize(def, principal);
    return true;
  } catch {
    return false;
  }
}

async function readInput(c: Context<AppEnv>): Promise<unknown> {
  const text = await c.req.text();
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ZtrError('invalid_input', 'Body must be JSON');
  }
}

/**
 * The REST action surface:
 * - `GET  /api/v1/actions`         descriptions of the actions the caller may run;
 * - `GET  /api/v1/actions/:id`     one description (`forbidden` when the caller may not run it);
 * - `POST /api/v1/actions/:id`     body = input, optional `Idempotency-Key` → `200 output`;
 * - `GET  /api/v1/openapi.json`    OpenAPI 3.1, one path per registered action.
 */
export function mountActions(app: Hono<AppEnv>): void {
  app.use('/api/v1/actions', requirePrincipal);
  app.use('/api/v1/actions/*', requirePrincipal);
  app.use('/api/v1/openapi.json', requirePrincipal);

  app.get('/api/v1/actions', (c) => {
    const deps = c.get('deps');
    const principal = principalOf(c);
    const actions: ActionDescription[] = deps.registry
      .list()
      .filter((d) => mayRun(deps, d.id, principal))
      .map((d) => deps.registry.describe(d.id))
      .sort((a, b) => a.id.localeCompare(b.id));
    return c.json({ actions });
  });

  app.get('/api/v1/actions/:id', (c) => {
    const deps = c.get('deps');
    const id = c.req.param('id');
    const def = deps.registry.get(id);
    if (!def) throw new ZtrError('not_found', `action "${id}" not found`);
    authorize(def, principalOf(c));
    return c.json(deps.registry.describe(id));
  });

  app.post('/api/v1/actions/:id', async (c) => {
    const deps = c.get('deps');
    const id = c.req.param('id');
    const input = await readInput(c);
    const key = c.req.header('idempotency-key');
    const output = await executeAction(executeDepsOf(deps), id, input, principalOf(c), {
      ...(key !== undefined && key !== '' ? { idempotencyKey: key } : {}),
    });
    return c.json(output as object, 200);
  });

  app.get('/api/v1/openapi.json', (c) => {
    const deps = c.get('deps');
    return c.json(buildOpenApi(deps.registry, { serverUrl: deps.env.ZTR_BASE_URL }));
  });
}
