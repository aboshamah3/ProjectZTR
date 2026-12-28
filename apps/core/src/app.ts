import { Hono } from 'hono';
import type { PgBoss } from 'pg-boss';
import { createDb, createPools, type Db, type Tx } from '@ztr/db';
import { ActionRegistry, type Capabilities } from '@ztr/sdk';
import type { Env } from './env.js';
import type { AppEnv } from './http/context.js';
import { notFound, onError } from './http/errors.js';
import { createAuth, type Auth } from './auth/auth.config.js';
import { mountAuth, mountPairing, mountSystem } from './auth/routes.js';
import { Pairings } from './auth/pairing.js';
import { mountActions } from './http/actions-routes.js';
import { mountToolLogos } from './http/tool-logos.js';
import { coreActions } from './actions/index.js';
import { enqueueWith, startBoss, type BossOptions } from './jobs/boss.js';
import { mountIngress } from './ingress/routes.js';
import { mountMcp } from './mcp/handler.js';
import { createWebhookRegistry, type WebhookRegistry } from './ingress/webhooks.js';
import { brokerSecrets } from './credentials/broker.js';
import type { ToolRuntime } from './tools/install.js';
import { loadInstalledTools } from './tools/loader.js';
import { reconcileToolProviders } from './tools/reconcile.js';
import { finishStoppedUpdates } from './tools/update-recovery.js';
import { resolveCapability, type CapabilityCaller } from './tools/router.js';
import { createSmtpTransport } from './email/smtp.js';
import type { TransportResolver } from './dispatch/transport.js';
import { emailToolTransports } from './email/tool.js';
import { createGmailTransport } from './email/gmail.js';
import { createGraphTransport } from './email/graph.js';
import { mountMailboxOAuth } from './email/oauth-routes.js';
import { claimRateLimit, findStuckQueue, mountAuthRateLimits, mountPairingRateLimits, type WindowLimit } from './http/limits.js';
import { mountBodyLimits } from './http/body-limits.js';

export interface AppDeps {
  env: Env;
  db: Db;
  ownerDb?: Db;
  /** ztr_owner database + registry env for tool installs, the loader and the capability router. */
  modules?: ToolRuntime;
  /** pg-boss on the owner connection (schema `pgboss`); `ctx.enqueue` sends through it. */
  boss: PgBoss;
  registry: ActionRegistry;
  auth: Auth;
  clock: { now(): Date };
  /** Webhook verifiers and endpoints for `POST /in/:workspaceId/:slug`; tools add to it. */
  webhooks?: WebhookRegistry;
  /** Outbound transport for the dispatch workers (`message.send@1`): SMTP, Gmail or Microsoft Graph by mailbox kind. */
  transport?: TransportResolver;
  /** Per-IP limit on sign-in, client registration and token calls, each counted apart; defaults to AUTH_REQUESTS_PER_IP. Tests that drive many of them raise it. */
  limits?: { auth?: WindowLimit };
}

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('deps', deps);
    await next();
  });
  app.onError(onError);
  app.notFound(notFound);

  app.get('/healthz', async (c) => {
    try {
      await (deps.db as unknown as { $client: { query(q: string): Promise<unknown> } }).$client.query('select 1');
    } catch {
      return c.json({ status: 'degraded', db: false }, 503);
    }
    try {
      const stuck = await findStuckQueue(deps.boss, deps.clock.now());
      if (stuck) return c.json({ status: 'degraded', db: true, reason: `job_stuck: ${stuck}` }, 503);
    } catch {
      return c.json({ status: 'degraded', db: true, reason: 'jobs_unreadable' }, 503);
    }
    return c.json({ status: 'ok', db: true });
  });

  mountBodyLimits(app);
  mountAuthRateLimits(app, deps.limits?.auth);
  app.post('/api/v1/system/claim', claimRateLimit());
  app.post('/api/v1/system/reset-password', claimRateLimit());
  mountAuth(app, deps.auth);
  mountSystem(app);
  mountPairingRateLimits(app);
  mountPairing(app, new Pairings(deps.clock));
  mountActions(app);
  mountToolLogos(app);
  deps.webhooks ??= createWebhookRegistry();
  mountIngress(app, deps.webhooks);
  mountMailboxOAuth(app);
  mountMcp(app, deps);

  return app;
}

export interface BuildOpts {
  /** pg-boss maintenance options; the api-only role turns supervision and scheduling off. */
  boss?: BossOptions;
}

export async function buildDeps(env: Env, opts: BuildOpts = {}): Promise<AppDeps> {
  const pools = createPools(env);
  const db = createDb(pools.app);
  const boss = await startBoss(env, opts.boss);
  const registry = new ActionRegistry();
  const clock = { now: () => new Date() };
  const smtp = createSmtpTransport({ db, baseUrl: env.ZTR_BASE_URL });
  const gmail = createGmailTransport({ db, baseUrl: env.ZTR_BASE_URL, clock });
  const microsoft = createGraphTransport({ db, baseUrl: env.ZTR_BASE_URL, clock });
  const ownerDb = pools.owner ? createDb(pools.owner) : undefined;
  const modules: ToolRuntime | undefined = ownerDb ? { ownerDb, env } : undefined;
  const webhooks = createWebhookRegistry();
  const execDeps = {
    db,
    registry,
    clock,
    enqueue: enqueueWith(boss),
    secrets: brokerSecrets,
    // tools.install / upgrade / uninstall (un)load tools at runtime, webhook endpoints included.
    webhooks,
    ...(modules
      ? { modules, capability: (tx: Tx, ws: string, name: keyof Capabilities, caller?: CapabilityCaller) =>
        resolveCapability({ modules, clock }, tx, ws, name, caller) }
      : {}),
  };
  for (const def of coreActions(execDeps)) registry.register(def);
  // Tool actions, subscribers, webhook endpoints and privacy hooks; a failing tool is paused, not fatal.
  if (modules) {
    const loaderDeps = { db, registry, modules, webhooks, exec: execDeps, clock };
    await loadInstalledTools(loaderDeps).catch((err: unknown) =>
      console.error(`[tools] loading installed tools failed: ${err instanceof Error ? err.message : String(err)}`),
    );
    // Tool updates that a stopped server left half done. Not in the api-only role: `ztr update` starts that one
    // for a moment beside the old core, and the update would end with it.
    if (opts.boss?.supervise !== false) await finishStoppedUpdates(loaderDeps);
    // Installs from before install applied the recommended provider get it now (idempotent).
    await reconcileToolProviders({ db, modules, clock }).catch((err: unknown) =>
      console.error(`[tools] reconciling tool providers failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  }
  return {
    env,
    db,
    ...(ownerDb ? { ownerDb } : {}),
    ...(modules ? { modules } : {}),
    boss,
    registry,
    auth: createAuth({ env, db }),
    clock,
    webhooks,
    // Mail transports are usable only while the `email` tool is installed.
    transport: emailToolTransports({ db }, { smtp, gmail, 'microsoft-graph': microsoft }),
  };
}
