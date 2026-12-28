// JSON API helper for API-mode providers: typed get/post/put/patch/delete over `ctx.fetch` (the
// egress-checked fetch the core hands each provider), with one error mapping for every vendor:
// 401/403 → invalid_credentials, 429 → throttled (+ retryAfterMs), 5xx / network / bad JSON →
// unavailable, 404 → not_found, other 4xx → invalid_input (402 says that the account is empty).
// Error messages and details never carry the secret, the request URL (a query-param key lives there)
// or the response body.
import type { ProviderCtx } from '../capabilities.js';
import { ZtrError } from '../errors.js';

export type JsonApiAuth =
  /** `Authorization: Bearer <secret>`. */
  | { type: 'bearer' }
  /** `<name>: <prefix><secret>` (e.g. `x-api-key`). */
  | { type: 'header'; name: string; prefix?: string }
  /** `Authorization: Basic base64(user:pass)`. The secret is `user:pass`, or the user when `password` is set (`''` for key-as-username APIs). */
  | { type: 'basic'; password?: string }
  /** `?<name>=<secret>` on every request. */
  | { type: 'query'; name: string }
  /** No credential. */
  | { type: 'none' };

export interface JsonApiOptions {
  /** Origin plus optional path prefix, e.g. `https://api.example.com/v1`. */
  base: string;
  auth: JsonApiAuth;
  /** Headers sent with every request. */
  headers?: Record<string, string>;
  /** Per-request timeout (default 30 s). */
  timeoutMs?: number;
  /** Name used in error messages (default: the base host). */
  label?: string;
}

export type Query = Record<string, string | number | boolean | undefined | null>;

export interface RequestOptions {
  query?: Query;
  headers?: Record<string, string>;
  /** Override the default timeout for this request. */
  timeoutMs?: number;
}

export interface JsonApi {
  get<T = unknown>(path: string, o?: RequestOptions): Promise<T>;
  delete<T = unknown>(path: string, o?: RequestOptions): Promise<T>;
  post<T = unknown>(path: string, body?: unknown, o?: RequestOptions): Promise<T>;
  put<T = unknown>(path: string, body?: unknown, o?: RequestOptions): Promise<T>;
  patch<T = unknown>(path: string, body?: unknown, o?: RequestOptions): Promise<T>;
}

/**
 * `Retry-After` in milliseconds: delta-seconds, or an HTTP date relative to `now`. Null when absent
 * or unparsable; never negative.
 */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | null {
  if (value === null) return null;
  const v = value.trim();
  if (v === '') return null;
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const at = Date.parse(v);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}

function joinUrl(base: string, path: string): URL {
  const b = base.endsWith('/') ? base : `${base}/`;
  const p = path.startsWith('/') ? path.slice(1) : path;
  return new URL(p, b);
}

/** Maps an HTTP status (>= 400) to a `ZtrError`; never includes the body or the URL. */
export function httpError(label: string, method: string, status: number, retryAfter: string | null = null): ZtrError {
  const what = `${label} ${method} failed (HTTP ${status})`;
  if (status === 401 || status === 403) {
    return new ZtrError('invalid_credentials', `${label} rejected the API key (HTTP ${status})`, { status });
  }
  if (status === 429) {
    const retryAfterMs = parseRetryAfter(retryAfter);
    return new ZtrError('throttled', `${label} is rate limiting requests (HTTP 429)`, {
      status,
      ...(retryAfterMs !== null ? { retryAfterMs } : {}),
    });
  }
  if (status === 402) {
    return new ZtrError('invalid_input', `the ${label} account has no credit left (HTTP 402): add credit or renew the plan there`, { status });
  }
  if (status >= 500) return new ZtrError('unavailable', what, { status });
  if (status === 404) return new ZtrError('not_found', what, { status });
  return new ZtrError('invalid_input', what, { status });
}

/** Typed JSON helpers bound to one vendor API and the provider's context. */
export function jsonApi(ctx: ProviderCtx, o: JsonApiOptions): JsonApi {
  const label = o.label ?? safeHost(o.base);
  const timeoutMs = o.timeoutMs ?? 30_000;

  async function request<T>(method: string, path: string, body: unknown, r: RequestOptions = {}): Promise<T> {
    const url = joinUrl(o.base, path);
    for (const [k, v] of Object.entries(r.query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const headers = new Headers({ accept: 'application/json', ...o.headers, ...r.headers });

    if (o.auth.type !== 'none') {
      const secret = await ctx.secret();
      if (!secret) throw new ZtrError('needs_key', `the ${label} API key is not set`);
      switch (o.auth.type) {
        case 'bearer':
          headers.set('authorization', `Bearer ${secret}`);
          break;
        case 'header':
          headers.set(o.auth.name, `${o.auth.prefix ?? ''}${secret}`);
          break;
        case 'basic': {
          const pair = o.auth.password !== undefined ? `${secret}:${o.auth.password}` : secret;
          headers.set('authorization', `Basic ${Buffer.from(pair, 'utf8').toString('base64')}`);
          break;
        }
        case 'query':
          url.searchParams.set(o.auth.name, secret);
          break;
      }
    }

    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(r.timeoutMs ?? timeoutMs) };
    if (body !== undefined) {
      headers.set('content-type', 'application/json');
      init.body = JSON.stringify(body);
    }

    let res: Response;
    try {
      res = await ctx.fetch(url, init);
    } catch (err) {
      // The egress check throws a ZtrError (forbidden); keep it. Anything else is a network failure.
      if (err instanceof ZtrError) throw err;
      const name = (err as { name?: string } | null)?.name;
      const why = name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : 'network error';
      throw new ZtrError('unavailable', `${label} ${method} failed (${why})`);
    }

    if (res.status >= 400) {
      await res.body?.cancel().catch(() => {});
      throw httpError(label, method, res.status, res.headers.get('retry-after'));
    }
    if (res.status === 204 || res.status === 205) return undefined as T;
    let text: string;
    try {
      text = await res.text();
    } catch {
      throw new ZtrError('unavailable', `${label} ${method} failed (response body could not be read)`);
    }
    if (text.trim() === '') return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ZtrError('unavailable', `${label} ${method} returned malformed JSON (HTTP ${res.status})`, { status: res.status });
    }
  }

  return {
    get: (path, r) => request('GET', path, undefined, r),
    delete: (path, r) => request('DELETE', path, undefined, r),
    post: (path, body, r) => request('POST', path, body, r),
    put: (path, body, r) => request('PUT', path, body, r),
    patch: (path, body, r) => request('PATCH', path, body, r),
  };
}

function safeHost(base: string): string {
  try {
    return new URL(base).host;
  } catch {
    return 'provider';
  }
}
