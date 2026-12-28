/**
 * What the signed-in person's workspace role may do, so the web hides or locks controls the server
 * would refuse. A mirror of core's role table (`apps/core/src/auth/roles.ts`): owners and admins
 * hold every permission, a member holds the ones below. The server stays the authority; this only
 * keeps people from pressing buttons that cannot work for them.
 */

/** Permissions a member holds (`<resource>:<action>`); keep in step with core's `memberPermissions`. */
const MEMBER = new Set([
  'people:read',
  'people:write',
  'messages:read',
  'messages:draft',
  'journeys:read',
  'pipeline:read',
  'pipeline:write',
  'modules:read',
]);

const FULL = new Set(['owner', 'admin']);

/**
 * True when `role` holds `permission`. An unknown role (still loading, or one this build does not
 * know) holds nothing, so owner-only controls appear only once the role is known.
 */
export function can(role: string | null | undefined, permission: string): boolean {
  if (!role) return false;
  if (FULL.has(role)) return true;
  if (role === 'member') return MEMBER.has(permission);
  return false;
}

/** The one line shown where settings are read-only for the signed-in person. */
export const OWNER_OR_ADMIN_TEXT = 'Only the workspace owner or an admin can change these.';
