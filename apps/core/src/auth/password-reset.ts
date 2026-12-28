// A new password for an owner who forgot theirs. The one-time link is made on the server only (`ztr reset-password`);
// core has no route, action or tool that makes one, it only takes the token of a link that exists.
import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { APIError } from 'better-auth/api';
import { z } from 'zod';
import { ZtrError } from '@ztr/sdk';
import { schema, type Db } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { matchOneTimeToken, removeOneTimeToken, writeOneTimeToken, type BootstrapDeps } from './bootstrap.js';

/** File in `ZTR_DATA_DIR` holding the hash of the reset token, its expiry and the owner it is for; never the token. */
export const RESET_TOKEN_FILE = 'reset-token';

/** How long a reset link works. */
export const RESET_TOKEN_HOURS = 1;

/** Serialises uses of a link across connections (any constant; scoped to the transaction). */
const RESET_LOCK_KEY = 0x67746d02;

const owners = (db: Pick<Db, 'select'>, userId?: string) =>
  db
    .select({ userId: schema.user.id, email: schema.user.email, workspaceId: schema.member.organizationId })
    .from(schema.member)
    .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
    .where(and(eq(schema.member.role, 'owner'), userId === undefined ? undefined : eq(schema.member.userId, userId)))
    .orderBy(asc(schema.member.createdAt))
    .limit(1);

/**
 * Makes a one-time token, valid for an hour, with which the (first) owner chooses a new password. It replaces any
 * earlier one. Null when nobody has claimed the instance. The caller shows the token once; it is never logged.
 */
export async function createResetToken(deps: BootstrapDeps): Promise<{ token: string; expiresAt: Date; email: string } | null> {
  const [owner] = await owners(deps.db);
  if (!owner) return null;
  return { ...(await writeOneTimeToken(deps, RESET_TOKEN_FILE, RESET_TOKEN_HOURS, owner.userId)), email: owner.email };
}

const resetInput = z.object({ token: z.string().min(1).max(512), password: z.string().min(8).max(128) });
export type ResetInput = z.input<typeof resetInput>;

/** Far longer than a sign-in takes from reading the password hash to making the session. */
const SIGN_IN_MS = 10 * 60_000;

/** What the check below needs of Better Auth's hook context. */
interface SignInContext {
  path?: string;
  body?: unknown;
  context: { password: { verify(v: { hash: string; password: string }): Promise<boolean> } };
}

/**
 * Runs right after a session was stored. A sign-in reads the password hash first and makes its session later, so
 * one with the old password could outlast a reset in between. When the password changed a short while ago, the one
 * typed is compared with the current hash; if it is not that, the session goes and the sign-in fails.
 * `for share` waits for a reset that is not committed yet: `resetPassword` changes the account before it deletes
 * the sessions, so a session it did not see is always checked against the new hash here.
 */
export async function endOutdatedSignIn(db: Db, created: { id: string; userId: string }, ctx: SignInContext | null | undefined): Promise<void> {
  if (ctx?.path !== '/sign-in/email') return;
  const { account, session } = schema;
  const [now] = await db
    .select({ hash: account.password, updatedAt: account.updatedAt })
    .from(account)
    .where(and(eq(account.userId, created.userId), eq(account.providerId, 'credential')))
    .for('share');
  if (now && now.updatedAt.getTime() < Date.now() - SIGN_IN_MS) return;
  const password = (ctx.body as { password?: unknown } | undefined)?.password;
  if (now?.hash && typeof password === 'string' && (await ctx.context.password.verify({ hash: now.hash, password }))) return;
  await db.delete(session).where(eq(session.id, created.id));
  // Better Auth's own answer to a wrong password.
  throw new APIError('UNAUTHORIZED', { message: 'Invalid email or password', code: 'INVALID_EMAIL_OR_PASSWORD' });
}

/** One answer for every token that does not work, so it tells nobody whether a link exists. */
const refused = () => new ZtrError('forbidden', 'Invalid reset link');

/**
 * `POST /api/v1/system/reset-password`. In one transaction it sets the owner's password, ends all of their
 * sessions and writes an audit event. Assistants the owner allowed stay connected: they never held the
 * password, and each can be disconnected in Settings. A token that is wrong, expired, replaced or used: 403.
 */
export async function resetPassword(deps: BootstrapDeps, input: ResetInput): Promise<{ email: string }> {
  const parsed = resetInput.safeParse(input);
  if (!parsed.success) {
    // Never echo the input: it carries the token and the password.
    const fields = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? '?')))];
    throw new ZtrError('invalid_input', 'Invalid password reset', { fields });
  }
  const { token, password } = parsed.data;
  // Before the hash, which is slow on purpose. Checked again under the lock below.
  if (!(await matchOneTimeToken(deps, RESET_TOKEN_FILE, token))) throw refused();
  const passwordHash = await (await deps.auth.$context).password.hash(password);

  return await deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${RESET_LOCK_KEY})`);
    const link = await matchOneTimeToken(deps, RESET_TOKEN_FILE, token);
    const [owner] = link?.userId ? await owners(tx, link.userId) : [];
    if (!owner) throw refused();
    const { userId, workspaceId, email } = owner;
    const { account, session } = schema;

    // The account before the sessions: `endOutdatedSignIn` counts on this order.
    const changed = await tx
      .update(account)
      .set({ password: passwordHash })
      .where(and(eq(account.userId, userId), eq(account.providerId, 'credential')))
      .returning({ id: account.id });
    if (changed.length === 0) {
      const now = new Date();
      await tx.insert(account).values({ id: randomUUID(), accountId: userId, providerId: 'credential', userId, password: passwordHash, createdAt: now, updatedAt: now });
    }
    const ended = await tx.delete(session).where(eq(session.userId, userId)).returning({ id: session.id });
    // event and outbox are under forced RLS.
    await tx.execute(sql`select set_config('app.workspace_id', ${workspaceId}, true)`);
    await emitEvent(tx, workspaceId, {
      type: 'owner.password_reset',
      actor: `user:${userId}`,
      entityType: 'user',
      entityId: userId,
      payload: { sessionsEnded: ended.length },
    });
    // Before the commit: a link whose file cannot be removed changes nothing, so none works twice.
    await removeOneTimeToken(deps, RESET_TOKEN_FILE);
    return { email };
  });
}
