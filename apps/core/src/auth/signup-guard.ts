// Closed registration: the instance owner is created by the token-protected claim
// (`bootstrap.ts`, server-side, never through Better Auth's sign-up route). After that a person
// can register only with a pending, unexpired invitation for their email address.
import { and, eq, gt, sql } from 'drizzle-orm';
import { APIError } from 'better-auth/api';
import { schema, type Db } from '@ztr/db';

export const SIGN_UP_PATH = '/sign-up/email';

/** True when a pending, unexpired invitation exists for `email` (case-insensitive). */
export async function hasPendingInvitation(db: Db, email: string, now = new Date()): Promise<boolean> {
  const t = schema.invitation;
  const [row] = await db
    .select({ id: t.id })
    .from(t)
    .where(and(eq(sql`lower(${t.email})`, email.trim().toLowerCase()), eq(t.status, 'pending'), gt(t.expiresAt, now)))
    .limit(1);
  return row !== undefined;
}

/** `hooks.before` step for `/sign-up/email`: refuses unless the email holds an invitation. */
export async function guardSignUp(db: Db, ctx: { path: string; body?: unknown }): Promise<void> {
  if (ctx.path !== SIGN_UP_PATH) return;
  const body = (ctx.body ?? {}) as Record<string, unknown>;
  const email = typeof body.email === 'string' ? body.email : '';
  if (!email || !(await hasPendingInvitation(db, email))) {
    throw new APIError('FORBIDDEN', { message: 'Registration is by invitation only' });
  }
}
