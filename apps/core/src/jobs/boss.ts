import { sql } from 'drizzle-orm';
import { PgBoss, fromDrizzle } from 'pg-boss';
import { ZtrError } from '@ztr/sdk';
import type { Tx } from '@ztr/db';
import type { Env } from '../env.js';
import type { EnqueueInTx, EnqueueOpts } from '../registry/execute.js';
import { QUEUES } from './queues.js';

export const BOSS_SCHEMA = 'pgboss';
const APP_ROLE = 'ztr_app';

export interface BossOptions {
  /** Run pg-boss supervision (expiry, retention). Default true. */
  supervise?: boolean;
  /** Run the cron scheduler. Default true. */
  schedule?: boolean;
  /** Pool size of pg-boss's own owner connection. */
  max?: number;
}

/**
 * Starts pg-boss on the owner connection (`DATABASE_URL_MIGRATE`, ztr_owner) in schema
 * `pgboss`, creates every queue in `QUEUES`, and grants ztr_app what `enqueueInTx` needs to
 * insert jobs inside a runtime (ztr_app) transaction.
 */
export async function startBoss(env: Pick<Env, 'DATABASE_URL_MIGRATE'>, opts: BossOptions = {}): Promise<PgBoss> {
  const boss = new PgBoss({
    connectionString: env.DATABASE_URL_MIGRATE,
    schema: BOSS_SCHEMA,
    application_name: 'ztr-core-boss',
    supervise: opts.supervise ?? true,
    schedule: opts.schedule ?? true,
    ...(opts.max !== undefined ? { max: opts.max } : {}),
  });
  // Without a listener an 'error' event would crash the process; never log values, only messages.
  boss.on('error', (err: Error) => console.error(`[pg-boss] ${err.message}`));
  await boss.start();
  for (const name of Object.values(QUEUES)) await ensureQueue(boss, name);
  await grantAppUsage(boss);
  return boss;
}

/** Creates `name` unless it already exists. */
export async function ensureQueue(boss: PgBoss, name: string): Promise<void> {
  if (await boss.getQueue(name)) return;
  await boss.createQueue(name);
}

async function grantAppUsage(boss: PgBoss): Promise<void> {
  const s = BOSS_SCHEMA;
  await boss.getDb().executeSql(`
    GRANT USAGE ON SCHEMA ${s} TO ${APP_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${s} TO ${APP_ROLE};
    GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA ${s} TO ${APP_ROLE};
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${s} TO ${APP_ROLE};
    ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${APP_ROLE};
    ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${APP_ROLE};
    ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT EXECUTE ON FUNCTIONS TO ${APP_ROLE};
  `);
}

export type WorkspacePayload = { workspaceId: string } & object;

export function assertWorkspacePayload(payload: unknown, queue: string): asserts payload is WorkspacePayload {
  const ws = (payload as { workspaceId?: unknown } | null)?.workspaceId;
  if (typeof ws !== 'string' || ws.length === 0) {
    throw new ZtrError('invalid_input', `job payload for "${queue}" must carry workspaceId`);
  }
}

/**
 * Sends a job inside the caller's transaction: it becomes visible to workers only when that
 * transaction commits, and disappears with it on rollback. Payloads always carry `workspaceId`.
 */
export async function enqueueInTx<P extends WorkspacePayload>(
  boss: PgBoss,
  tx: Tx,
  queue: string,
  payload: P,
  opts: EnqueueOpts = {},
): Promise<void> {
  assertWorkspacePayload(payload, queue);
  await boss.send(queue, payload, {
    ...(opts.startAfter !== undefined ? { startAfter: opts.startAfter } : {}),
    ...(opts.singletonKey !== undefined ? { singletonKey: opts.singletonKey } : {}),
    db: fromDrizzle(tx, sql),
  });
}

/**
 * The `ExecuteDeps.enqueue` that backs `ctx.enqueue` with `boss`. A queue that does not exist yet
 * is created first (standard policy): a tool installed after core started gets its job queues and
 * workers at the next background tick, and a job its action enqueues before then (for example
 * `enrichment.bulk` right after install) waits in the queue for that worker instead of failing.
 */
export function enqueueWith(boss: PgBoss): EnqueueInTx {
  const known = new Set<string>();
  return async (tx, queue, payload, opts) => {
    assertWorkspacePayload(payload, queue);
    if (!known.has(queue)) {
      await ensureQueue(boss, queue);
      known.add(queue);
    }
    await enqueueInTx(boss, tx, queue, payload as WorkspacePayload, opts);
  };
}
