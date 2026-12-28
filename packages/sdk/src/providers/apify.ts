// Apify provider: binds one Apify Actor to an async capability (`AsyncCapability`).
// start → actor(id).start(mapInput(i), { maxItems, maxTotalChargeUsd, timeout });
// status → run(id).get() + dataset(defaultDatasetId).listItems({ offset, limit }); cancel → run(id).abort().
// `start` is never retried by the client (Apify has no idempotency option, so a retried POST could
// start a second run); the core's `tool_job` row is the idempotency record.
import { ApifyApiError, ApifyClient } from 'apify-client';
import type { z } from 'zod';
import type { AsyncCapability, JobState, ProviderCtx } from '../capabilities.js';
import { ZtrError, type ErrorCode } from '../errors.js';
import { parseRetryAfter } from './http.js';

export interface ApifyBinding<I, O> {
  capability: string;
  actorId: string;
  mapInput(i: I): Record<string, unknown>;
  /** Returns null for an item that does not map; it is dropped but still advances the offset. */
  mapItem(item: Record<string, unknown>): O | null;
  limits?: {
    maxItems?: number;
    /** The most Apify may charge for the run; Apify itself stops there. Send one with every start. */
    maxTotalChargeUsd?: number;
    timeoutSecs?: number;
    /**
     * The price of a start in the tool's `tool.json`, which core reserves. With it `start` answers
     * with the amount held for the run (never more than `maxTotalChargeUsd`) under the run id, so
     * core adds only what the run costs above it. Without it core books the reserved amount and
     * then the whole real cost on top.
     */
    startPriceUsd?: number;
  };
}

export interface ApifyOptions {
  /** API origin without `/v2` (default `https://api.apify.com`). Tests point it at a local stub. */
  baseUrl?: string;
  /** Per-request client timeout in seconds (default 30). */
  requestTimeoutSecs?: number;
}

const STATES: Record<string, JobState> = {
  READY: 'queued',
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  'TIMING-OUT': 'timed_out',
  'TIMED-OUT': 'timed_out',
  ABORTING: 'cancelled',
  ABORTED: 'cancelled',
};

/** Apify run status → `JobState`. Unknown statuses count as running (polled again). */
export function mapApifyStatus(status: string | undefined): JobState {
  return (status && STATES[status]) || 'running';
}

function codeForStatus(status: number): ErrorCode {
  if (status === 401 || status === 403) return 'auth_expired';
  if (status === 402) return 'quota_exhausted';
  if (status === 429) return 'throttled';
  if (status === 404) return 'not_found';
  if (status >= 500) return 'unavailable';
  return 'invalid_input';
}

/** `details.reason` when the Apify account has no usage left (HTTP 402): a matter of that account, not of a spend limit here. */
export const APIFY_NO_CREDIT = 'provider_credit';
/** `details.reason` when the Apify plan allows no further run at the same time (HTTP 402). */
export const APIFY_PLAN_LIMIT = 'provider_limit';
/** Apify's error type for a `maxTotalChargeUsd` below the minimum of the Actor. */
const BELOW_MINIMUM = 'max-total-charge-usd-below-minimum';
/** Apify: the cost of a run read right after its end can still be preliminary; about 10 seconds later it is final. */
const SETTLE_MS = 10_000;

/** `details.reason` of the error for a start Apify refused (HTTP 403): no run exists and nothing was charged. */
export const APIFY_REFUSED_START = 'provider_refused_start';
/** `details.reason` of the error for a start Apify rejected as a bad request (HTTP 400): no run exists either. */
export const APIFY_REJECTED_START = 'provider_rejected_start';

/**
 * Maps a client error to a `ZtrError`. Messages never carry the token or the response body.
 * `actorId` (not a secret) names the Actor in the message of a refused start.
 * A transport timeout on `start` is `outcome_unknown`: the run may or may not have started.
 * `retryAfter` is the `Retry-After` header of the last 429 answer: a `throttled` error carries it
 * as `retryAfterMs` (as `httpError` does), so the caller waits as long as Apify asked.
 */
export function mapApifyError(err: unknown, op: 'start' | 'status' | 'cancel', retryAfter: string | null = null, actorId?: string): ZtrError {
  if (err instanceof ZtrError) return err;
  // The fetch adapter wraps whatever `ctx.fetch` throws (e.g. an egress refusal) in an AxiosError.
  for (let c = (err as { cause?: unknown } | null)?.cause, depth = 0; c && depth < 4; depth++) {
    if (c instanceof ZtrError) return c;
    c = (c as { cause?: unknown }).cause;
  }
  if (err instanceof ApifyApiError) {
    // A 403 on `start` is Apify refusing this Actor for this token (no permission, a paid
    // plan or a rental is needed), not a dead token: `forbidden` (HTTP 403), never `auth_expired`
    // (HTTP 401, which a browser reads as "signed out"). Nothing ran, so nothing was charged.
    if (op === 'start' && err.statusCode === 403) {
      return new ZtrError(
        'forbidden',
        `Apify refused to run ${actorId ? `the Actor "${actorId}"` : 'this Actor'} with this token (HTTP 403): the token may lack permission to run it, or the Actor needs a paid Apify plan or has to be rented first`,
        { status: 403, reason: APIFY_REFUSED_START, ...(actorId ? { actorId } : {}), ...(err.type ? { type: err.type } : {}) },
      );
    }
    const retryAfterMs = err.statusCode === 429 ? parseRetryAfter(retryAfter) : null;
    // Apify's error type (a short slug such as `max-total-charge-usd-below-minimum`) says why;
    // it is shown in the message. Apify's own message and the response body never are.
    const slug = typeof err.type === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/i.test(err.type) ? err.type : null;
    const type = err.type ? { type: err.type } : {};
    if (err.statusCode === 401) {
      return new ZtrError('auth_expired', 'Apify did not accept the API token (HTTP 401): enter a working token for Apify', { status: 401, ...type });
    }
    if (err.statusCode === 402) {
      const busy = slug !== null && /memory-limit|concurrent-runs/.test(slug);
      return new ZtrError(
        'quota_exhausted',
        busy
          ? 'the Apify plan allows no further run at the same time (HTTP 402): wait until other Apify runs have ended'
          : 'the Apify account has no usage left for this (HTTP 402): add credit or choose a larger plan at Apify',
        { status: 402, ...type, reason: busy ? APIFY_PLAN_LIMIT : APIFY_NO_CREDIT },
      );
    }
    return new ZtrError(codeForStatus(err.statusCode), `apify ${op} failed (HTTP ${err.statusCode}${slug ? `, ${slug}` : ''})`, {
      status: err.statusCode,
      ...(err.type ? { type: err.type } : {}),
      ...(retryAfterMs !== null ? { retryAfterMs } : {}),
      // A start Apify answered with 400 was rejected before any run existed: nothing was charged.
      ...(op === 'start' && err.statusCode === 400 ? { reason: APIFY_REJECTED_START } : {}),
    });
  }
  const code = (err as { code?: unknown } | null)?.code;
  if (op === 'start' && (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || code === 'ECONNRESET')) {
    return new ZtrError('outcome_unknown', `apify ${op}: no answer (${String(code)}); the run may have started`);
  }
  return new ZtrError('unavailable', `apify ${op} failed${typeof code === 'string' ? ` (${code})` : ''}`);
}

// The client's HTTP layer is axios; this adapter replaces its Node sockets with `ctx.fetch`.
interface AxiosReq {
  url?: string;
  method?: string;
  data?: unknown;
  timeout?: number;
  headers?: { toJSON?: () => Record<string, unknown> } & Record<string, unknown>;
}
interface FetchBackedAxios {
  defaults: { adapter?: unknown };
  getUri(config: AxiosReq): string;
}

/** What the adapter saw: the `Retry-After` of the last 429 answer (null when there was none). */
interface Seen {
  retryAfter: string | null;
}

async function fetchAdapter(axios: FetchBackedAxios, f: typeof fetch, config: AxiosReq, seen?: Seen) {
  const headers = new Headers();
  const raw = typeof config.headers?.toJSON === 'function' ? config.headers.toJSON() : (config.headers ?? {});
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' || typeof v === 'number') headers.set(k, String(v));
  const method = (config.method ?? 'get').toUpperCase();
  const body = config.data as string | Uint8Array | undefined;
  const init: RequestInit = { method, headers };
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = body as NonNullable<RequestInit['body']>;
  if (config.timeout && config.timeout > 0) init.signal = AbortSignal.timeout(config.timeout);
  let res: Response;
  try {
    res = await f(axios.getUri(config), init);
  } catch (err) {
    if (err instanceof ZtrError) throw err;
    const name = (err as { name?: string } | null)?.name;
    const e = new Error(`request failed: ${name ?? 'error'}`, { cause: err }) as Error & { code?: string };
    e.code = name === 'TimeoutError' || name === 'AbortError' ? 'ECONNABORTED' : 'ECONNRESET';
    throw e;
  }
  const out: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  if (seen && res.status === 429) seen.retryAfter = res.headers.get('retry-after');
  return { data: Buffer.from(await res.arrayBuffer()), status: res.status, statusText: res.statusText, headers: out, config, request: {} };
}

const usdToMicros = (usd: unknown): number =>
  typeof usd === 'number' && Number.isFinite(usd) && usd > 0 ? Math.round(usd * 1_000_000) : 0;

/** True while a run that just ended may still report a preliminary cost. A run without an end time counts as settled. */
function settling(finishedAt: unknown): boolean {
  const at = finishedAt instanceof Date ? finishedAt.getTime() : typeof finishedAt === 'string' ? Date.parse(finishedAt) : NaN;
  // Both ways: a clock that runs behind Apify's must not keep a run open for ever.
  return Number.isFinite(at) && Math.abs(Date.now() - at) < SETTLE_MS;
}

/**
 * The smallest `maxTotalChargeUsd` an Actor accepts, rounded up to a cent, from its public record
 * (read without the token). Prices announced for later are listed too: the newest one already in
 * force counts. Null when the Actor has no minimum or its record cannot be read.
 */
async function actorMinimumUsd(ctx: ProviderCtx, actorId: string, baseUrl: string): Promise<number | null> {
  try {
    const res = await ctx.fetch(`${baseUrl}/v2/acts/${encodeURIComponent(actorId.replace('/', '~'))}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const infos = ((await res.json()) as { data?: { pricingInfos?: unknown } } | null)?.data?.pricingInfos;
    if (!Array.isArray(infos)) return null;
    const current = (infos as { startedAt?: unknown; minimalMaxTotalChargeUsd?: unknown }[])
      .map((p) => ({ at: Date.parse(String(p?.startedAt)), min: p?.minimalMaxTotalChargeUsd }))
      .filter((p) => p.at <= Date.now())
      .sort((x, y) => y.at - x.at)[0];
    return typeof current?.min === 'number' && current.min > 0 ? Math.ceil(Number((current.min * 100).toFixed(6))) / 100 : null;
  } catch {
    return null;
  }
}

/** What a run cost so far, in the shape core records once per run (`cumulative` and `providerRunId`). */
const runCost = (runId: string, costMicros: number) => ({ costMicros, cumulative: true as const, providerRunId: runId });

export function createApifyCapability<I, O>(b: ApifyBinding<I, O>, o: ApifyOptions = {}): AsyncCapability<I, O> {
  const client = async (ctx: ProviderCtx, retries: number, seen: Seen): Promise<ApifyClient> => {
    const token = await ctx.secret();
    if (!token) throw new ZtrError('auth_expired', 'the Apify API token is not set');
    const apify = new ApifyClient({
      token,
      ...(o.baseUrl !== undefined ? { baseUrl: o.baseUrl } : {}),
      maxRetries: retries,
      minDelayBetweenRetriesMillis: 200,
      timeoutSecs: o.requestTimeoutSecs ?? 30,
    });
    // Every HTTP call goes through the provider's `ctx.fetch` (egress allowlist, https, no private
    // addresses), never through Node's own sockets.
    const axios = (apify as unknown as { httpClient: { axios: FetchBackedAxios } }).httpClient.axios;
    axios.defaults.adapter = (config: AxiosReq) => fetchAdapter(axios, ctx.fetch, config, seen);
    return apify;
  };

  return {
    async start(ctx, i) {
      const seen: Seen = { retryAfter: null };
      const c = await client(ctx, 0, seen);
      try {
        const run = await c.actor(b.actorId).start(b.mapInput(i), {
          ...(b.limits?.maxItems !== undefined ? { maxItems: b.limits.maxItems } : {}),
          ...(b.limits?.maxTotalChargeUsd !== undefined ? { maxTotalChargeUsd: b.limits.maxTotalChargeUsd } : {}),
          ...(b.limits?.timeoutSecs !== undefined ? { timeout: b.limits.timeoutSecs } : {}),
        });
        if (!run?.id) throw new ZtrError('outcome_unknown', 'apify start returned no run id');
        const { maxTotalChargeUsd: capUsd, startPriceUsd: priceUsd } = b.limits ?? {};
        const held = priceUsd === undefined ? 0 : usdToMicros(Math.min(capUsd ?? priceUsd, priceUsd));
        return { externalId: run.id, ...(held > 0 ? runCost(run.id, held) : {}) };
      } catch (err) {
        const e = mapApifyError(err, 'start', seen.retryAfter, b.actorId);
        // Say which amount to choose instead of Apify's error type.
        const limit = b.limits?.maxTotalChargeUsd;
        if (limit === undefined || (e.details as { type?: unknown } | undefined)?.type !== BELOW_MINIMUM) throw e;
        const min = await actorMinimumUsd(ctx, b.actorId, o.baseUrl ?? 'https://api.apify.com');
        const choose = min === null ? 'a higher limit' : `$${min.toFixed(2)} or more`;
        throw new ZtrError(e.code, `the cost limit of $${limit.toFixed(2)} is below the smallest amount Apify accepts for "${b.actorId}": choose ${choose}`, {
          ...(e.details as Record<string, unknown>),
          ...(min === null ? {} : { minimumUsd: min }),
        });
      }
    },

    async status(ctx, externalId, { offset, limit }) {
      const seen: Seen = { retryAfter: null };
      const c = await client(ctx, 2, seen);
      try {
        const run = await c.run(externalId).get();
        if (!run) throw new ZtrError('not_found', `apify run ${externalId} not found`);
        const ended = mapApifyStatus(run.status);
        // The cost right after the end can still be preliminary, and nobody polls a run that ended:
        // for those seconds it still counts as running, so the last poll carries the final cost.
        const state: JobState = ended !== 'queued' && ended !== 'running' && settling((run as { finishedAt?: unknown }).finishedAt) ? 'running' : ended;
        const items: O[] = [];
        let nextOffset = offset;
        // limit 0 means "no limit" to the API, so it fetches nothing instead.
        if (limit > 0 && run.defaultDatasetId) {
          const page = await c.dataset(run.defaultDatasetId).listItems({ offset, limit });
          for (const raw of page.items) {
            const mapped = b.mapItem(raw as Record<string, unknown>);
            if (mapped !== null) items.push(mapped);
          }
          nextOffset = offset + page.items.length;
        }
        const out: Awaited<ReturnType<AsyncCapability<I, O>['status']>> = {
          state,
          items,
          nextOffset,
          // Apify reports the run's total so far on every poll: core records only the increase.
          ...runCost(externalId, usdToMicros(run.usageTotalUsd)),
        };
        if (state === 'failed' || state === 'timed_out') {
          out.error = { code: 'unavailable', message: `apify run ${run.status.toLowerCase()}` };
        }
        return out;
      } catch (err) {
        throw mapApifyError(err, 'status', seen.retryAfter);
      }
    },

    async cancel(ctx, externalId) {
      const seen: Seen = { retryAfter: null };
      const c = await client(ctx, 2, seen);
      try {
        const run = await c.run(externalId).abort();
        // A stopped run is never polled again: its cost goes back with the stop (core records the
        // cost of any answer, whatever the declared type).
        return runCost(externalId, usdToMicros(run?.usageTotalUsd)) as unknown as void;
      } catch (err) {
        throw mapApifyError(err, 'cancel', seen.retryAfter);
      }
    },
  };
}

export interface ApifyCapabilityOptions extends ApifyOptions {
  limits?: ApifyBinding<unknown, unknown>['limits'];
  /** Capability name recorded on the binding (informational). */
  capability?: string;
}

/**
 * Shorthand for one Actor bound to an async capability: `apifyCapability('acme/scraper', mapInput,
 * mapItem)`. Same behaviour as `createApifyCapability` (every call through `ctx.fetch`).
 */
export function apifyCapability<I, O>(
  actorId: string,
  mapInput: (i: I) => Record<string, unknown>,
  mapItem: (item: Record<string, unknown>) => O | null,
  o: ApifyCapabilityOptions = {},
): AsyncCapability<I, O> {
  const { limits, capability, ...client } = o;
  return createApifyCapability<I, O>(
    { capability: capability ?? actorId, actorId, mapInput, mapItem, ...(limits !== undefined ? { limits } : {}) },
    client,
  );
}

/**
 * A named Apify preset: the person picks one by name, never types an actor id. The output
 * mapper runs on each dataset row; a row that fails `row` (or maps to null) is dropped and counted.
 */
export interface ApifyPreset<I, O> {
  id: string;
  actorId: string;
  title: string;
  /** One plain line: what it finds. */
  description: string;
  /** What it costs, in plain words (for example "about $2 per 1,000 results"). */
  priceNote: string;
  /** The Actor's page in the Apify store. */
  storeUrl: string;
  mapInput(i: I): Record<string, unknown>;
  /** Maps one raw dataset row; null when it does not map. */
  mapOutput(item: Record<string, unknown>): unknown;
  /** Schema of one mapped output row. */
  row: z.ZodType<O>;
  limits?: ApifyBinding<I, O>['limits'];
}

/** Identity helper that keeps the generics inferred. */
export function apifyPreset<I, O>(p: ApifyPreset<I, O>): ApifyPreset<I, O> {
  return p;
}

/** Finds a preset by id. Unknown ids are refused: there is no free actor id. */
export function findApifyPreset<P extends { id: string }>(presets: readonly P[], id: string | undefined): P {
  const hit = id === undefined ? undefined : presets.find((p) => p.id === id);
  if (!hit) {
    throw new ZtrError('invalid_input', `unknown Apify preset${id ? ` "${id}"` : ''}; pick one of: ${presets.map((p) => p.id).join(', ')}`);
  }
  return hit;
}

/**
 * Binds a preset to an async capability. Rows that fail the preset's schema are dropped (they still
 * advance the offset) and counted: `droppedRows()` reads the count. The run's cost comes back on
 * every status as `costMicros` (Apify's usage total for the run, in USD converted to micros).
 */
export function bindApifyPreset<I, O>(
  preset: ApifyPreset<I, O>,
  o: ApifyOptions = {},
): { capability: AsyncCapability<I, O>; droppedRows(): number } {
  let dropped = 0;
  const capability = createApifyCapability<I, O>(
    {
      capability: preset.id,
      actorId: preset.actorId,
      mapInput: preset.mapInput,
      mapItem: (item) => {
        const mapped = preset.mapOutput(item);
        const parsed = mapped === null || mapped === undefined ? undefined : preset.row.safeParse(mapped);
        if (!parsed?.success) {
          dropped += 1;
          return null;
        }
        return parsed.data;
      },
      ...(preset.limits ? { limits: preset.limits } : {}),
    },
    o,
  );
  return { capability, droppedRows: () => dropped };
}
