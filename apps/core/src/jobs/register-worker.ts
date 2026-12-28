/**
 * `registerWorker`, kept in a leaf module. `worker.ts` imports every subsystem that registers
 * workers (dispatch, notifications, ...); those subsystems importing `registerWorker` back from
 * there closed import cycles that crash the built core at startup (TDZ on a `const` read during
 * module evaluation). Subsystems import it from here instead.
 */
import type { Job, PgBoss, WorkOptions } from 'pg-boss';
import { assertWorkspacePayload, type WorkspacePayload } from './boss.js';

export interface WorkerDeps {
  boss: PgBoss;
}

export type WorkerOpts = Pick<WorkOptions, 'pollingIntervalSeconds' | 'localConcurrency'>;

/**
 * Registers a handler for workspace jobs on `queue`. Jobs are handled one at a time; a payload
 * without `workspaceId` fails the job. Handlers open their own `withWorkspace` transaction.
 * Resolves with the pg-boss worker id once polling has started.
 */
export function registerWorker<P extends WorkspacePayload>(
  deps: WorkerDeps,
  queue: string,
  handler: (payload: P, job: Job<P>) => Promise<void>,
  opts: WorkerOpts = {},
): Promise<string> {
  return deps.boss.work<P>(queue, { batchSize: 1, ...opts }, async (jobs) => {
    for (const job of jobs) {
      assertWorkspacePayload(job.data, queue);
      await handler(job.data, job);
    }
  });
}
