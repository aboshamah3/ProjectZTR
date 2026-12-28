import { createAuth, claimInstance, createOperatorKey, createSetupToken, loadEnv } from '@ztr/core';
import { createDb, createPools } from '@ztr/db';
import { ZtrError } from '@ztr/sdk';
import { saveConfig } from '../config.js';
import { applyMigrations } from './migrate.js';

type Env = Record<string, string | undefined>;

export interface InitArgs {
  email?: string;
  password?: string;
  workspace?: string;
  name?: string;
  printOperatorKey: boolean;
  save: boolean;
}

/**
 * Runs migrations, claims the instance directly against the database and, with
 * `--print-operator-key`, prints the owner's operator key once (stdout JSON). The setup
 * token is generated here and consumed in the same process; it is never printed.
 */
export async function initCommand(
  args: InitArgs,
  env: Env,
  io: { out(s: string): void; err(s: string): void },
): Promise<number> {
  if (!args.email || !args.password || !args.workspace) {
    io.err('init requires --email, --password and --workspace\n');
    return 1;
  }
  const coreEnv = loadEnv(env as NodeJS.ProcessEnv);
  await applyMigrations(env);
  const pools = createPools(coreEnv);
  try {
    const db = createDb(pools.app);
    const deps = { env: coreEnv, db, auth: createAuth({ env: coreEnv, db }) };

    const setup = await createSetupToken(deps);
    if (setup === null) throw new ZtrError('conflict', 'Instance already claimed');

    const { userId, workspaceId } = await claimInstance(deps, {
      setupToken: setup.token,
      email: args.email,
      password: args.password,
      name: args.name ?? args.email.split('@')[0] ?? 'Owner',
      workspaceName: args.workspace,
    });
    const result: Record<string, string> = { workspaceId, userId };
    if (args.printOperatorKey) {
      const { key } = await createOperatorKey(deps, workspaceId, userId, 'operator');
      result.operatorKey = key;
      io.err('Store this operator key now; it is shown once and never again.\n');
      if (args.save) {
        const path = await saveConfig(env, { url: coreEnv.ZTR_BASE_URL, key });
        io.err(`Saved url and key to ${path} (mode 0600).\n`);
      }
    }
    io.out(`${JSON.stringify(result)}\n`);
    return 0;
  } finally {
    await Promise.allSettled([pools.app.end(), pools.owner?.end()]);
  }
}
