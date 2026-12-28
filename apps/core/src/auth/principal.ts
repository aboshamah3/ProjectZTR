// Principal resolution: who is calling, for which workspace, with which permissions.
import { and, eq } from 'drizzle-orm';
import { ZtrError, type Principal, type Via } from '@ztr/sdk';
import { schema, type Db } from '@ztr/db';
import type { Auth } from './auth.config.js';
import { PERMISSIONS, permissionsFor, type RoleName } from './roles.js';
import { asRole, lowerRole, memberRole } from './api-key-guard.js';

export interface PrincipalDeps {
  auth: Auth;
  db: Db;
}

/** The fields of a verified Better Auth API key that principals are built from. */
export interface VerifiedKey {
  id: string;
  /** The organization (workspace) id: workspace keys reference the organization. */
  referenceId: string;
  metadata?: Record<string, unknown> | null;
}

const API_KEY_PREFIX = 'ztr_';
const EMPTY: ReadonlySet<string> = Object.freeze(new Set<string>());

/**
 * The most the terminal's key (`auth/pairing.ts`, metadata `paired`) may hold, whatever role its creator
 * has. What it may run within them is a list of its own: `registry/paired-key.ts`.
 */
export const PAIRED_KEY_PERMISSIONS: ReadonlySet<string> = new Set(['people:read', 'journeys:read', 'journeys:write']);
const PAIRED_ID = 'api_key:paired:';

/** The key a terminal got through pairing. Told by its id, so a copied principal stays capped. */
export function isPairedKey(principal: Pick<Principal, 'kind' | 'id'>): boolean {
  return principal.kind === 'api_key' && principal.id.startsWith(PAIRED_ID);
}

/** All ztr permission strings (what system principals hold). */
function allPermissions(): ReadonlySet<string> {
  const out = new Set<string>();
  for (const [resource, actions] of Object.entries(PERMISSIONS)) {
    for (const action of actions) out.add(`${resource}:${action}`);
  }
  return out;
}

/** Extracts an API key from `x-api-key` or `Authorization: Bearer ztr_…`. */
function apiKeyFrom(req: Request): string | null {
  const header = req.headers.get('x-api-key');
  if (header) return header.trim();
  const authz = req.headers.get('authorization');
  if (authz) {
    const m = /^Bearer\s+(\S+)$/i.exec(authz.trim());
    if (m && m[1]!.startsWith(API_KEY_PREFIX)) return m[1]!;
  }
  return null;
}

/**
 * Principal of a verified workspace API key, capped by its creator's current membership.
 * `creatorRole` is the current role of the user in `metadata.createdBy` in the key's
 * workspace (null when that user is no longer a member, or the key names no creator):
 * the effective role is the lower of `metadata.role` and `creatorRole`, and `operator`
 * holds only while `metadata.operator === true` (boolean) and the creator is still owner.
 * An unknown or missing role yields no permissions.
 *
 * A key with any `paired` metadata is the terminal's: never operator, no role (so it never counts as the
 * owner's assistant) and only those of `PAIRED_KEY_PERMISSIONS` its creator still holds.
 */
export function principalFromApiKey(
  key: VerifiedKey,
  via: Via = 'rest',
  creatorRole: RoleName | null = null,
): Principal {
  const meta = key.metadata ?? {};
  if (meta.paired !== undefined) {
    const held = creatorRole ? permissionsFor(creatorRole) : EMPTY;
    return {
      kind: 'api_key',
      id: `${PAIRED_ID}${key.id}`,
      workspaceId: key.referenceId,
      role: null,
      permissions: new Set([...PAIRED_KEY_PERMISSIONS].filter((p) => held.has(p))),
      operator: false,
      via,
    };
  }
  const keyRole = asRole(meta.role);
  const role = keyRole && creatorRole ? lowerRole(keyRole, creatorRole) : null;
  return {
    kind: 'api_key',
    id: `api_key:${key.id}`,
    workspaceId: key.referenceId,
    role,
    permissions: role ? permissionsFor(role) : EMPTY,
    operator: meta.operator === true && role === 'owner' && creatorRole === 'owner',
    via,
  };
}

/** The current role of the key's creator (`metadata.createdBy`) in the key's workspace. */
async function creatorRoleOf(db: Db, key: VerifiedKey): Promise<RoleName | null> {
  const createdBy = key.metadata?.createdBy;
  if (typeof createdBy !== 'string' || !createdBy) return null;
  return memberRole(db, createdBy, key.referenceId);
}

/** Background jobs and internal maintenance in one workspace. */
export function systemPrincipal(workspaceId: string): Principal {
  return {
    kind: 'system',
    id: `system:${workspaceId}`,
    workspaceId,
    role: null,
    permissions: allPermissions(),
    operator: false,
    via: 'job',
  };
}

/** An internal AI run (it may read untrusted text): no permissions, never operator. */
export function aiRunPrincipal(workspaceId: string, runId: string): Principal {
  return {
    kind: 'ai_run',
    id: `ai_run:${runId}`,
    workspaceId,
    role: null,
    permissions: EMPTY,
    operator: false,
    via: 'job',
  };
}

/**
 * Resolves the caller of `req`. Order: an API key (`x-api-key`, or `Authorization: Bearer
 * ztr_…`), then the session cookie. MCP bearer JWTs are handled by the MCP server (Task
 * 10.1). Throws `ZtrError('unauthenticated')` when nothing valid is presented.
 */
export async function resolvePrincipal(deps: PrincipalDeps, req: Request, via: Via): Promise<Principal> {
  const key = apiKeyFrom(req);
  if (key !== null) {
    let result: { valid: boolean; key?: unknown } | null = null;
    try {
      result = await deps.auth.api.verifyApiKey({ body: { configId: 'workspace', key } });
    } catch {
      result = null;
    }
    const verified = result?.valid ? (result.key as VerifiedKey | null | undefined) : null;
    if (!verified?.id || !verified.referenceId) throw new ZtrError('unauthenticated', 'Invalid API key');
    const creatorRole = await creatorRoleOf(deps.db, verified);
    // A key whose creator is no longer a member of its workspace stops working.
    if (!creatorRole) throw new ZtrError('unauthenticated', 'API key creator is no longer a member of this workspace');
    return principalFromApiKey(verified, via, creatorRole);
  }

  const session = await deps.auth.api.getSession({ headers: req.headers }).catch(() => null);
  if (!session) throw new ZtrError('unauthenticated', 'Not signed in');
  const workspaceId = (session.session as { activeOrganizationId?: string | null }).activeOrganizationId;
  if (!workspaceId) throw new ZtrError('unauthenticated', 'No active workspace');
  const userId = session.user.id;
  const [row] = await deps.db
    .select({ role: schema.member.role })
    .from(schema.member)
    .where(and(eq(schema.member.userId, userId), eq(schema.member.organizationId, workspaceId)))
    .limit(1);
  if (!row) throw new ZtrError('unauthenticated', 'Not a member of the active workspace');
  const role = asRole(row.role);
  return {
    kind: 'user',
    id: `user:${userId}`,
    workspaceId,
    userId,
    role,
    permissions: role ? permissionsFor(role) : EMPTY,
    operator: false,
    via,
  };
}
