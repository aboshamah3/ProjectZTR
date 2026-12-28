/**
 * One place that turns a thrown value into a sentence a person can read. Core's own messages are
 * written for people and pass through; transport text (`HTTP 500`, "could not reach …", a body
 * that is not JSON), bare error codes and raw permission strings (`missing permission for
 * "people.export"`) never reach the screen: they become the caller's fallback or a plain sentence.
 */

/** What a person sees when the server refuses an action for their role. */
export const PERMISSION_TEXT = "You don't have permission to do this.";

/** What a person sees when their session ended. */
export const SIGNED_OUT_TEXT = 'Your session has ended. Sign in again.';

/** The generic fallback when the caller names none. */
export const GENERIC_TEXT = 'Something went wrong. Try again.';

const TRANSPORT = [/^HTTP \d{3}\b/i, /could not reach/i, /response is not JSON/i, /failed to fetch/i, /networkerror/i, /load failed/i];
const PERMISSION = /missing permission|permission denied|not permitted|insufficient (scope|permission)/i;
/** A bare code or identifier (`forbidden`, `people.export`, `policy:manage`): no spaces. */
const BARE = /^[\w.:/-]+$/;

function codeOf(e: unknown): string | null {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : null;
}

/** Plain text of a failed action; `fallback` when the error carries nothing a person can use. */
export function plainError(e: unknown, fallback: string = GENERIC_TEXT): string {
  const message = e instanceof Error ? e.message.trim() : typeof e === 'string' ? e.trim() : '';
  const code = codeOf(e);
  if (PERMISSION.test(message)) return PERMISSION_TEXT;
  if (code === 'forbidden' && (message === '' || BARE.test(message))) return PERMISSION_TEXT;
  if (code === 'unauthenticated') return SIGNED_OUT_TEXT;
  if (message === '' || BARE.test(message) || TRANSPORT.some((r) => r.test(message))) return fallback;
  return message;
}

/** True when the error is a refusal for the signed-in user's role. */
export function isPermissionError(e: unknown): boolean {
  return plainError(e, '') === PERMISSION_TEXT;
}

/** While core restarts, ask again this often, this many times: about a minute. */
export const RESTART_RETRY_MS = 5_000;
export const RESTART_RETRIES = 12;

/** A status on transport text that a proxy does not answer with while core is away. */
const OTHER_STATUS = /^HTTP (?!2|502|503)\d{3}\b/;

/**
 * Core has no answer of its own: it restarts, which it also does by itself during many updates (to free
 * memory). No connection, a 502 or 503 page, a success that is not JSON, or core saying when to try
 * again. A sentence of core without that is an answer, also with status 503.
 */
export function isRestarting(e: unknown): boolean {
  const code = codeOf(e);
  if (code !== 'unavailable' && code !== 'outcome_unknown') return false;
  if (typeof (e as { details?: { retryAfterMs?: unknown } | null }).details?.retryAfterMs === 'number') return true;
  return plainError(e, '') === '' && !(e instanceof Error && OTHER_STATUS.test(e.message));
}
