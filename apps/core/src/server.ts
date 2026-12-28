import { serve } from '@hono/node-server';
import { buildDeps, createApp } from './app.js';
import { loadEnv } from './env.js';
import { getSystemStatus } from './auth/bootstrap.js';
import { configureAi } from './ai/service.js';
import { assertInstanceKey } from './crypto/keys.js';
import { executeDepsOf } from './http/actions-routes.js';
import { startWorker, type RunningWorker } from './jobs/worker.js';
import { setRecycler } from './tools/memory-guard.js';

export type Role = 'api' | 'worker' | 'all';

/** `--role=api|worker|all` (default `all`). */
export function parseRole(argv: readonly string[]): Role {
  const arg = argv.find((a) => a.startsWith('--role='));
  if (!arg) return 'all';
  const role = arg.slice('--role='.length);
  if (role === 'api' || role === 'worker' || role === 'all') return role;
  throw new Error(`invalid --role "${role}": expected api, worker or all`);
}

const role = parseRole(process.argv.slice(2));
const env = loadEnv();
configureAi(env);
// The api-only role leaves pg-boss supervision and cron scheduling to a worker process.
const deps = await buildDeps(env, role === 'api' ? { boss: { supervise: false, schedule: false } } : {});
// A restore under another ZTR_SECRET_KEY would silently drop suppressions and credentials: refuse
// to start instead (the message names the key and the restore steps).
try {
  await assertInstanceKey(deps.ownerDb ?? deps.db);
} catch (err) {
  console.error(`[core] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

let worker: RunningWorker | undefined;
let server: ReturnType<typeof serve> | undefined;

if (role !== 'worker') {
  const app = createApp(deps);
  // Core makes no setup token and logs none: `ztr setup-link` does, for the person who asks for it.
  if (!(await getSystemStatus(deps)).initialized) {
    console.log('[core] this instance has no owner yet; run "ztr setup-link" here to get a link for claiming it');
  }
  // Caddy keeps an idle connection for 2 minutes. Node's own 5 s would close it at the moment Caddy sends the next call
  // on it: a 502 for a write or an assistant's call. Closing the server closes the idle ones at once.
  server = serve({ fetch: app.fetch, port: env.PORT, serverOptions: { keepAliveTimeout: 130_000 } }, (info) => {
    console.log(`ztr core (${role}) listening on :${info.port}`);
  });
}
if (role !== 'api') {
  worker = await startWorker({ ...deps, exec: executeDepsOf(deps) });
  console.log(`ztr core (${role}) worker started`);
}

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  server?.close();
  await worker?.stop().catch(() => {});
  await deps.boss.stop({ graceful: true, timeout: 10_000 }).catch(() => {});
  process.exit(0);
}
// A clean restart when replaced tool versions fill the heap (tools/memory-guard.ts).
setRecycler(() => void shutdown());
process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());
