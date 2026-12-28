import { runMigrations, syncAppRolePassword } from '@ztr/db';

type Env = Record<string, string | undefined>;

/** Applies migrations as the owner role and syncs the ztr_app login password. */
export async function applyMigrations(env: Env): Promise<void> {
  const ownerUrl = env.DATABASE_URL_MIGRATE;
  if (!ownerUrl) throw new Error('DATABASE_URL_MIGRATE is required');
  await runMigrations(ownerUrl);
  if (env.DATABASE_URL) await syncAppRolePassword(ownerUrl, env.DATABASE_URL);
}

export async function migrateCommand(env: Env, out: (s: string) => void): Promise<number> {
  await applyMigrations(env);
  out('migrations applied\n');
  return 0;
}
