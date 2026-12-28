// Events the runs and notifications need. One module names them and their fixed
// payloads, so the notification subscriber imports them from here. Payloads carry ids, counts
// and money only: never a credential value, a message body or a person's address.

/** A launch's last enrollment reached a terminal state (emitted once, on the launch's `running → finished`). */
export const CAMPAIGN_LAUNCH_FINISHED = 'campaign_launch.finished';
/**
 * `sent`: enrollments that ended without failing (completed, or exited on a goal, reply or unsubscribe);
 * `failed`: enrollments that ended `failed` or `exited_bounce`; `skipped`: recipients the launch left out
 * (excluded at create, or removed).
 */
export interface CampaignLaunchFinishedPayload {
  launchId: string;
  campaignId: string;
  sent: number;
  failed: number;
  skipped: number;
}

/** A spend reservation was refused by a cap (at most once per cap per UTC day, `budget_notice`). */
export const BUDGET_EXHAUSTED = 'budget.exhausted';
export interface BudgetExhaustedPayload {
  cap: 'per_day' | 'per_month';
  capMicros: number;
}

/** A tool's run finished (enrichment bulk, verification of a list; prospecting runs). */
export const RUN_FINISHED = 'run.finished';
export interface RunFinishedPayload {
  toolId: string;
  runId: string;
  kind: 'prospecting' | 'enrichment' | 'verification' | 'import';
  /** What the run found or processed (people found, emails found, addresses verified). */
  found: number;
  state: 'succeeded' | 'failed' | 'stopped_at_budget' | 'cancelled';
}
