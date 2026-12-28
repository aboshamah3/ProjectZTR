import type { Context } from 'hono';
import { ZtrError } from '@ztr/sdk';
import { redact } from '../credentials/redact.js';

export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

/** Ours, though no ZtrError carries it: mcp/format.ts knows it by this constant. */
export const STOPPED =
  'This was stopped before it was finished, most likely because it took too long. Check what is there before you try again.';

/**
 * A query refused because the database had closed its connection: pg refuses it unsent, or answers
 * it with the idle limit's code (25P03). drizzle carries either one as the `cause`.
 */
function onDeadConnection(err: unknown): boolean {
  for (let e = err; e instanceof Error; e = e.cause) {
    if ((e as { code?: unknown }).code === '25P03' || /^Client .* is not queryable$/.test(e.message)) return true;
  }
  return false;
}

/** Maps any thrown value to the public error body. Unknown errors reveal nothing. */
export function toErrorResponse(err: unknown): { status: number; body: ErrorBody } {
  if (err instanceof ZtrError) {
    return { status: err.httpStatus, body: err.toBody() };
  }
  // Not "nothing happened": the handler may have called a provider or saved on another connection.
  if (onDeadConnection(err)) return { status: 503, body: { error: { code: 'unavailable', message: STOPPED } } };
  return { status: 500, body: { error: { code: 'unavailable', message: 'Internal error' } } };
}

/** One line without known secrets: the message of a ZtrError may quote what a vendor answered. */
const reasonOf = (err: ZtrError): string => String(redact(err.message)).replace(/\s+/g, ' ');

export function onError(err: Error, c: Context): Response {
  const { status, body } = toErrorResponse(err);
  // An unknown error leaves only its class name: nobody can say what its message holds.
  if (status >= 500) console.error('[core] unhandled error', err instanceof ZtrError ? `${err.code}: ${reasonOf(err)}` : err.name);
  return c.json(body, status as 400);
}

export function notFound(c: Context): Response {
  return c.json({ error: { code: 'not_found', message: 'Not found' } }, 404);
}
