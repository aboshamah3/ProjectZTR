// Outbound transport contract, capability `message.send@1`.
//
// Only `dispatch/send.ts` (and its reconciliation in `reconcile.ts`, which only looks up) may
// touch a transport: every outbound message passes the policy gate and the two-phase send there.
import { ZtrError, type ErrorCode } from '@ztr/sdk';
import type { schema } from '@ztr/db';

/** Capability name a provider registers its transport under. */
export const MESSAGE_SEND_CAPABILITY = 'message.send@1' as const;

export type ChannelAccount = typeof schema.channelAccount.$inferSelect;

export interface TransportSendInput {
  account: ChannelAccount;
  to: string;
  subject: string;
  text: string;
  html?: string;
  headers: Record<string, string>;
  /** Deterministic RFC 5322 Message-ID, `<dispatchId@domain>`. */
  messageId: string;
}

/**
 * A mail to an owner about their own workspace. `to` is only a claim: the transport reads the workspace's owners
 * itself and mails the sign-in address it found, or refuses (`not_owner_address`).
 */
export interface OwnerSendInput {
  account: ChannelAccount;
  to: string;
  subject: string;
  text: string;
  messageId: string;
}

export interface Transport {
  /** Throws `ZtrError` with a provider error code (`throttled`, `unavailable`, `outcome_unknown`, …). */
  send(i: TransportSendInput): Promise<{ providerRef: string }>;
  /** Mailboxes only: owner mail, called by `sendOwnerMail` (dispatch/send.ts). `send` has no way to skip its contact check. */
  sendToOwner?(i: OwnerSendInput): Promise<{ providerRef: string }>;
  /** Optional lookup used by reconciliation after an unknown outcome. */
  findByMessageId?(account: ChannelAccount, messageId: string): Promise<{ found: boolean; providerRef?: string }>;
}

/**
 * Picks the transport for an account (SMTP, Gmail, Microsoft Graph). The app wires `emailToolTransports` (email/tool.ts): the same core transports,
 * registered under the `email` tool's provider ids and usable only while that tool is
 * installed and not paused. `transportByKind` is the plain map (tests).
 */
export type TransportResolver = (account: ChannelAccount) => Transport | Promise<Transport>;

/**
 * `details.reason` of a send error that means nothing is set up to send from this mailbox (no
 * transport, no connection settings). Unlike a server outage it never clears by waiting, so the
 * dispatch fails at once instead of retrying.
 */
export const NOT_CONFIGURED = 'not_configured' as const;

/** A send error for a mailbox that cannot send at all: code `unavailable`, reason `not_configured`. */
export function notConfigured(message: string): ZtrError {
  return new ZtrError('unavailable', message, { reason: NOT_CONFIGURED });
}

/** Default resolver when no provider is wired: nothing can be sent. */
export const noTransport: TransportResolver = () => {
  throw notConfigured(`no ${MESSAGE_SEND_CAPABILITY} transport is configured`);
};

/**
 * Resolver that picks the transport by `channel_account.kind` (SMTP for `smtp_imap`, the Gmail
 * API for `gmail`, Microsoft Graph for `microsoft`). A kind with no transport throws `not_configured`.
 */
export function transportByKind(map: Partial<Record<ChannelAccount['kind'], Transport>>): TransportResolver {
  return (account) => {
    const t = map[account.kind];
    if (!t) throw notConfigured(`no ${MESSAGE_SEND_CAPABILITY} transport is configured for ${account.kind} mailboxes`);
    return t;
  };
}

/** `<dispatchId@domain>`, the domain taken from the sending address. */
export function messageIdFor(dispatchId: string, accountAddress: string): string {
  const at = accountAddress.lastIndexOf('@');
  const domain = at >= 0 && at < accountAddress.length - 1 ? accountAddress.slice(at + 1) : 'localhost';
  return `<${dispatchId}@${domain.toLowerCase()}>`;
}

/** Provider name stored on the dispatch and bound into its approval. */
export function providerFor(account: Pick<ChannelAccount, 'kind'>): string {
  return account.kind;
}

/** Errors that mean no bytes were accepted and a later attempt is safe. */
const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['throttled', 'unavailable']);

export type SendFailure =
  | { kind: 'retryable'; code: ErrorCode; message: string }
  | { kind: 'rejected'; code: ErrorCode; message: string }
  | { kind: 'not_configured'; code: ErrorCode; message: string }
  | { kind: 'unknown'; message: string };

function isNotConfigured(err: ZtrError): boolean {
  return (err.details as { reason?: unknown } | undefined)?.reason === NOT_CONFIGURED;
}

/** Classifies a transport failure. Anything that is not a known provider code is an unknown outcome. */
export function classifySendError(err: unknown): SendFailure {
  if (err instanceof ZtrError) {
    if (isNotConfigured(err)) return { kind: 'not_configured', code: err.code, message: err.message };
    if (RETRYABLE.has(err.code)) return { kind: 'retryable', code: err.code, message: err.message };
    if (err.code === 'outcome_unknown') return { kind: 'unknown', message: err.message };
    return { kind: 'rejected', code: err.code, message: err.message };
  }
  return { kind: 'unknown', message: err instanceof Error ? err.message : String(err) };
}

/**
 * True when a failed paid send certainly cost nothing: the vendor refused it, or it never left. An unknown
 * outcome may have been billed, and so may a partial result and an `unavailable` that carries an HTTP status
 * (the vendor took the request and then failed): those are not free.
 */
export function provesNotCharged(err: unknown): boolean {
  const f = classifySendError(err);
  if (f.kind === 'unknown' || f.code === 'partial') return false;
  const status = ((err as ZtrError).details as { status?: unknown } | undefined)?.status;
  return !(f.kind === 'retryable' && f.code === 'unavailable' && typeof status === 'number');
}
