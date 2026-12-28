// Webhook notifications, Slack-compatible: POST `{ title, text, category, at }` as JSON with
// `X-ZTR-Signature` = hex HMAC-SHA256 of the body under a per-destination secret. The URL and the secret are stored
// together as one encrypted credential (`secret_ref`, `notify.webhook.<id>`): a Slack-style URL is itself a secret.
// https only, on every redirect hop too; every hop's host is resolved and refused when any address is private,
// loopback, link-local or reserved (the rules of `tools/egress.ts`), and the connection is pinned to the checked
// address.
import { createHmac } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ZtrError } from '@ztr/sdk';
import { withWorkspace } from '@ztr/db';
import { getCredential } from '../credentials/broker.js';
import { isBlockedAddress, type Lookup, type ResolvedAddress } from '../tools/fetch.js';
import { pinnedTransport, PUBLIC_EGRESS_MAX_REDIRECTS, type PinnedTransport } from '../tools/egress.js';
import { DeliveryError, SEND_TIMEOUT_MS, type Channel } from './channel.js';

export const webhookCredential = (destinationId: string): string => `notify.webhook.${destinationId}`;

const defaultLookup: Lookup = async (hostname) => dnsLookup(hostname, { all: true, verbatim: true });
const denied = (host: string, why: string) => new ZtrError('forbidden', `webhook to ${host} ${why}`, { reason: 'egress_denied', host });

/**
 * `ZTR_E2E_NOTIFY_LOOPBACK=1` (end-to-end tests only, without effect when NODE_ENV is production):
 * an http webhook on 127.0.0.1 is allowed, so the e2e harness can receive notifications on a local
 * stub. No other private address is ever allowed.
 */
function e2eLoopback(url: URL): boolean {
  if (process.env.ZTR_E2E_NOTIFY_LOOPBACK !== '1') return false;
  if (process.env.NODE_ENV === 'production') return false;
  return url.hostname === '127.0.0.1' && !url.username && !url.password;
}

async function vet(url: URL, lookup: Lookup): Promise<ResolvedAddress> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (e2eLoopback(url)) return { address: '127.0.0.1', family: 4 };
  if (url.protocol !== 'https:') throw denied(host || url.protocol, 'must use https');
  if (url.username || url.password) throw denied(host, 'must not carry credentials in the URL');
  let addrs: ResolvedAddress[];
  if (isIP(host)) addrs = [{ address: host, family: isIP(host) }];
  else {
    try {
      addrs = await lookup(host);
    } catch {
      throw new ZtrError('invalid_input', `could not resolve ${host}`);
    }
  }
  if (addrs.length === 0) throw new ZtrError('invalid_input', `could not resolve ${host}`);
  if (addrs.some((a) => isBlockedAddress(a.address))) throw denied(host, 'resolves to a private or reserved address');
  return addrs[0]!;
}

/** Parses and checks a webhook URL (https, a public host, no userinfo). */
export async function assertWebhookUrl(raw: string, opts: { lookup?: Lookup } = {}): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ZtrError('invalid_input', 'the webhook URL is not a valid URL');
  }
  await vet(url, opts.lookup ?? defaultLookup);
  return url;
}

export function signBody(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

/**
 * POSTs `body` signed with `secret`. 2xx → `sent`; a timeout once a request was on its way → `uncertain`; a
 * non-2xx answer or a failed connection → `DeliveryError`; a policy refusal (http, private address) → `forbidden`.
 */
export async function postWebhook(
  rawUrl: string,
  secret: string,
  body: string,
  opts: { lookup?: Lookup; transport?: PinnedTransport; timeoutMs?: number } = {},
): Promise<'sent' | 'uncertain'> {
  const lookup = opts.lookup ?? defaultLookup;
  const transport = opts.transport ?? pinnedTransport;
  const signal = AbortSignal.timeout(opts.timeoutMs ?? SEND_TIMEOUT_MS);
  const bytes = new TextEncoder().encode(body);
  const headers = new Headers({ 'content-type': 'application/json', 'x-ztr-signature': signBody(secret, body), 'user-agent': 'ProjectZTR-notify' });
  let url = new URL(rawUrl);
  for (let hop = 0; ; hop++) {
    const address = await vet(url, lookup);
    let res: Response;
    try {
      res = await transport({ url, address, method: 'POST', headers: new Headers(headers), body: bytes, signal });
    } catch {
      if (signal.aborted) return 'uncertain';
      throw new DeliveryError(`the webhook at ${url.hostname} could not be reached`);
    }
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => {});
      if (hop >= PUBLIC_EGRESS_MAX_REDIRECTS) throw new DeliveryError('the webhook redirected too many times');
      try {
        url = new URL(location, url);
      } catch {
        throw new DeliveryError('the webhook answered with an invalid redirect');
      }
      continue;
    }
    await res.body?.cancel().catch(() => {});
    if (res.status < 200 || res.status >= 300) throw new DeliveryError(`the webhook answered HTTP ${res.status}`);
    return 'sent';
  }
}

export const webhookChannel: Channel = {
  async deliver(dest, msg, deps) {
    if (!dest.secretRef) throw new DeliveryError('the webhook destination has no stored URL');
    const raw = await withWorkspace(deps.db, dest.workspaceId, (tx) => getCredential(tx, dest.secretRef!));
    let stored: { url?: unknown; secret?: unknown } = {};
    try {
      stored = raw ? (JSON.parse(raw) as typeof stored) : {};
    } catch {
      // unreadable: handled below
    }
    if (typeof stored.url !== 'string' || typeof stored.secret !== 'string') throw new DeliveryError('the webhook URL or secret is missing');
    const body = JSON.stringify({ title: msg.title, text: msg.body, category: msg.category, at: msg.at.toISOString() });
    return postWebhook(stored.url, stored.secret, body, {
      ...(deps.lookup ? { lookup: deps.lookup } : {}),
      ...(deps.webhookTransport ? { transport: deps.webhookTransport } : {}),
      ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    });
  },
};
