// In-memory fixed-window limiter for the public auth and secret-link surfaces, plus the pg-boss
// job-age health probe. Single core instance only: counters live in process memory and reset on
// restart. The Postgres-backed limiter in `ingress/rate-limit.ts` needs a workspace, which these
// routes do not have yet (sign-in) or must not reveal (secret links).
import { createHash } from 'node:crypto';
import type { Hono, MiddlewareHandler } from 'hono';
import type { PgBoss } from 'pg-boss';
import type { AppEnv } from './context.js';
import { clientIp, rateLimitAddress } from './client-ip.js';

export interface WindowLimit {
  limit: number;
  windowMs: number;
}

/** Sign-in, client registration and the token endpoint, each counted on its own (`mountAuthRateLimits`). */
export const AUTH_REQUESTS_PER_IP: WindowLimit = { limit: 10, windowMs: 60_000 };
/** The terminal's pairing (`auth/pairing.ts`): new codes; questions whether it was answered; the owner's page. */
export const PAIRING_STARTS_PER_IP: WindowLimit = { limit: 10, windowMs: 60_000 };
export const PAIRING_COLLECTS_PER_IP: WindowLimit = { limit: 60, windowMs: 60_000 };
export const PAIRING_ANSWERS_PER_IP: WindowLimit = { limit: 30, windowMs: 60_000 };
/** First-run claims, and password resets, each counted on its own; right or wrong. */
export const CLAIM_REQUESTS_PER_IP: WindowLimit = { limit: 10, windowMs: 60_000 };
export const SECRET_LINK_REQUESTS_PER_TOKEN: WindowLimit = { limit: 5, windowMs: 60_000 };
/** A pg-boss job in `active` for longer than this marks the instance degraded. */
export const STUCK_JOB_MINUTES = 15;

export const MAX_KEYS = 50_000;

/**
 * Counts one hit for `key`; returns the Retry-After seconds when over the limit, else null.
 * SR-11: the map never holds more than MAX_KEYS keys. When full, keys of earlier windows are
 * dropped once per window, then the oldest keys (insertion order), so each hit stays O(1)
 * amortised instead of scanning the whole map.
 */
export class WindowCounter {
  private windows = new Map<string, { start: number; count: number }>();
  private purgedFor = -1;

  constructor(private readonly rl: WindowLimit, private readonly maxKeys = MAX_KEYS) {}

  get size(): number {
    return this.windows.size;
  }

  hit(key: string, nowMs: number): number | null {
    const start = Math.floor(nowMs / this.rl.windowMs) * this.rl.windowMs;
    if (this.windows.size >= this.maxKeys && !this.windows.has(key)) {
      if (this.purgedFor !== start) {
        this.purgedFor = start;
        for (const [k, w] of this.windows) if (w.start < start) this.windows.delete(k);
      }
      while (this.windows.size >= this.maxKeys) this.windows.delete(this.windows.keys().next().value!);
    }
    const w = this.windows.get(key);
    if (!w || w.start < start) {
      this.windows.set(key, { start, count: 1 });
      return null;
    }
    w.count += 1;
    if (w.count <= this.rl.limit) return null;
    return Math.max(1, Math.ceil((start + this.rl.windowMs - nowMs) / 1000));
  }
}

const hashKey = (s: string) => createHash('sha256').update(s, 'utf8').digest('base64url');

function tooMany(retryAfter: number): Response {
  return new Response(JSON.stringify({ error: { code: 'throttled', message: 'Too many requests', details: { retryAfterSeconds: retryAfter } } }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': String(retryAfter), 'cache-control': 'no-store' },
  });
}

/** One counter per client IP (X-Forwarded-For through the trusted proxy chain, see `clientIp`), IPv6 per /64. */
function perClientIp(rl: WindowLimit): MiddlewareHandler<AppEnv> {
  const counter = new WindowCounter(rl);
  return async (c, next) => {
    const retry = counter.hit(hashKey(rateLimitAddress(clientIp(c))), c.get('deps').clock.now().getTime());
    if (retry !== null) return tooMany(retry);
    await next();
  };
}

/**
 * The auth calls worth guessing or flooding, with a separate counter each, so an assistant that
 * refreshes its token does not use up a person's sign-ins. Session reads and the other
 * `/api/auth/*` calls are not counted here: every page load makes some, and Better Auth's own
 * limiter covers them in production.
 */
export function mountAuthRateLimits(app: Hono<AppEnv>, rl: WindowLimit = AUTH_REQUESTS_PER_IP): void {
  app.use('/api/auth/sign-in/*', perClientIp(rl));
  app.use('/api/auth/oauth2/register', perClientIp(rl));
  app.use('/api/auth/oauth2/token', perClientIp(rl));
}

/** Pairing, counted apart from every other call: looking a code up and answering it share one counter. */
export function mountPairingRateLimits(app: Hono<AppEnv>): void {
  app.use('/api/v1/pairing/start', perClientIp(PAIRING_STARTS_PER_IP));
  app.use('/api/v1/pairing/collect', perClientIp(PAIRING_COLLECTS_PER_IP));
  const answers = perClientIp(PAIRING_ANSWERS_PER_IP);
  app.use('/api/v1/pairing/request', answers);
  app.use('/api/v1/pairing/answer', answers);
}

/** `POST /api/v1/system/claim` and `/reset-password`: the token of a one-time link cannot be guessed at speed. */
export const claimRateLimit = (rl: WindowLimit = CLAIM_REQUESTS_PER_IP): MiddlewareHandler<AppEnv> => perClientIp(rl);

/** `/s/:token`: per link token, whatever the client address. The token is hashed, never kept. */
export function secretLinkRateLimit(rl: WindowLimit = SECRET_LINK_REQUESTS_PER_TOKEN): MiddlewareHandler<AppEnv> {
  const counter = new WindowCounter(rl);
  return async (c, next) => {
    const retry = counter.hit(hashKey(c.req.param('token') ?? ''), c.get('deps').clock.now().getTime());
    if (retry !== null) {
      const res = tooMany(retry);
      res.headers.set('x-frame-options', 'DENY');
      return res;
    }
    await next();
  };
}

/** Name of a queue with a job `active` for more than STUCK_JOB_MINUTES, or null. */
export async function findStuckQueue(boss: PgBoss, now: Date): Promise<string | null> {
  const res = (await boss.getDb().executeSql(
    `select name from pgboss.job where state = 'active' and started_on < $1::timestamptz - make_interval(mins => $2) order by started_on limit 1`,
    [now.toISOString(), STUCK_JOB_MINUTES],
  )) as { rows: Array<{ name: string }> };
  return res.rows[0]?.name ?? null;
}
