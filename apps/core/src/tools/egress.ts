// Provider egress: a `fetch` that only reaches the hosts a provider declares in its manifest
// (`egress`), over https, and never a private, loopback, link-local or metadata address. The
// `public:*` token (PUBLIC_EGRESS in @ztr/sdk) widens that to any public host over http or https,
// with every redirect hop re-checked and each connection pinned to the address that was checked.
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { PUBLIC_EGRESS, ZtrError } from '@ztr/sdk';
import { isBlockedAddress, type Lookup, type ResolvedAddress } from './fetch.js';

/** Default timeout of a declared-host provider call when the caller passes no signal. */
export const EGRESS_TIMEOUT_MS = 30_000;

export interface EgressOptions {
  /** DNS resolver (all addresses); injectable for tests. */
  lookup?: Lookup;
  /** The underlying fetch; injectable for tests. */
  fetch?: typeof fetch;
  /** `public:*` only: sends one hop to the vetted address; injectable for tests. */
  transport?: PinnedTransport;
  /** `public:*` only: whole-request timeout including redirects (default 30 s). */
  timeoutMs?: number;
}

/** One HTTP hop, connected to `address` (already vetted) while keeping `url`'s host for Host/SNI. */
export interface PinnedHop {
  url: URL;
  address: ResolvedAddress;
  method: string;
  headers: Headers;
  body: Uint8Array | null;
  signal: AbortSignal;
}
export type PinnedTransport = (hop: PinnedHop) => Promise<Response>;

/** Most redirects a `public:*` fetch follows. */
export const PUBLIC_EGRESS_MAX_REDIRECTS = 5;
export const PUBLIC_EGRESS_TIMEOUT_MS = 30_000;

const defaultLookup: Lookup = async (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/** Exact host, or `*.domain` matching any subdomain of `domain` (not `domain` itself). */
export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  for (const raw of allowed) {
    const a = raw.toLowerCase().replace(/\.$/, '');
    if (a.startsWith('*.')) {
      const suffix = a.slice(1); // ".domain"
      if (h.endsWith(suffix) && h.length > suffix.length) return true;
    } else if (h === a) return true;
  }
  return false;
}

/**
 * The provider's `ctx.fetch`. Refuses with `ZtrError('forbidden')` when the URL is not https,
 * the host is not declared, or the host (or any address it resolves to) is private. Redirects
 * are not followed, so a declared host cannot bounce the call elsewhere. With `public:*` in
 * `allowed`, every request goes through `publicEgressFetch` instead.
 */
export function egressFetch(allowed: string[], opts: EgressOptions = {}): typeof fetch {
  if (allowed.includes(PUBLIC_EGRESS)) return publicEgressFetch(opts);
  const lookup = opts.lookup ?? defaultLookup;
  const doFetch = opts.fetch ?? globalThis.fetch;
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol !== 'https:') throw new ZtrError('forbidden', `egress to ${host} must use https`, { reason: 'egress_denied', host });
    if (!hostAllowed(host, allowed)) {
      throw new ZtrError('forbidden', `egress to ${host} is not declared by this provider`, { reason: 'egress_denied', host });
    }
    let addrs: { address: string }[];
    if (isIP(host)) addrs = [{ address: host }];
    else {
      try {
        addrs = await lookup(host);
      } catch {
        throw new ZtrError('unavailable', `could not resolve ${host}`);
      }
    }
    if (addrs.length === 0 || addrs.some((a) => isBlockedAddress(a.address))) {
      throw new ZtrError('forbidden', `egress to ${host} resolves to a private or reserved address`, { reason: 'egress_denied', host });
    }
    // A declared host that never answers does not hold the caller (and its transaction) for long.
    return doFetch(input, { ...init, redirect: 'error', signal: init?.signal ?? AbortSignal.timeout(EGRESS_TIMEOUT_MS) });
  }) as typeof fetch;
}

const denied = (host: string, why: string) =>
  new ZtrError('forbidden', `egress to ${host} ${why}`, { reason: 'egress_denied', host });

/** Resolves `host` and refuses when any address is blocked (a mixed answer is a rebinding attempt). */
async function vet(host: string, lookup: Lookup): Promise<ResolvedAddress> {
  let addrs: ResolvedAddress[];
  if (isIP(host)) addrs = [{ address: host, family: isIP(host) }];
  else {
    try {
      addrs = await lookup(host);
    } catch {
      throw new ZtrError('unavailable', `could not resolve ${host}`);
    }
  }
  if (addrs.length === 0) throw new ZtrError('unavailable', `could not resolve ${host}`);
  if (addrs.some((a) => isBlockedAddress(a.address))) throw denied(host, 'resolves to a private or reserved address');
  return addrs[0]!;
}

const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
/** Headers dropped when a redirect leaves the original origin. */
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization', 'x-api-key'];

/** Default transport: node http(s) with a lookup that only ever returns the vetted address. */
export const pinnedTransport: PinnedTransport = (hop) =>
  new Promise<Response>((resolveP, reject) => {
    const host = hop.url.hostname.replace(/^\[|\]$/g, '');
    const https = hop.url.protocol === 'https:';
    const headers: Record<string, string> = {};
    hop.headers.forEach((v, k) => {
      headers[k] = v;
    });
    if (hop.body) headers['content-length'] = String(hop.body.byteLength);
    const req = (https ? httpsRequest : httpRequest)(
      {
        protocol: hop.url.protocol,
        hostname: host,
        port: hop.url.port || (https ? 443 : 80),
        path: `${hop.url.pathname}${hop.url.search}`,
        method: hop.method,
        headers,
        signal: hop.signal,
        ...(https ? { servername: isIP(host) ? undefined : host } : {}),
        // Connect only to the vetted address: no second resolution, no DNS rebinding.
        lookup: (_h, o, cb) => {
          if ((o as { all?: boolean }).all) {
            (cb as unknown as (e: null, a: ResolvedAddress[]) => void)(null, [hop.address]);
          } else cb(null, hop.address.address, hop.address.family);
        },
      },
      (res: IncomingMessage) => {
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) for (const x of v) h.append(k, x);
          else if (v !== undefined) h.set(k, v);
        }
        const status = res.statusCode ?? 502;
        const noBody = NULL_BODY_STATUS.has(status) || hop.method === 'HEAD';
        if (noBody) res.resume();
        resolveP(
          new Response(noBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
            status,
            statusText: res.statusMessage ?? '',
            headers: h,
          }),
        );
      },
    );
    req.on('error', (e) => reject(new ZtrError('unavailable', `request to ${host} failed: ${e.message}`)));
    if (hop.body) req.write(hop.body);
    req.end();
  });

/**
 * `ctx.fetch` for a provider that declares `public:*`: http or https to any public host. Every
 * hop is resolved and checked against `isBlockedAddress` and connected to the checked address;
 * redirects are followed manually (at most 5; `redirect: 'manual'` returns the 3xx, `'error'`
 * refuses it) and credentials are dropped when a redirect changes origin.
 */
export function publicEgressFetch(opts: EgressOptions = {}): typeof fetch {
  const lookup = opts.lookup ?? defaultLookup;
  const transport = opts.transport ?? pinnedTransport;
  const timeoutMs = opts.timeoutMs ?? PUBLIC_EGRESS_TIMEOUT_MS;
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const first = new Request(input, init);
    const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow');
    let url = new URL(first.url);
    let method = first.method.toUpperCase();
    const headers = new Headers(first.headers);
    let body: Uint8Array | null = first.body ? new Uint8Array(await first.arrayBuffer()) : null;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;

    for (let hop = 0; ; hop++) {
      const host = url.hostname.replace(/^\[|\]$/g, '');
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw denied(host || url.protocol, 'must use http or https');
      if (url.username || url.password) throw denied(host, 'must not carry credentials in the URL');
      const address = await vet(host, lookup);
      const res = await transport({ url, address, method, headers: new Headers(headers), body, signal });
      const location = res.headers.get('location');
      if (!REDIRECT_STATUS.has(res.status) || !location) return res;
      if (redirectMode === 'manual') return res;
      await res.body?.cancel().catch(() => {});
      if (redirectMode === 'error') throw denied(host, 'answered with a redirect, which this request refuses');
      if (hop >= PUBLIC_EGRESS_MAX_REDIRECTS) {
        throw new ZtrError('unavailable', `too many redirects (more than ${PUBLIC_EGRESS_MAX_REDIRECTS})`, { host });
      }
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw new ZtrError('unavailable', `invalid redirect location from ${host}`);
      }
      if (next.origin !== url.origin) for (const h of CREDENTIAL_HEADERS) headers.delete(h);
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        if (method !== 'HEAD') method = 'GET';
        body = null;
        headers.delete('content-type');
        headers.delete('content-length');
      }
      url = next;
    }
  }) as typeof fetch;
}
