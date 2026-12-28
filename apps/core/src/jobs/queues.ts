/**
 * Every pg-boss queue core uses. `startBoss` creates each one; a queue must exist before
 * `send` or `work` (pg-boss 10+). Names use the characters pg-boss accepts (`[\w.\-/]`).
 */
export const QUEUES = {
  outboxRelay: 'outbox-relay',
  eventPartitions: 'event-partitions',
  dispatchSend: 'dispatch-send',
  dispatchReconcile: 'dispatch-reconcile',
  /** Every 5 min: reconciles `sending` dispatches whose lease expired (system queue). */
  dispatchSweep: 'dispatch.sweep',
  accountTick: 'account-tick',
  imapSync: 'imap-sync',
  healthCheck: 'health-check',
  importRun: 'import-run',
  erasureRun: 'erasure-run',
  toolJobPoll: 'module-job-poll',
  toolHealth: 'module-health',
  /** Every minute: schedules tools' background jobs (`tools/background.ts`; system queue). */
  toolBackground: 'module-background',
  webhookDispatch: 'webhook-dispatch',
  /** One notification delivery (`notifications/deliver.ts`): sends it, retries it or holds it for quiet hours. */
  notifyDeliver: 'notify-deliver',
  /** Once a day: is there a new release of ZTR (`updates/job.ts`; system queue). */
  updateCheck: 'update-check',
} as const;
