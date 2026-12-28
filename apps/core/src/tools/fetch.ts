import { lookup as dnsLookup } from 'node:dns/promises';
import { open } from 'node:fs/promises';
import { request, type Agent } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZtrError } from '@ztr/sdk';
import type { IndexVersion } from './registry-index.js';

export const MAX_PACKAGE_BYTES = 50 * 1024 * 1024;
export const MAX_INDEX_BYTES = 5 * 1024 * 1024;
export const MAX_SIGNATURE_BYTES = 4096;
export const FETCH_TIMEOUT_MS = 60_000;
/** A package download as a whole. An install waits for it inside a transaction the database ends after 60 s idle. */
export const PACKAGE_TIMEOUT_MS = 45_000;
/** Release files (a package, the newest list) answer with a redirect to a download host; nothing else that is fetched here may redirect. */
export const PACKAGE_MAX_REDIRECTS = 3;
/** What a download calls itself: the product's name, never a version or anything about this installation. */
const DOWNLOAD_AGENT = 'ProjectZTR';
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Why a read failed (`details.reason`), for a caller that words it for a person. */
export type FetchFailure = 'unreachable' | 'timeout' | 'missing' | 'status' | 'redirect' | 'address' | 'too_large';
const failure = (code: 'unavailable' | 'forbidden' | 'invalid_input' | 'not_found', message: string, reason: FetchFailure, details: object = {}): ZtrError =>
  new ZtrError(code, message, { reason, ...details });

export interface ResolvedAddress {
  address: string;
  family: number;
}
export type Lookup = (hostname: string) => Promise<ResolvedAddress[]>;

export interface FetchOptions {
  maxBytes?: number;
  /** One limit for the whole read: every DNS lookup, every redirect and the body. */
  timeoutMs?: number;
  /** DNS resolver; injectable for tests. Defaults to the system resolver (all addresses). */
  lookup?: Lookup;
  /** Redirects to follow; default 0. Only `fetchPackage` and `fetchSignedList` set it. */
  maxRedirects?: number;
  /** A program name to send; without it the request carries none. */
  userAgent?: string;
  /**
   * The connection agent; injectable for tests, never set from configuration. It gets the request
   * after the address check, with the vetted address pinned.
   */
  agent?: Agent;
}

// Private, loopback, link-local, metadata, CGNAT, multicast and reserved ranges.
const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7], // unique local, includes fd00:ec2::254 (metadata)
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/** True when the address is one we never connect to (checked after DNS resolution). */
export function isBlockedAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return blocked.check(address, 'ipv4');
  if (kind === 6) {
    const lower = address.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped?.[1]) return blocked.check(mapped[1], 'ipv4');
    if (lower.startsWith('::ffff:')) return true; // hex-form mapped address: refuse rather than decode
    return blocked.check(lower, 'ipv6');
  }
  return true;
}

const defaultLookup: Lookup = async (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/**
 * Resolves `file://` URLs to a path. `file://./x` and `file://x` (a non-empty host) are read as
 * paths relative to the working directory, matching `.env.example`.
 */
export function fileUrlToLocalPath(url: string): string {
  const u = new URL(url);
  if (u.protocol !== 'file:') throw new ZtrError('invalid_input', 'not a file:// url');
  if (u.host !== '' && u.host !== 'localhost') {
    return resolvePath(decodeURIComponent(u.host + u.pathname));
  }
  return fileURLToPath(u);
}

async function readLocal(url: string, maxBytes: number): Promise<Buffer> {
  const fh = await open(fileUrlToLocalPath(url), 'r').catch((err: unknown) => {
    throw failure('not_found', 'registry file not found', 'missing', { code: (err as NodeJS.ErrnoException).code });
  });
  try {
    const { size } = await fh.stat();
    if (size > maxBytes) throw failure('invalid_input', `file exceeds the ${maxBytes} byte limit`, 'too_large');
    const buf = await fh.readFile();
    if (buf.length > maxBytes) throw failure('invalid_input', `file exceeds the ${maxBytes} byte limit`, 'too_large');
    return buf;
  } finally {
    await fh.close();
  }
}

/**
 * Resolves the host and refuses blocked addresses; returns the vetted address to pin the connection
 * to. A redirect's host came from another server, so messages do not repeat it.
 */
async function vetHost(hostname: string, lookup: Lookup, redirected: boolean): Promise<ResolvedAddress> {
  const host = hostname.replace(/^\[|\]$/g, '');
  const unresolved = () => failure('unavailable', redirected ? 'could not resolve the address the download redirects to' : `could not resolve ${host}`, 'unreachable');
  let addrs: ResolvedAddress[];
  if (isIP(host)) addrs = [{ address: host, family: isIP(host) }];
  else {
    try {
      addrs = await lookup(host);
    } catch {
      throw unresolved();
    }
  }
  if (addrs.length === 0) throw unresolved();
  // Every resolved address must be public: a mixed answer is a rebinding attempt.
  if (addrs.some((a) => isBlockedAddress(a.address))) {
    throw failure(
      'forbidden',
      redirected
        ? 'refusing to follow a redirect to a private, loopback, link-local or metadata address'
        : `refusing to fetch from a private, loopback, link-local or metadata address (${host})`,
      'address',
    );
  }
  return addrs[0]!;
}

interface Limits {
  maxBytes: number;
  timeoutMs: number;
  /** `performance.now()` at which the whole read ends. */
  deadline: number;
}
const timedOut = (l: Limits): ZtrError => failure('unavailable', `download timed out after ${l.timeoutMs} ms`, 'timeout');
const timeLeft = (l: Limits): number => Math.max(0, l.deadline - performance.now());

/** `p`, or a timeout error at the deadline (a system DNS lookup cannot be cancelled). */
async function beforeDeadline<T>(p: Promise<T>, l: Limits): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_r, reject) => (timer = setTimeout(() => reject(timedOut(l)), timeLeft(l))))]);
  } finally {
    clearTimeout(timer);
  }
}

/** One request to a vetted, pinned address: the body, or (with `follow`) where a redirect points. */
async function readHop(url: URL, l: Limits, opts: FetchOptions, hop: number, follow: boolean): Promise<Buffer | { location: string }> {
  const pinned = await beforeDeadline(vetHost(url.hostname, opts.lookup ?? defaultLookup, hop > 0), l);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolveP, reject) => {
    let settled = false;
    const settle = (done: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done();
    };
    const fail = (err: Error): void =>
      settle(() => {
        req.destroy();
        reject(err);
      });
    const req = request(
      {
        protocol: 'https:',
        hostname: host,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        servername: isIP(host) ? undefined : host,
        headers: { accept: 'application/octet-stream, application/json', ...(opts.userAgent !== undefined ? { 'user-agent': opts.userAgent } : {}) },
        // A new connection each time: a pooled one could lead to an address vetted for another read.
        agent: opts.agent ?? false,
        // Connect only to the address vetted above (no second resolution, no DNS rebinding).
        lookup: (_h, o, cb) => {
          if ((o as { all?: boolean }).all) {
            (cb as unknown as (e: null, a: ResolvedAddress[]) => void)(null, [pinned]);
          } else cb(null, pinned.address, pinned.family);
        },
      },
      (res: IncomingMessage) => {
        const status = res.statusCode ?? 0;
        res.on('error', (e) => fail(failure('unavailable', `download failed: ${e.message}`, 'unreachable')));
        if (follow && REDIRECTS.has(status)) {
          const { location } = res.headers;
          if (!location) return fail(failure('unavailable', 'the download redirects without an address', 'redirect'));
          // Its body is never read, so the size limit is about the one body that is.
          return settle(() => {
            req.destroy();
            resolveP({ location });
          });
        }
        if (status !== 200) {
          const reason = status === 404 || status === 410 ? 'missing' : 'status';
          return fail(failure('unavailable', `registry responded ${res.statusCode ?? 'with no status'}`, reason, { status }));
        }
        const tooLarge = () => failure('invalid_input', `download exceeds the ${l.maxBytes} byte limit`, 'too_large');
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > l.maxBytes) return fail(tooLarge());
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (c: Buffer) => {
          total += c.length;
          if (total > l.maxBytes) return fail(tooLarge());
          chunks.push(c);
        });
        res.on('end', () => settle(() => resolveP(Buffer.concat(chunks))));
      },
    );
    const timer = setTimeout(() => fail(timedOut(l)), timeLeft(l));
    req.on('error', (e) => fail(failure('unavailable', `download failed: ${e.message}`, 'unreachable')));
    req.end();
  });
}

/** Reads over https, following at most `opts.maxRedirects` redirects; each hop is https, vetted and pinned like the first. */
async function readHttps(start: URL, maxBytes: number, timeoutMs: number, opts: FetchOptions): Promise<Buffer> {
  const maxRedirects = opts.maxRedirects ?? 0;
  const limits: Limits = { maxBytes, timeoutMs, deadline: performance.now() + timeoutMs };
  let url = start;
  for (let hop = 0; ; hop++) {
    const got = await readHop(url, limits, opts, hop, maxRedirects > 0);
    if (Buffer.isBuffer(got)) return got;
    if (hop >= maxRedirects) throw failure('unavailable', `the download redirects more than ${maxRedirects} times`, 'redirect');
    if (!URL.canParse(got.location, url.href)) throw failure('unavailable', 'the download redirects to an invalid address', 'redirect');
    url = new URL(got.location, url);
    if (url.protocol !== 'https:') throw failure('forbidden', 'refusing to follow a redirect that is not https', 'address');
  }
}

/** Reads bytes from `file://` or `https://` with size, timeout and address limits. */
export async function fetchBytes(url: string, opts: FetchOptions = {}): Promise<Buffer> {
  const maxBytes = opts.maxBytes ?? MAX_PACKAGE_BYTES;
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ZtrError('invalid_input', 'invalid url');
  }
  if (u.protocol === 'file:') return readLocal(url, maxBytes);
  if (u.protocol !== 'https:') throw new ZtrError('forbidden', 'only https:// and file:// urls are allowed');
  return readHttps(u, maxBytes, timeoutMs, opts);
}

/** Downloads a package: https only (or file://), max 50 MB, 45 s in all, at most 3 redirects, public addresses only. */
export async function fetchPackage(v: IndexVersion, opts: FetchOptions = {}): Promise<Buffer> {
  const maxBytes = Math.min(opts.maxBytes ?? MAX_PACKAGE_BYTES, MAX_PACKAGE_BYTES);
  if (v.size > maxBytes) throw failure('invalid_input', `package size exceeds the ${maxBytes} byte limit`, 'too_large');
  return fetchBytes(v.url, { timeoutMs: PACKAGE_TIMEOUT_MS, maxRedirects: PACKAGE_MAX_REDIRECTS, ...opts, maxBytes, userAgent: DOWNLOAD_AGENT });
}

/**
 * Downloads a released list and the signature beside it (`<url>.sig`), each with the redirects and address
 * checks of a package and the two together within the time of one. It decides nothing about trust.
 */
export async function fetchSignedList(url: string, opts: Pick<FetchOptions, 'lookup' | 'timeoutMs' | 'agent'> = {}): Promise<{ bytes: Buffer; signature: string }> {
  const { timeoutMs = PACKAGE_TIMEOUT_MS, ...rest } = opts;
  const end = performance.now() + timeoutMs;
  const read = (address: string, maxBytes: number) =>
    fetchBytes(address, { ...rest, timeoutMs: Math.max(1, Math.ceil(end - performance.now())), maxRedirects: PACKAGE_MAX_REDIRECTS, maxBytes, userAgent: DOWNLOAD_AGENT });
  // The small one first: a release without a signature is not worth its list.
  const signature = await read(`${url}.sig`, MAX_SIGNATURE_BYTES);
  return { bytes: await read(url, MAX_INDEX_BYTES), signature: signature.toString('utf8') };
}
