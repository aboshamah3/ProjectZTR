import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from './schema/index.js';

export type Pool = pg.Pool;
export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export interface DbEnv {
  DATABASE_URL: string;
  DATABASE_URL_MIGRATE?: string;
}

/**
 * Timeouts of the runtime pool: waiting for a connection, one statement, and a transaction left
 * idle (e.g. a handler awaiting a remote call), so one stuck caller cannot hold the pool.
 */
export const APP_POOL_TIMEOUTS = {
  connectionTimeoutMillis: 10_000,
  statement_timeout: 30_000,
  idle_in_transaction_session_timeout: 60_000,
} as const;

/**
 * A connection the database closes (the idle limit, a restart) emits `error` on its client. pg-pool
 * takes its own listener off a client while it is checked out, and an unheard `error` ends the Node
 * process, so every client keeps one for its whole life. The next query on it fails and the pool
 * drops it. One log line per lost connection, with the code only: no query, value or address.
 */
function hearLostConnections(pool: Pool): void {
  const logged = new WeakSet<pg.PoolClient>();
  const lost = (err: Error & { code?: string }, client: pg.PoolClient) => {
    if (logged.has(client)) return;
    logged.add(client);
    console.error(`[db] lost a database connection (${err.code ?? 'no code'})`);
  };
  pool.on('connect', (client) => {
    client.on('error', (err) => lost(err, client));
  });
  // Idle clients: pg-pool hands their error on to the pool.
  pool.on('error', lost);
}

/**
 * `app` connects as ztr_app (runtime, RLS applies); `owner` as ztr_owner when a migrate URL is
 * given. The owner pool runs tool migrations, so it gets no statement timeout.
 */
export function createPools(env: DbEnv): { app: Pool; owner?: Pool } {
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const app = new pg.Pool({ connectionString: env.DATABASE_URL, ...APP_POOL_TIMEOUTS });
  const owner = env.DATABASE_URL_MIGRATE
    ? new pg.Pool({
        connectionString: env.DATABASE_URL_MIGRATE,
        max: 2,
        connectionTimeoutMillis: APP_POOL_TIMEOUTS.connectionTimeoutMillis,
        idle_in_transaction_session_timeout: APP_POOL_TIMEOUTS.idle_in_transaction_session_timeout,
      })
    : undefined;
  hearLostConnections(app);
  if (owner) hearLostConnections(owner);
  return owner ? { app, owner } : { app };
}

export function createDb(pool: Pool): Db {
  return drizzle(pool, { schema });
}
