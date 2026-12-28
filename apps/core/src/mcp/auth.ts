// Who is calling `/mcp`: a workspace API key, or an OAuth access token issued by the Better Auth
// MCP authorization server (verified by `requireMcpAuth`).
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { ZtrError, type Principal } from '@ztr/sdk';
import { schema, type Db } from '@ztr/db';
import { permissionsFor, type RoleName } from '../auth/roles.js';

const API_KEY_PREFIX = 'ztr_';
const ROLES: readonly RoleName[] = ['owner', 'admin', 'member'];
const EMPTY: ReadonlySet<string> = Object.freeze(new Set<string>());

/** Scopes every MCP access token must carry. */
export const MCP_REQUIRED_SCOPES = ['mcp:tools'];

/** True when the request presents a workspace API key (`x-api-key` or `Bearer ztr_…`). */
export function hasApiKey(req: Request): boolean {
  if (req.headers.get('x-api-key')) return true;
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization')?.trim() ?? '');
  return m !== null && m[1]!.startsWith(API_KEY_PREFIX);
}

function originOf(value: string): string | null {
  try {
    const o = new URL(value).origin;
    return o === 'null' ? null : o;
  } catch {
    return null;
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * `Origin`, when present, must be `ZTR_WEB_ORIGIN` or a loopback origin (local MCP inspectors and
 * desktop clients); anything else is refused (DNS-rebinding protection). Absent `Origin` is allowed.
 */
export function originAllowed(header: string | null, webOrigin: string): boolean {
  if (header === null) return true;
  const actual = originOf(header);
  if (actual === null) return false;
  if (actual === originOf(webOrigin)) return true;
  const u = new URL(actual);
  return (u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK_HOSTS.has(u.hostname);
}

function scopesOf(claims: Record<string, unknown>): string[] {
  const s = claims.scope ?? claims.scp;
  if (typeof s === 'string') return s.split(/\s+/).filter(Boolean);
  if (Array.isArray(s)) return s.filter((x): x is string => typeof x === 'string');
  return [];
}

/**
 * Principal of a verified MCP access token: the user `sub` in their active organization (the
 * most recently active session's organization they still belong to, else their only membership).
 * The token must carry `mcp:tools` (else `unauthenticated`). With it, `operator` is exactly
 * `role === 'owner'`: an owner's sign-in can do setup, an admin's or a member's never can, and the
 * `operator` scope adds nothing.
 */
export async function principalFromClaims(db: Db, claims: Record<string, unknown>): Promise<Principal> {
  const userId = typeof claims.sub === 'string' ? claims.sub : '';
  if (!userId) throw new ZtrError('unauthenticated', 'Token has no subject');
  const scopes = scopesOf(claims);
  if (!MCP_REQUIRED_SCOPES.every((s) => scopes.includes(s))) {
    throw new ZtrError('unauthenticated', `Token lacks the ${MCP_REQUIRED_SCOPES.join(' ')} scope`);
  }
  const clientId = typeof claims.azp === 'string' ? claims.azp : typeof claims.client_id === 'string' ? claims.client_id : 'unknown';

  const memberships = await db
    .select({ organizationId: schema.member.organizationId, role: schema.member.role })
    .from(schema.member)
    .where(eq(schema.member.userId, userId));
  if (memberships.length === 0) throw new ZtrError('unauthenticated', 'Not a member of any workspace');

  const sessions = await db
    .select({ org: schema.session.activeOrganizationId })
    .from(schema.session)
    .where(and(eq(schema.session.userId, userId), isNotNull(schema.session.activeOrganizationId)))
    .orderBy(desc(schema.session.updatedAt))
    .limit(20);
  const byOrg = new Map(memberships.map((m) => [m.organizationId, m.role]));
  const active = sessions.map((s) => s.org).find((o): o is string => typeof o === 'string' && byOrg.has(o));
  const workspaceId = active ?? (memberships.length === 1 ? memberships[0]!.organizationId : null);
  if (!workspaceId) throw new ZtrError('unauthenticated', 'No active workspace');

  // A person disconnects an assistant by removing its consent (`assistants.revoke`).
  // Access tokens are JWTs checked against the signing keys, so a registered client with no consent
  // for this person is refused here, whatever token it still holds.
  if (clientId !== 'unknown') {
    const [client] = await db.select({ id: schema.oauthClient.clientId }).from(schema.oauthClient).where(eq(schema.oauthClient.clientId, clientId)).limit(1);
    if (client) {
      const c = schema.oauthConsent;
      const [consent] = await db.select({ id: c.id }).from(c).where(and(eq(c.clientId, clientId), eq(c.userId, userId))).limit(1);
      if (!consent) throw new ZtrError('unauthenticated', 'This assistant was disconnected; sign in and allow it again');
    }
  }

  const rawRole = byOrg.get(workspaceId);
  const role = typeof rawRole === 'string' && (ROLES as readonly string[]).includes(rawRole) ? (rawRole as RoleName) : null;
  return {
    kind: 'oauth_client',
    id: `oauth_client:${clientId}:${userId}`,
    workspaceId,
    userId,
    role,
    permissions: role ? permissionsFor(role) : EMPTY,
    operator: role === 'owner',
    via: 'mcp',
  };
}
