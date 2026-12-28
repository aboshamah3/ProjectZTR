// Sidecar client (async job protocol): GET /health, POST /check, GET /actions,
// POST /jobs (Idempotency-Key) → 202 { jobId }, GET /jobs/:id?offset&limit (state, items so far,
// cost so far), DELETE /jobs/:id. The sidecar dedupes on the idempotency key, so `start` may be
// retried by the core with the same key. The token goes only in the Authorization header.
import type { AsyncCapability, JobState } from '../capabilities.js';
import { ZtrError, HTTP_STATUS, type ErrorCode } from '../errors.js';

export interface SidecarOptions {
  /** Sidecar origin, e.g. `http://gosom:8080` (no trailing slash needed). */
  baseUrl: string;
  token: string;
  /** Sidecar action the jobs run (one of `GET /actions`). */
  action: string;
  /** Per-request timeout in ms (default 30 000). */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export type SidecarCapability<I, O> = AsyncCapability<I, O> & { health(): Promise<boolean> };

const JOB_STATES: ReadonlySet<string> = new Set(['queued', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled']);

function codeForStatus(status: number): ErrorCode {
  if (status === 401 || status === 403) return 'auth_expired';
  if (status === 402) return 'quota_exhausted';
  if (status === 429) return 'throttled';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status >= 500) return 'unavailable';
  return 'invalid_input';
}

const isCode = (v: unknown): v is ErrorCode => typeof v === 'string' && Object.prototype.hasOwnProperty.call(HTTP_STATUS, v);

const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);

export function createSidecarCapability<I, O>(o: SidecarOptions): SidecarCapability<I, O> {
  const base = o.baseUrl.replace(/\/+$/, '');
  const doFetch = o.fetch ?? globalThis.fetch;

  async function call(op: string, method: string, path: string, init: { body?: unknown; headers?: Record<string, string> } = {}): Promise<unknown> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${o.token}`,
          accept: 'application/json',
          ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...init.headers,
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(o.timeoutMs ?? 30_000),
        redirect: 'error',
      });
    } catch {
      // No answer: for `start` the job may exist; the same idempotency key finds it again.
      throw new ZtrError(op === 'start' ? 'outcome_unknown' : 'unavailable', `sidecar ${op}: no answer`);
    }
    const text = await res.text().catch(() => '');
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    if (!res.ok) {
      // The body's message is not echoed: a sidecar could reflect request headers into it.
      throw new ZtrError(codeForStatus(res.status), `sidecar ${op} failed (HTTP ${res.status})`, { status: res.status });
    }
    return body;
  }

  return {
    async health() {
      try {
        await call('health', 'GET', '/health');
        return true;
      } catch {
        return false;
      }
    },

    async start(_ctx, input, { idempotencyKey }) {
      const body = (await call('start', 'POST', '/jobs', {
        body: { action: o.action, input },
        headers: { 'idempotency-key': idempotencyKey },
      })) as { jobId?: unknown } | undefined;
      if (typeof body?.jobId !== 'string' || body.jobId.length === 0) {
        throw new ZtrError('outcome_unknown', 'sidecar start returned no job id');
      }
      return { externalId: body.jobId };
    },

    async status(_ctx, externalId, { offset, limit }) {
      const q = new URLSearchParams({ offset: String(offset), limit: String(limit) });
      const b = ((await call('status', 'GET', `/jobs/${encodeURIComponent(externalId)}?${q}`)) ?? {}) as Record<string, unknown>;
      const state = typeof b.state === 'string' && JOB_STATES.has(b.state) ? (b.state as JobState) : 'running';
      const items = Array.isArray(b.items) ? (b.items as O[]) : [];
      const out: Awaited<ReturnType<AsyncCapability<I, O>['status']>> = {
        state,
        items,
        nextOffset: num(b.nextOffset, offset + items.length),
        costMicros: num(b.costMicros, 0),
      };
      const e = b.error as { code?: unknown; message?: unknown } | undefined;
      if (e && typeof e === 'object') {
        out.error = { code: isCode(e.code) ? e.code : 'unavailable', message: typeof e.message === 'string' ? e.message.split(o.token).join('[REDACTED]').slice(0, 500) : 'sidecar job failed' };
      }
      return out;
    },

    async cancel(_ctx, externalId) {
      await call('cancel', 'DELETE', `/jobs/${encodeURIComponent(externalId)}`);
    },
  };
}
