// Server-side authority for workspace API key metadata.
//
// Better Auth's `/api-key/create` and `/api-key/update` accept any client `metadata`, and
// principals are built from it (`role`, `operator`). This hook makes the server the only
// author of those fields: the caller's own membership decides them, never the request.
import { and, eq } from 'drizzle-orm';
import { APIError, createAuthMiddleware, getSessionFromCtx, type AuthMiddleware } from 'better-auth/api';
import { schema, type Db } from '@ztr/db';
import type { RoleName } from './roles.js';
import { guardSignUp } from './signup-guard.js';

const ROLES: readonly RoleName[] = ['member', 'admin', 'owner'];
const GUARDED_PATHS = new Set(['/api-key/create', '/api-key/update']);

/** The metadata a workspace key carries; written only by `apiKeyMetadataFor`. */
export interface ApiKeyMetadata {
  role: RoleName;
  operator: boolean;
  /** The user whose current membership caps the key (see `principal.ts`). */
  createdBy: string;
  /** The terminal's key (`pairing.ts`): capped in `principal.ts`, whatever the fields above say. */
  paired?: true;
}

export function asRole(v: unknown): RoleName | null {
  return typeof v === 'string' && (ROLES as readonly string[]).includes(v) ? (v as RoleName) : null;
}

/** Rank of a role: member < admin < owner. */
export function roleRank(role: RoleName): number {
  return ROLES.indexOf(role);
}

/** The lower of two roles. */
export function lowerRole(a: RoleName, b: RoleName): RoleName {
  return roleRank(a) <= roleRank(b) ? a : b;
}

export async function memberRole(db: Db, userId: string, organizationId: string): Promise<RoleName | null> {
  const [row] = await db
    .select({ role: schema.member.role })
    .from(schema.member)
    .where(and(eq(schema.member.userId, userId), eq(schema.member.organizationId, organizationId)))
    .limit(1);
  return row ? asRole(row.role) : null;
}

/**
 * Metadata for a key that `userId` creates or updates in `organizationId`. `role` is the
 * caller's current role, or a lower role the request asks for (a narrower key); a request
 * for a higher role is refused. `operator` is true only when asked for and the caller is
 * the owner; a non-owner asking for it is refused. `paired` only narrows a key, so anyone may ask
 * for it; such a key is never an operator. Any other client field is dropped.
 */
export function apiKeyMetadataFor(
  callerRole: RoleName | null,
  userId: string,
  requested: unknown,
): ApiKeyMetadata {
  if (!callerRole) throw new APIError('FORBIDDEN', { message: 'Not a member of this workspace' });
  const req = typeof requested === 'object' && requested !== null ? (requested as Record<string, unknown>) : {};
  let role = callerRole;
  if (req.role !== undefined) {
    const asked = asRole(req.role);
    if (!asked) throw new APIError('BAD_REQUEST', { message: 'Unknown key role' });
    if (roleRank(asked) > roleRank(callerRole)) {
      throw new APIError('FORBIDDEN', { message: 'A key cannot hold a higher role than its creator' });
    }
    role = asked;
  }
  const wantsOperator = req.operator === true;
  if (req.paired !== undefined) {
    if (wantsOperator) throw new APIError('FORBIDDEN', { message: 'The key of a terminal cannot be an operator key' });
    return { role: 'member', operator: false, createdBy: userId, paired: true };
  }
  if (wantsOperator && (callerRole !== 'owner' || role !== 'owner')) {
    throw new APIError('FORBIDDEN', { message: 'Only the workspace owner may create an operator key' });
  }
  return { role, operator: wantsOperator, createdBy: userId };
}

type HookCtx = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/** Better Auth `hooks.before`: closed registration (`signup-guard.ts`), then key metadata.
 * The type is written out: the one TypeScript would work out names a file inside a package of Better Auth, and
 * whether it can name it depends on how the packages were installed (error TS2742). */
export function apiKeyGuard(db: Db): AuthMiddleware {
  return createAuthMiddleware(async (ctx) => {
    await guardSignUp(db, ctx);
    return apiKeyMetadataStep(db, ctx);
  });
}

/** Sets workspace key metadata server-side on `/api-key/create` and `/api-key/update`. */
async function apiKeyMetadataStep(db: Db, ctx: HookCtx) {
  {
    if (!GUARDED_PATHS.has(ctx.path)) return;
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const isCreate = ctx.path === '/api-key/create';
    // An update that does not touch metadata changes nothing this guard governs.
    if (!isCreate && body.metadata === undefined) return;

    const session = await getSessionFromCtx(ctx, { disableCookieCache: true }).catch(() => null);
    const isClientRequest = Boolean(ctx.request || ctx.headers);
    // `userId` in the body is server-only (Better Auth refuses it on client requests).
    const userId = session?.user.id ?? (!isClientRequest && typeof body.userId === 'string' ? body.userId : undefined);
    if (!userId) throw new APIError('UNAUTHORIZED', { message: 'Sign in to manage API keys' });

    let organizationId: string | undefined;
    let requested: unknown = body.metadata;
    if (isCreate) {
      organizationId = typeof body.organizationId === 'string' ? body.organizationId : undefined;
    } else if (typeof body.keyId === 'string') {
      const [row] = await db
        .select({ referenceId: schema.apikey.referenceId, metadata: schema.apikey.metadata })
        .from(schema.apikey)
        .where(eq(schema.apikey.id, body.keyId))
        .limit(1);
      organizationId = row?.referenceId;
      // An update never turns the terminal's key into a wider one.
      if (row?.metadata?.includes('paired')) requested = { ...(typeof requested === 'object' ? requested : {}), paired: true };
    }
    // Let Better Auth report the missing organization or unknown key itself.
    if (!organizationId) return;

    const metadata = apiKeyMetadataFor(await memberRole(db, userId, organizationId), userId, requested);
    // Replace (not merge) the client's metadata: mutate the body the endpoint reads and
    // return it, so no client-supplied key survives the hook's context merge.
    body.metadata = metadata;
    return { context: { body } };
  }
}
