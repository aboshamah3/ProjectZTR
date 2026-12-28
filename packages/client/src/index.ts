import { ZtrError, HTTP_STATUS, type ActionDescription, type ErrorCode } from '@ztr/sdk';
import type { ActionMap } from '@ztr/core';

export type { ActionMap } from '@ztr/core';
export type { ActionDescription } from '@ztr/sdk';
export { ZtrError } from '@ztr/sdk';

export interface ClientOptions {
  baseUrl: string;
  apiKey?: string;
  fetch?: typeof fetch;
}

export interface Client {
  run<K extends keyof ActionMap>(
    id: K,
    input: ActionMap[K]['input'],
    o?: { idempotencyKey?: string },
  ): Promise<ActionMap[K]['output']>;
  runDynamic(id: string, input: unknown, o?: { idempotencyKey?: string }): Promise<unknown>;
  actions(): Promise<ActionDescription[]>;
}

function isErrorCode(v: unknown): v is ErrorCode {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(HTTP_STATUS, v);
}

/** Rebuilds the `ZtrError` carried by a REST error body (`{ error: { code, message, details? } }`). */
export function errorFromBody(status: number, body: unknown): ZtrError {
  const e = (body as { error?: unknown } | null)?.error;
  if (typeof e === 'object' && e !== null) {
    const { code, message, details } = e as { code?: unknown; message?: unknown; details?: unknown };
    if (isErrorCode(code)) {
      return new ZtrError(code, typeof message === 'string' ? message : code, details);
    }
  }
  return new ZtrError(status === 401 ? 'unauthenticated' : 'unavailable', `HTTP ${status}`);
}

/** Typed REST client for the action surface. Every failure is thrown as a `ZtrError`. */
export function createClient(opts: ClientOptions): Client {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const base = opts.baseUrl.replace(/\/+$/, '');

  async function request(method: 'GET' | 'POST', path: string, body?: unknown, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = { accept: 'application/json', ...extra };
    if (opts.apiKey !== undefined) headers['x-api-key'] = opts.apiKey;
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new ZtrError('unavailable', `could not reach ${base}`);
    }
    const text = await res.text();
    let parsed: unknown = undefined;
    if (text !== '') {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new ZtrError(res.ok ? 'outcome_unknown' : 'unavailable', `HTTP ${res.status}: response is not JSON`);
      }
    }
    // Only 200 carries an action output; 202 (approval_required) and 207 (partial) are error bodies.
    if (res.status !== 200) throw errorFromBody(res.status, parsed);
    return parsed;
  }

  async function runDynamic(id: string, input: unknown, o: { idempotencyKey?: string } = {}): Promise<unknown> {
    const extra: Record<string, string> = {};
    if (o.idempotencyKey !== undefined) extra['idempotency-key'] = o.idempotencyKey;
    return request('POST', `/api/v1/actions/${encodeURIComponent(id)}`, input ?? {}, extra);
  }

  return {
    run: (id, input, o) => runDynamic(id, input, o) as Promise<never>,
    runDynamic,
    async actions() {
      const body = (await request('GET', '/api/v1/actions')) as { actions: ActionDescription[] };
      return body.actions;
    },
  };
}
