// Webhook ingress: a verifier registry (core registers one verifier per `WEBHOOK_VERIFIERS` name
// from @ztr/sdk), endpoint registration by slug, and durable, deduplicated receipts. A stored
// receipt enqueues `webhookDispatch` in the same transaction; a duplicate stores and enqueues nothing.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { WEBHOOK_VERIFIERS, ZtrError, type WebhookVerifierName } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import type { EnqueueInTx } from '../registry/execute.js';
import { QUEUES } from '../jobs/queues.js';
import { getCredential } from '../credentials/broker.js';

export interface VerifyInput {
  rawBody: Uint8Array;
  headers: Headers;
  /** The endpoint's secret for this workspace; `null` when none is configured. */
  secret: string | null;
  /** Current time for timestamp tolerance checks; defaults to the system clock. */
  now?: Date;
}
/** Returns true only for an authentic request. Must not throw on malformed input. */
export type WebhookVerifier = (i: VerifyInput) => boolean | Promise<boolean>;

export interface WebhookEndpoint {
  slug: string;
  /** Name of a registered verifier, e.g. `hmac-sha256`. */
  verify: string;
  /** Looks up the per-endpoint secret inside the workspace transaction. */
  secret(tx: Tx, workspaceId: string): Promise<string | null>;
  toolId?: string;
  /**
   * The token a GET verification handshake must present (Meta `hub.verify_token`). Defaults to the
   * credential `verifyTokenCredential(toolId, slug)` for a tool endpoint; never logged.
   */
  verifyToken?(tx: Tx, workspaceId: string): Promise<string | null>;
}

/** Verifier schemes whose providers confirm the endpoint URL with a GET `hub.challenge` handshake. */
export const CHALLENGE_VERIFIERS: ReadonlySet<string> = new Set(['hub-signature-256']);

/** Credential holding a tool endpoint's handshake token (set with credentials.set / a secure link). */
export const verifyTokenCredential = (toolId: string, slug: string) => `${toolId}.webhook.${slug}.verify_token`;

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/** Signature headers the hmac verifier accepts (value: `sha256=<hex>` or bare hex). */
// `x-cal-signature-256`: Cal.com; `signature`: Snitcher (both bare hex HMAC-SHA256 of the raw body).
export const HMAC_SIGNATURE_HEADERS = ['x-signature-256', 'x-hub-signature-256', 'x-webhook-signature', 'x-cal-signature-256', 'signature'] as const;
/** Provider event id headers used as the dedupe key, in order of preference. */
export const EVENT_ID_HEADERS = ['webhook-id', 'x-webhook-id', 'x-event-id', 'x-github-delivery', 'x-request-id'] as const;

/** `hmac-sha256` over the exact raw body bytes with the endpoint secret. */
export const hmacSha256Verifier: WebhookVerifier = ({ rawBody, headers, secret }) => {
  if (!secret) return false;
  let given: string | null = null;
  for (const h of HMAC_SIGNATURE_HEADERS) {
    const v = headers.get(h);
    if (v) {
      given = v.trim();
      break;
    }
  }
  if (!given) return false;
  const hex = given.toLowerCase().startsWith('sha256=') ? given.slice(7) : given;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const provided = Buffer.from(hex, 'hex');
  return provided.length === expected.length && timingSafeEqual(provided, expected);
};

/** Constant-time equality of two byte strings (false on any length difference). */
function bytesEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

const HEX64 = /^[0-9a-fA-F]{64}$/;
const hmacHex = (secret: string | Buffer, data: Buffer): Buffer => createHmac('sha256', secret).update(data).digest();
const concat = (...parts: (string | Uint8Array)[]): Buffer =>
  Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'utf8') : Buffer.from(p))));

/** Any hex candidate equal to the expected digest (each compare is constant time). */
function anyHexMatches(candidates: readonly string[], expected: Buffer): boolean {
  let ok = false;
  for (const c of candidates) {
    if (!HEX64.test(c)) continue;
    if (bytesEqual(Buffer.from(c, 'hex'), expected)) ok = true;
  }
  return ok;
}

/** `true` when the timestamp (seconds) is within `toleranceS` of `now`, either way. */
function fresh(tsSeconds: number, now: Date | undefined, toleranceS: number): boolean {
  if (!Number.isFinite(tsSeconds) || tsSeconds <= 0) return false;
  const nowS = (now ?? new Date()).getTime() / 1000;
  return Math.abs(nowS - tsSeconds) <= toleranceS;
}

/** Parses `t=<ts>,v1=<sig>,v1=<sig>` (Stripe, Calendly). */
function parseTimestampedHeader(v: string): { t: string | null; v1: string[] } {
  let t: string | null = null;
  const v1: string[] = [];
  for (const part of v.split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const val = part.slice(i + 1).trim();
    if (k === 't') t = val;
    else if (k === 'v1') v1.push(val);
  }
  return { t, v1 };
}

/** Timestamp tolerance (seconds) per scheme that signs a timestamp. */
export const WEBHOOK_TOLERANCE_SECONDS = {
  'stripe-signature': 300,
  'calendly-signature': 180,
  'retell-signature': 300,
  svix: 300,
} as const;

/** Meta (WhatsApp, Instagram, Messenger): `X-Hub-Signature-256: sha256=<hex>` over the raw body with the app secret. */
export const hubSignature256Verifier: WebhookVerifier = ({ rawBody, headers, secret }) => {
  if (!secret) return false;
  const v = headers.get('x-hub-signature-256')?.trim();
  if (!v || !v.startsWith('sha256=')) return false;
  return anyHexMatches([v.slice(7)], hmacHex(secret, Buffer.from(rawBody)));
};

/** Stripe: `Stripe-Signature: t=<s>,v1=<hex>` over `<t>.<raw body>` with the endpoint secret (`whsec_…`, used as is). */
export const stripeSignatureVerifier: WebhookVerifier = ({ rawBody, headers, secret, now }) => {
  if (!secret) return false;
  const v = headers.get('stripe-signature');
  if (!v) return false;
  const { t, v1 } = parseTimestampedHeader(v);
  if (!t || !/^\d{1,12}$/.test(t) || v1.length === 0) return false;
  if (!fresh(Number(t), now, WEBHOOK_TOLERANCE_SECONDS['stripe-signature'])) return false;
  return anyHexMatches(v1, hmacHex(secret, concat(t, '.', rawBody)));
};

/** Telegram Bot API: `X-Telegram-Bot-Api-Secret-Token` equals the `secret_token` given to setWebhook. */
export const telegramSecretTokenVerifier: WebhookVerifier = ({ headers, secret }) => {
  if (!secret) return false;
  const v = headers.get('x-telegram-bot-api-secret-token');
  if (!v) return false;
  // Compare digests so the comparison is constant time whatever the lengths.
  const h = (x: string) => createHash('sha256').update(x, 'utf8').digest();
  return bytesEqual(h(v), h(secret));
};

/** Calendly: `Calendly-Webhook-Signature: t=<s>,v1=<hex>` over `<t>.<raw body>` with the signing key. */
export const calendlySignatureVerifier: WebhookVerifier = ({ rawBody, headers, secret, now }) => {
  if (!secret) return false;
  const v = headers.get('calendly-webhook-signature');
  if (!v) return false;
  const { t, v1 } = parseTimestampedHeader(v);
  if (!t || !/^\d{1,12}$/.test(t) || v1.length === 0) return false;
  if (!fresh(Number(t), now, WEBHOOK_TOLERANCE_SECONDS['calendly-signature'])) return false;
  return anyHexMatches(v1, hmacHex(secret, concat(t, '.', rawBody)));
};

/**
 * Retell AI: `X-Retell-Signature: v=<ms>,d=<hex>` where the digest is HMAC-SHA256 over
 * `<raw body><ms>` keyed with the Retell API key (the endpoint secret); the timestamp is in milliseconds.
 */
export const retellSignatureVerifier: WebhookVerifier = ({ rawBody, headers, secret, now }) => {
  if (!secret) return false;
  const v = headers.get('x-retell-signature')?.trim();
  if (!v) return false;
  const m = /^v=(\d{1,15}),d=([0-9a-fA-F]{64})$/.exec(v);
  if (!m) return false;
  const [, ms, digest] = m as unknown as [string, string, string];
  if (!fresh(Number(ms) / 1000, now, WEBHOOK_TOLERANCE_SECONDS['retell-signature'])) return false;
  return anyHexMatches([digest], hmacHex(secret, concat(rawBody, ms)));
};

/**
 * Svix / Standard Webhooks (Resend, Clerk and others): `svix-id`, `svix-timestamp` (seconds) and
 * `svix-signature: v1,<base64> …` over `<id>.<timestamp>.<raw body>`; the key is the base64 part of
 * the `whsec_<base64>` secret. The unbranded `webhook-*` headers are accepted too (same scheme).
 */
export const svixVerifier: WebhookVerifier = ({ rawBody, headers, secret, now }) => {
  if (!secret) return false;
  const id = headers.get('svix-id') ?? headers.get('webhook-id');
  const ts = headers.get('svix-timestamp') ?? headers.get('webhook-timestamp');
  const sig = headers.get('svix-signature') ?? headers.get('webhook-signature');
  if (!id || !ts || !sig || !/^\d{1,12}$/.test(ts)) return false;
  if (!fresh(Number(ts), now, WEBHOOK_TOLERANCE_SECONDS.svix)) return false;
  const b64 = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return false;
  const key = Buffer.from(b64, 'base64');
  if (key.length === 0) return false;
  const expected = hmacHex(key, concat(id, '.', ts, '.', rawBody));
  let ok = false;
  for (const part of sig.split(' ')) {
    const [version, value] = part.split(',', 2);
    if (version !== 'v1' || !value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) continue;
    if (bytesEqual(Buffer.from(value, 'base64'), expected)) ok = true;
  }
  return ok;
};

/** Every core verifier, keyed by its `WEBHOOK_VERIFIERS` name. */
export const CORE_WEBHOOK_VERIFIERS: Record<WebhookVerifierName, WebhookVerifier> = {
  'hmac-sha256': hmacSha256Verifier,
  'hub-signature-256': hubSignature256Verifier,
  'stripe-signature': stripeSignatureVerifier,
  'telegram-secret-token': telegramSecretTokenVerifier,
  'calendly-signature': calendlySignatureVerifier,
  'retell-signature': retellSignatureVerifier,
  svix: svixVerifier,
};

export class WebhookRegistry {
  private readonly verifiers = new Map<string, WebhookVerifier>();
  private readonly endpoints = new Map<string, WebhookEndpoint>();

  registerVerifier(name: string, fn: WebhookVerifier): void {
    if (this.verifiers.has(name)) throw new Error(`webhook verifier "${name}" is already registered`);
    this.verifiers.set(name, fn);
  }

  hasVerifier(name: string): boolean {
    return this.verifiers.has(name);
  }

  registerEndpoint(ep: WebhookEndpoint): void {
    if (!SLUG_RE.test(ep.slug)) throw new Error(`invalid webhook slug "${ep.slug}"`);
    if (!this.verifiers.has(ep.verify)) throw new Error(`unknown webhook verifier "${ep.verify}"`);
    if (this.endpoints.has(ep.slug)) throw new Error(`webhook endpoint "${ep.slug}" is already registered`);
    this.endpoints.set(ep.slug, ep);
  }

  unregisterEndpoint(slug: string): void {
    this.endpoints.delete(slug);
  }

  endpoint(slug: string): WebhookEndpoint | null {
    return this.endpoints.get(slug) ?? null;
  }

  /**
   * GET handshake (Meta: `hub.mode=subscribe`, `hub.verify_token`, `hub.challenge`): true only when
   * the endpoint uses a challenge scheme, its signing secret is configured in this workspace (which
   * also means its tool is active) and `token` equals the stored verify token, compared in
   * constant time over SHA-256 digests. Any throw counts as a failure.
   */
  async verifyChallenge(tx: Tx, workspaceId: string, slug: string, token: string | null | undefined): Promise<boolean> {
    const ep = this.endpoints.get(slug);
    if (!ep || !CHALLENGE_VERIFIERS.has(ep.verify)) return false;
    if (typeof token !== 'string' || token.length === 0 || token.length > 512) return false;
    try {
      if ((await ep.secret(tx, workspaceId)) === null) return false;
      const want = ep.verifyToken
        ? await ep.verifyToken(tx, workspaceId)
        : ep.toolId
          ? await getCredential(tx, verifyTokenCredential(ep.toolId, slug))
          : null;
      if (!want) return false;
      return bytesEqual(sha256(token), sha256(want));
    } catch {
      return false;
    }
  }

  /** Runs the endpoint's verifier; any throw counts as a failed verification. */
  async verifyWebhook(
    tx: Tx,
    workspaceId: string,
    slug: string,
    rawBody: Uint8Array,
    headers: Headers,
    now?: Date,
  ): Promise<boolean> {
    const ep = this.endpoints.get(slug);
    if (!ep) return false;
    const fn = this.verifiers.get(ep.verify);
    if (!fn) return false;
    try {
      const secret = await ep.secret(tx, workspaceId);
      return (await fn({ rawBody, headers, secret, ...(now ? { now } : {}) })) === true;
    } catch {
      return false;
    }
  }
}

/** A registry with every core verifier (one per `WEBHOOK_VERIFIERS` name) and no endpoints. */
export function createWebhookRegistry(): WebhookRegistry {
  const r = new WebhookRegistry();
  for (const name of WEBHOOK_VERIFIERS) r.registerVerifier(name, CORE_WEBHOOK_VERIFIERS[name]);
  return r;
}

/** Provider event id header when present, else sha256 of the raw body. */
export function dedupeKey(rawBody: Uint8Array, headers: Headers): string {
  for (const h of EVENT_ID_HEADERS) {
    const v = headers.get(h)?.trim();
    if (v && v.length <= 200) return `id:${v}`;
  }
  return `sha256:${createHash('sha256').update(rawBody).digest('hex')}`;
}

/** Headers never written to a receipt. */
const DROPPED_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization', 'x-api-key', 'set-cookie', 'x-telegram-bot-api-secret-token']);
/** Any header whose name says it carries a secret (Telegram's secret token, a vendor's shared key). */
const SENSITIVE_HEADER_RE = /secret|token|password|api-key|apikey|auth/i;

/** Whether a receipt may keep this header (signature headers stay: they are per-body, not a shared secret). */
export function storableHeader(name: string): boolean {
  const key = name.toLowerCase();
  return !DROPPED_HEADERS.has(key) && !SENSITIVE_HEADER_RE.test(key);
}

function storedHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (storableHeader(key)) out[key.toLowerCase()] = value.slice(0, 2000);
  });
  return out;
}

/**
 * Stores the receipt (unique per workspace, slug and dedupe key) and, only when it is new,
 * enqueues `webhookDispatch` in the same transaction.
 */
export async function storeReceipt(
  tx: Tx,
  enqueue: EnqueueInTx,
  i: { workspaceId: string; slug: string; rawBody: Uint8Array; headers: Headers },
): Promise<{ receiptId: string | null; duplicate: boolean }> {
  const key = dedupeKey(i.rawBody, i.headers);
  const t = schema.webhookReceipt;
  const [row] = await tx
    .insert(t)
    .values({
      workspaceId: i.workspaceId,
      slug: i.slug,
      dedupeKey: key,
      headers: storedHeaders(i.headers),
      body: Buffer.from(i.rawBody),
      status: 'stored',
    })
    .onConflictDoNothing({ target: [t.workspaceId, t.slug, t.dedupeKey] })
    .returning({ id: t.id });
  if (!row) return { receiptId: null, duplicate: true };
  await enqueue(tx, QUEUES.webhookDispatch, { workspaceId: i.workspaceId, receiptId: row.id, slug: i.slug });
  return { receiptId: row.id, duplicate: false };
}

export const MAX_WEBHOOK_BYTES = 1024 * 1024;

export function assertBodySize(n: number): void {
  if (n > MAX_WEBHOOK_BYTES) throw new ZtrError('invalid_input', 'webhook body is too large');
}
