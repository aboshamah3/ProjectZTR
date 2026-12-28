import type { PgBoss } from 'pg-boss';
import type { Db } from '@ztr/db';
import { QUEUES } from './queues.js';
import { relayOutbox } from './outbox-relay.js';
import { ensureEventPartitions } from './partitions.js';
import { settleStaleReservations } from '../usage/reserve.js';
import { registerSellingSubscribers } from '../selling/pipeline.js';
import { registerCampaignSubscribers } from '../campaigns/enrollment.js';
import { runImport, type ImportRunPayload } from '../import/run.js';
import { registerWithdrawalSubscribers } from '../dispatch/withdrawal.js';
import { registerCapGuard } from '../email/cap-guard.js';
import { registerDispatchWorkers } from '../dispatch/send.js';
import { runErasure, type ErasureRunPayload } from '../privacy/erase.js';
import { registerMailboxWorkers } from '../email/imap-sync.js';
import { registerAiSubscribers } from '../ai/classify.js';
import { pruneRetention } from './retention.js';
import { registerDispatcher } from '../campaigns/dispatcher.js';
import { registerStopSubscribers, toolSequenceStopper } from '../campaigns/stop-subscriber.js';
import type { TransportResolver } from '../dispatch/transport.js';
import { registerToolHealth } from '../tools/health.js';
import { registerToolJobPoll } from '../tools/jobs.js';
import { registerToolBackground } from '../tools/background.js';
import { registerWebhookDispatchWorker } from './webhook-dispatch.js';
import { registerNotificationSubscribers } from '../notifications/events.js';
import { registerNotifyDeliverWorker } from '../notifications/deliver.js';
import { registerUpdateCheck } from '../updates/job.js';
import { enqueueWith } from './boss.js';
import { registerWorker } from './register-worker.js';
import type { ToolRuntime } from '../tools/install.js';
import type { ActionRegistry } from '@ztr/sdk';
import type { ExecuteDeps } from '../registry/execute.js';

// Re-exported so existing importers keep working; new code imports from './register-worker.js',
// which (unlike this module) imports no subsystem and so cannot close an import cycle.
export { registerWorker } from './register-worker.js';

export interface StartWorkerDeps {
  boss: PgBoss;
  db: Db;
  clock?: { now(): Date };
  /** Outbound transport for `dispatchSend` (the SMTP one from `buildDeps`). */
  transport?: TransportResolver;
  /** Tool runtime; when present the `toolHealth` job runs every 15 minutes. */
  modules?: ToolRuntime;
  /** Action registry and execution deps behind the `ActionCtx` tool `onJobItems` handlers get. */
  registry?: ActionRegistry;
  exec?: ExecuteDeps;
}

export interface RunningWorker {
  stop(): Promise<void>;
}

/** Relay tick period of the in-process loop; the every-minute schedule is the backstop. */
const RELAY_INTERVAL_MS = 1000;
/** How often the loop also deletes old published outbox rows. */
const RELAY_CLEANUP_MS = 60 * 60 * 1000;

/**
 * Worker role: the outbox relay (a 1 s in-process loop plus an every-minute scheduled job) and
 * the daily `event` partition job (also run once at start). These system queues carry no
 * workspace; their handlers visit workspaces themselves.
 */
export async function startWorker(deps: StartWorkerDeps): Promise<RunningWorker> {
  const relayDeps = { db: deps.db, ...(deps.clock ? { clock: deps.clock } : {}) };
  let relaying: Promise<unknown> | null = null;
  let cleanedAt = -Infinity;
  const tick = () => {
    if (relaying) return relaying;
    const cleanup = performance.now() - cleanedAt >= RELAY_CLEANUP_MS;
    if (cleanup) cleanedAt = performance.now();
    relaying = relayOutbox(relayDeps, { cleanup })
      .catch((err: unknown) => console.error(`[outbox] relay tick failed: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        relaying = null;
      });
    return relaying;
  };

  const offSelling = registerSellingSubscribers();
  const offCampaigns = registerCampaignSubscribers();
  const offStops = registerStopSubscribers(deps.modules ? { stopDelegated: toolSequenceStopper({ modules: deps.modules, ...(deps.clock ? { clock: deps.clock } : {}) }) } : {});
  await registerWorker<ImportRunPayload>(deps, QUEUES.importRun, (p) => runImport(deps.db, p));
  await registerWorker<ErasureRunPayload>(deps, QUEUES.erasureRun, (p) => runErasure({ db: deps.db, ...(deps.clock ? { clock: deps.clock } : {}) }, p));
  const offDispatch = await registerDispatchWorkers(deps);
  const offMailbox = await registerMailboxWorkers(deps);
  const offToolHealth = deps.modules ? await registerToolHealth({ ...deps, modules: deps.modules }) : async () => {};
  const offToolJobPoll = deps.modules ? await registerToolJobPoll({ ...deps, modules: deps.modules, ...(deps.registry ? { registry: deps.registry } : {}), ...(deps.exec ? { exec: deps.exec } : {}) }) : async () => {};
  const offToolBackground =
    deps.modules && deps.registry
      ? await registerToolBackground({ ...deps, modules: deps.modules, registry: deps.registry, ...(deps.exec ? { exec: deps.exec } : {}) })
      : async () => {};
  const offDispatcher = await registerDispatcher(deps);
  const offWebhooks = await registerWebhookDispatchWorker(deps);
  // Notifications: the subscriber only inserts deliveries and enqueues jobs (in the relay's transaction);
  // the notifyDeliver worker does the network calls.
  const offNotify = registerNotificationSubscribers({ enqueue: enqueueWith(deps.boss) });
  const offNotifyDeliver = await registerNotifyDeliverWorker(deps);
  const offWithdrawal = registerWithdrawalSubscribers();
  const offCapGuard = registerCapGuard();
  const offAi = registerAiSubscribers(deps.db);
  const offUpdateCheck = await registerUpdateCheck(deps);
  await deps.boss.work(QUEUES.outboxRelay, async () => {
    await tick();
  });
  await deps.boss.work(QUEUES.eventPartitions, async () => {
    await ensureEventPartitions(deps.db, deps.clock?.now() ?? new Date());
    // A spend reservation still held after 24 hours is settled at its full amount (never released).
    await settleStaleReservations(deps.db, deps.clock?.now() ?? new Date());
    // Cached responses, handled webhook bodies and old rate limit windows are not kept forever.
    await pruneRetention(deps.db, deps.clock?.now() ?? new Date());
  });
  await deps.boss.schedule(QUEUES.outboxRelay, '* * * * *');
  await deps.boss.schedule(QUEUES.eventPartitions, '15 0 * * *');

  await ensureEventPartitions(deps.db, deps.clock?.now() ?? new Date());
  const timer = setInterval(() => void tick(), RELAY_INTERVAL_MS);
  timer.unref();

  return {
    async stop() {
      clearInterval(timer);
      offSelling();
      offCampaigns();
      offStops();
      offWithdrawal();
      offCapGuard();
      offAi();
      offNotify();
      await deps.boss.offWork(QUEUES.outboxRelay);
      await deps.boss.offWork(QUEUES.eventPartitions);
      await deps.boss.offWork(QUEUES.importRun);
      await deps.boss.offWork(QUEUES.erasureRun);
      await offDispatch();
      await offMailbox();
      await offToolHealth();
      await offToolJobPoll();
      await offToolBackground();
      await offDispatcher();
      await offWebhooks();
      await offNotifyDeliver();
      await offUpdateCheck();
      if (relaying) await relaying;
    },
  };
}
