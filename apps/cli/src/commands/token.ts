import { and, eq } from 'drizzle-orm';
import { createAuth, loadEnv } from '@ztr/core';
import { createDb, createPools, schema, withWorkspace } from '@ztr/db';
import { ZtrError } from '@ztr/sdk';
import type { Terminal } from '../terminal.js';

type Env = Record<string, string | undefined>;

const ROLES = ['owner', 'admin', 'member'];

// Mirrors apps/core/src/reporting/activity.ts: the Dashboard's activity feed lists this event.
const OPERATOR_KEY_CREATED = 'operator_key.created';

export interface TokenArgs {
  name?: string;
  operator: boolean;
  role?: string;
  workspace?: string;
}

/**
 * `ztr token create`: a workspace API key issued on behalf of the workspace owner; printed once.
 * `--operator` makes a key that acts as the owner, so a person at a terminal has to type the workspace
 * name, and the Dashboard shows a notice. This stops a script or an assistant's shell from making one
 * by accident; it is no defence against someone who controls the server (docs/security.md).
 */
export async function tokenCreateCommand(
  args: TokenArgs,
  env: Env,
  io: { out(s: string): void; err(s: string): void },
  terminal: Terminal,
): Promise<number> {
  if (!args.name) {
    io.err('token create requires --name\n');
    return 1;
  }
  const role = args.role ?? (args.operator ? 'owner' : 'member');
  if (!ROLES.includes(role)) {
    io.err(`--role must be one of: ${ROLES.join(', ')}\n`);
    return 1;
  }
  if (args.operator && !terminal.interactive) {
    io.err(
      'An operator key can do what the owner can, so the owner has to create it in person: run this command yourself in a terminal, or create the key in the web app (Settings, Workspace). No key was created.\n',
    );
    return 1;
  }
  const coreEnv = loadEnv(env as NodeJS.ProcessEnv);
  const pools = createPools(coreEnv);
  try {
    const db = createDb(pools.app);
    const auth = createAuth({ env: coreEnv, db });
    const owners = await db
      .select({ userId: schema.member.userId, workspaceId: schema.member.organizationId, workspaceName: schema.organization.name })
      .from(schema.member)
      .innerJoin(schema.organization, eq(schema.organization.id, schema.member.organizationId))
      .where(
        args.workspace
          ? and(eq(schema.member.role, 'owner'), eq(schema.member.organizationId, args.workspace))
          : eq(schema.member.role, 'owner'),
      )
      .limit(2);
    const owner = owners[0];
    if (!owner) throw new ZtrError('not_found', 'No workspace found; run `ztr init` first');
    if (owners.length > 1) throw new ZtrError('invalid_input', 'Several workspaces exist; pass --workspace <id>');
    const name = args.name;
    const create = () =>
      auth.api.createApiKey({
        body: {
          configId: 'workspace',
          organizationId: owner.workspaceId,
          userId: owner.userId,
          name,
          metadata: { role, ...(args.operator ? { operator: true } : {}) },
        },
      });
    if (args.operator) {
      const typed = await terminal.ask(
        `An operator key can do what the owner can: change settings, connect tools and approve messages.\nType the workspace name (${owner.workspaceName}) to create it: `,
      );
      if (typed !== owner.workspaceName) {
        io.err('That is not the workspace name. No key was created.\n');
        return 1;
      }
    }
    // The notice is written first and commits last: a failed key leaves no notice, and a key whose
    // notice could not be saved is never printed.
    const created = args.operator
      ? await withWorkspace(db, owner.workspaceId, async (tx) => {
          await tx.insert(schema.event).values({ workspaceId: owner.workspaceId, type: OPERATOR_KEY_CREATED, actor: 'cli', payload: { name } });
          return create();
        })
      : await create();
    io.err('Store this key now; it is shown once and never again.\n');
    io.out(`${JSON.stringify({ workspaceId: owner.workspaceId, role, operator: args.operator, key: created.key })}\n`);
    return 0;
  } finally {
    await Promise.allSettled([pools.app.end(), pools.owner?.end()]);
  }
}
