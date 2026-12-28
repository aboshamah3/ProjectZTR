// The channel contract of notifications. A channel delivers one message to one destination and
// answers `sent` or `uncertain` (the request went out and no answer came back: not retried). Any other outcome is
// thrown as an error whose message never carries a credential value or a provider's reply text.
import type { Db } from '@ztr/db';
import type { schema } from '@ztr/db';
import type { TransportResolver } from '../dispatch/transport.js';
import type { Lookup } from '../tools/fetch.js';
import type { PinnedTransport } from '../tools/egress.js';

export type Destination = Pick<typeof schema.notificationDestination.$inferSelect, 'id' | 'workspaceId' | 'channel' | 'address' | 'secretRef'>;

export interface NotifyMessage {
  /** The delivery id (the email channel's Message-ID). */
  id: string;
  title: string;
  body: string;
  category: string;
  at: Date;
}

export interface ChannelDeps {
  db: Db;
  /** Telegram Bot API calls (tests stub it). */
  fetch?: typeof fetch;
  /** Bot API base URL (default https://api.telegram.org). */
  telegramApi?: string;
  /** Mail transports by mailbox kind (the app's `message.send@1` resolver). */
  transport?: TransportResolver;
  /** Webhook DNS lookup and pinned transport (tests stub them). */
  lookup?: Lookup;
  webhookTransport?: PinnedTransport;
  /** Whole-request timeout (default 15 s). */
  timeoutMs?: number;
}

/** `deliver`, not `send`: a channel is not a mail transport (only `dispatch/send.ts` calls a transport's `send`). */
export interface Channel {
  deliver(dest: Destination, msg: NotifyMessage, deps: ChannelDeps): Promise<'sent' | 'uncertain'>;
}

export const SEND_TIMEOUT_MS = 15_000;

/** A definite failure: nothing was accepted, a later attempt is safe. The message is ours, never upstream text. */
export class DeliveryError extends Error {}

/** True for the error a fetch throws when its AbortSignal fired. */
export function isAbort(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}
