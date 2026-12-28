// Workspace roles for the Better Auth organization plugin, built from the permission
// strings of the shared contracts (`<resource>:<action>`).
import { createAccessControl } from 'better-auth/plugins/access';
import {
  adminAc,
  defaultStatements,
  memberAc,
  ownerAc,
} from 'better-auth/plugins/organization/access';

/** ztr resources and their actions; `people:write` is resource `people`, action `write`. */
export const PERMISSIONS = {
  people: ['read', 'write'],
  messages: ['read', 'draft', 'send'],
  approvals: ['decide'],
  journeys: ['read', 'write'],
  pipeline: ['read', 'write'],
  import: ['run'],
  modules: ['read', 'manage'],
  policy: ['manage'],
  credentials: ['manage'],
  system: ['manage'],
  export: ['run'],
} as const;

export const statements = {
  ...defaultStatements,
  ...PERMISSIONS,
} as const;

export const ac = createAccessControl(statements);

/** Member: every `:read`, plus `people:write`, `messages:draft`, `pipeline:write`. */
const memberPermissions = {
  people: ['read', 'write'],
  messages: ['read', 'draft'],
  journeys: ['read'],
  pipeline: ['read', 'write'],
  modules: ['read'],
} as const;

export const roles = {
  owner: ac.newRole({ ...ownerAc.statements, ...PERMISSIONS }),
  admin: ac.newRole({ ...adminAc.statements, ...PERMISSIONS }),
  member: ac.newRole({ ...memberAc.statements, ...memberPermissions }),
};

export type RoleName = keyof typeof roles;

/** Flat permission strings (`people:read`, ...) held by a role. */
export function permissionsFor(role: RoleName): ReadonlySet<string> {
  const granted = role === 'member' ? memberPermissions : PERMISSIONS;
  const out = new Set<string>();
  for (const [resource, actions] of Object.entries(granted)) {
    for (const action of actions) out.add(`${resource}:${action}`);
  }
  return out;
}
