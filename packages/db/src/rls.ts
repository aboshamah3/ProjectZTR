import { sql } from 'drizzle-orm';
import { pgPolicy, pgRole, text, type AnyPgColumn, type PgPolicy } from 'drizzle-orm/pg-core';

/** The runtime role. Created by drizzle/0000_bootstrap.sql. */
export const ztrApp = pgRole('ztr_app').existing();

/** `workspace_id text not null` — the Better Auth organization id. */
export function workspaceId() {
  return text('workspace_id').notNull();
}

/** Tenant policy for ztr_app: `workspace_id = nullif(current_setting('app.workspace_id', true), '')`. */
export function tenantPolicy(name: string, t: { workspaceId: AnyPgColumn }): PgPolicy {
  const expr = sql`${sql.identifier(t.workspaceId.name)} = nullif(current_setting('app.workspace_id', true), '')`;
  return pgPolicy(name, { as: 'permissive', for: 'all', to: ztrApp, using: expr, withCheck: expr });
}
