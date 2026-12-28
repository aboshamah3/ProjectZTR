import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

/** packages/db/drizzle — the same relative path from src/ and dist/. */
export const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));

/**
 * Applies all migrations as the owner role (ztr_owner). `folder` defaults to the package's
 * migrations; tests pass a truncated copy to stop part way (see `createPartialTestDb`).
 */
export async function runMigrations(ownerUrl: string, folder = migrationsFolder): Promise<void> {
  const pool = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  try {
    await migrate(drizzle(pool), { migrationsFolder: folder });
  } finally {
    await pool.end();
  }
}

/**
 * Sets the ztr_app login password from the app URL (roles are cluster-wide, so this is
 * done once per cluster). Keeps the password out of migration files.
 */
export async function syncAppRolePassword(ownerUrl: string, appUrl: string): Promise<void> {
  const u = new URL(appUrl);
  const user = decodeURIComponent(u.username);
  if (user !== 'ztr_app') throw new Error('DATABASE_URL must connect as ztr_app');
  const password = decodeURIComponent(u.password);
  if (!password) return;
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query(`ALTER ROLE ztr_app WITH LOGIN PASSWORD ${client.escapeLiteral(password)}`);
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const envFile = fileURLToPath(new URL('../../../.env', import.meta.url));
  if (!process.env.DATABASE_URL_MIGRATE && existsSync(envFile)) process.loadEnvFile(envFile);
  const ownerUrl = process.env.DATABASE_URL_MIGRATE;
  if (!ownerUrl) throw new Error('DATABASE_URL_MIGRATE is required');
  await runMigrations(ownerUrl);
  if (process.env.DATABASE_URL) await syncAppRolePassword(ownerUrl, process.env.DATABASE_URL);
  console.log('migrations applied');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
