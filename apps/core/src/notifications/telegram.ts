// Telegram notifications: the owner's own bot, separate from the customer-facing Telegram tool.
// The bot token lives in the credential `notify.telegram` (never `tool.telegram.bot`). Pairing: the owner sends
// `/start <code>` to the bot from a private chat; `completeTelegramPairing` finds it with `getUpdates` (no webhook),
// stores that chat and marks the destination verified. The code is stored hashed and is valid 10 minutes.
import { eq } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, withWorkspace, type Tx } from '@ztr/db';
import { getCredential } from '../credentials/broker.js';
import { DeliveryError, isAbort, SEND_TIMEOUT_MS, type Channel, type ChannelDeps } from './channel.js';
import { codeMatches, getDestination, hashCode, newPairingCode, pendingCode, setPendingCode } from './store.js';

export const TELEGRAM_CREDENTIAL = 'notify.telegram';
export const PAIRING_TTL_MS = 10 * 60_000;
const DEFAULT_API = 'https://api.telegram.org';

export type TelegramDeps = Pick<ChannelDeps, 'fetch' | 'telegramApi' | 'timeoutMs'>;

/** One Bot API call. Errors never carry the token (it is part of the URL). */
async function botCall(deps: TelegramDeps, token: string, method: string, body: object): Promise<{ result: unknown } | 'timeout'> {
  const doFetch = deps.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await doFetch(`${deps.telegramApi ?? DEFAULT_API}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(deps.timeoutMs ?? SEND_TIMEOUT_MS),
    });
  } catch (err) {
    if (isAbort(err)) return 'timeout';
    throw new DeliveryError(`Telegram ${method}: the request failed`);
  }
  let json: { ok?: unknown; result?: unknown } = {};
  try {
    json = (await res.json()) as typeof json;
  } catch {
    // not JSON
  }
  if (!res.ok || json.ok !== true) {
    throw new DeliveryError(res.status === 401 || res.status === 404 ? `Telegram ${method}: the bot token was refused` : `Telegram ${method}: HTTP ${res.status}`);
  }
  return { result: json.result };
}

async function token(tx: Tx): Promise<string> {
  const t = await getCredential(tx, TELEGRAM_CREDENTIAL);
  if (!t) throw new ZtrError('invalid_input', `save the bot token first (credential ${TELEGRAM_CREDENTIAL}; pass botToken to notifications.destinations.add)`);
  return t;
}

async function requireTelegramDest(tx: Tx, id: string) {
  const d = await getDestination(tx, id, true);
  if (!d || d.channel !== 'telegram') throw new ZtrError('not_found', 'no Telegram notification destination with that id');
  return d;
}

/** Checks the bot token (`getMe`) and stores a new pairing code's hash. Returns the code to send once. */
export async function startTelegramPairing(
  tx: Tx,
  deps: TelegramDeps,
  destinationId: string,
  now: Date,
): Promise<{ code: string; botUsername: string; say: string; expiresAt: string }> {
  await requireTelegramDest(tx, destinationId);
  const me = await botCall(deps, await token(tx), 'getMe', {}).catch((err: unknown) => {
    throw new ZtrError('invalid_input', err instanceof Error ? err.message : 'Telegram getMe failed');
  });
  if (me === 'timeout') throw new ZtrError('unavailable', 'Telegram did not answer in time');
  const username = (me.result as { username?: unknown } | null)?.username;
  const botUsername = typeof username === 'string' ? username : '';
  const code = newPairingCode();
  const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS).toISOString();
  await setPendingCode(tx, destinationId, { codeHash: hashCode(destinationId, code), expiresAt, tries: 0 });
  return { code, botUsername, say: `/start ${code}`, expiresAt };
}

interface Update {
  message?: { chat?: { id?: unknown; type?: unknown }; text?: unknown };
}

/**
 * Accepts the pairing when the code matches the stored hash, has not expired, and a private chat sent
 * `/start <code>` (or the code alone) to the bot. Stores that chat id and sets `verified_at`.
 */
export async function completeTelegramPairing(tx: Tx, deps: TelegramDeps, destinationId: string, code: string, now: Date): Promise<{ verified: true }> {
  const d = await requireTelegramDest(tx, destinationId);
  const pending = pendingCode(d);
  if (!pending) throw new ZtrError('invalid_input', 'no pairing is waiting; call notifications.telegram.pair without a code first');
  if (new Date(pending.expiresAt).getTime() <= now.getTime()) throw new ZtrError('invalid_input', 'the pairing code expired; ask for a new one');
  if (!codeMatches(destinationId, code, pending)) throw new ZtrError('invalid_input', 'that is not the pairing code');
  const want = code.trim().toUpperCase();
  const r = await botCall(deps, await token(tx), 'getUpdates', { allowed_updates: ['message'], limit: 100 }).catch((err: unknown) => {
    throw new ZtrError('unavailable', err instanceof Error ? err.message : 'Telegram getUpdates failed');
  });
  if (r === 'timeout') throw new ZtrError('unavailable', 'Telegram did not answer in time');
  const updates = Array.isArray(r.result) ? (r.result as Update[]) : [];
  const hit = updates.find((u) => {
    const text = typeof u.message?.text === 'string' ? u.message.text.trim() : '';
    const said = text.replace(/^\/start(@\w+)?\s*/i, '').trim().toUpperCase();
    return u.message?.chat?.type === 'private' && said === want && (typeof u.message.chat.id === 'number' || typeof u.message.chat.id === 'string');
  });
  if (!hit) throw new ZtrError('invalid_input', `no private chat has sent "/start ${want}" to the bot yet`);
  await tx
    .update(schema.notificationDestination)
    .set({ address: { chatId: hit.message!.chat!.id }, verify: null, verifiedAt: now, pausedAt: null, failures: 0, updatedAt: now })
    .where(eq(schema.notificationDestination.id, destinationId));
  return { verified: true };
}

export const telegramChannel: Channel = {
  async deliver(dest, msg, deps) {
    const chatId = (dest.address as { chatId?: unknown } | null)?.chatId;
    if (chatId === undefined || chatId === null) throw new DeliveryError('the Telegram destination is not paired');
    const t = await withWorkspace(deps.db, dest.workspaceId, (tx) => getCredential(tx, TELEGRAM_CREDENTIAL));
    if (!t) throw new DeliveryError(`the bot token (${TELEGRAM_CREDENTIAL}) is missing`);
    const r = await botCall(deps, t, 'sendMessage', { chat_id: chatId, text: `${msg.title}\n\n${msg.body}`, disable_web_page_preview: true });
    return r === 'timeout' ? 'uncertain' : 'sent';
  },
};
