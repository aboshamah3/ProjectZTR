// Approval mode and limits. The workspace owner picks how much an owner assistant may
// run without a ticket (`approvalMode`), whether approvals may be decided in chat (`chatApprovals`), the
// spending limit (a switch, `spending_limit_enabled`, and an amount for the day and the month in `ai_budget`,
// micro-USD, UTC day) and how many people one launch may start without asking (`launch_limits.maxRecipients`).
//
// Who may change them: an assistant only makes them tighter. It switches the spending limit on, with any
// amounts (off is no limit at all), lowers an amount and picks a stricter mode. Loosening anything needs a
// person signed in to the web app. An API key over REST or the CLI client is never a person, whatever it sends.
import { ZtrError, type Principal } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { DEFAULT_BUDGET, budgetOf, type Budget } from './breaker.js';

export type ApprovalMode = 'ask_every' | 'ask_launches' | 'within_limits';

/** Strictest first: a later mode asks less. */
export const APPROVAL_MODES = ['ask_every', 'ask_launches', 'within_limits'] as const satisfies readonly ApprovalMode[];

export interface Limits {
  approvalMode: ApprovalMode;
  chatApprovals: boolean;
  spendingLimit: Budget;
  maxRecipients: number;
}

/** A change of the limits: only the fields it names. */
export interface LimitsPatch {
  approvalMode?: ApprovalMode | undefined;
  chatApprovals?: boolean | undefined;
  spendingLimit?: { enabled?: boolean | undefined; perDayMicros?: number | undefined; perMonthMicros?: number | undefined } | undefined;
  maxRecipients?: number | undefined;
}

/** The field a change would loosen, as the caller named it. */
export type LooserField = 'approvalMode' | 'chatApprovals' | 'spendingLimit.enabled' | 'spendingLimit.perDayMicros' | 'spendingLimit.perMonthMicros' | 'maxRecipients';

export const DEFAULT_MAX_RECIPIENTS = 200;

export const DEFAULT_LIMITS: Limits = {
  approvalMode: 'ask_launches',
  chatApprovals: true,
  spendingLimit: DEFAULT_BUDGET,
  maxRecipients: DEFAULT_MAX_RECIPIENTS,
};

/** Where a person raises a limit or loosens the mode. Never a command: an assistant with a shell would run it. */
export const RAISE_LIMITS_HINT = 'a person raises limits in the web app (Settings, Sending & approvals)';
/** What a person does to loosen a sending setting that is no limit above (the time zone, a mailbox's daily cap). */
export const LOOSEN_POLICY_HINT = 'a person loosens this in the web app (Settings)';

type SettingsRow = Pick<
  typeof schema.workspaceSettings.$inferSelect,
  'aiBudget' | 'spendingLimitEnabled' | 'approvalMode' | 'chatApprovals' | 'launchLimits'
>;

const nonNegative = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);

/** The limits stored in a settings row (defaults for a missing row or missing fields). */
export function limitsOf(row: SettingsRow | undefined): Limits {
  if (!row) return { ...DEFAULT_LIMITS };
  const launch = (row.launchLimits ?? {}) as Record<string, unknown>;
  const mode = (APPROVAL_MODES as readonly string[]).includes(row.approvalMode) ? row.approvalMode : DEFAULT_LIMITS.approvalMode;
  return {
    approvalMode: mode,
    chatApprovals: row.chatApprovals,
    spendingLimit: budgetOf(row),
    maxRecipients: nonNegative(launch.maxRecipients, DEFAULT_LIMITS.maxRecipients),
  };
}

/** The columns `limitsOf` reads. */
export const settingsColumns = {
  aiBudget: schema.workspaceSettings.aiBudget,
  spendingLimitEnabled: schema.workspaceSettings.spendingLimitEnabled,
  approvalMode: schema.workspaceSettings.approvalMode,
  chatApprovals: schema.workspaceSettings.chatApprovals,
  launchLimits: schema.workspaceSettings.launchLimits,
};

/** The workspace's limits (the transaction is scoped to one workspace). */
export async function loadLimits(tx: Tx): Promise<Limits> {
  const [row] = await tx.select(settingsColumns).from(schema.workspaceSettings).limit(1);
  return limitsOf(row);
}

/** The columns that `next` changes; whatever else the two JSON columns hold stays. */
export function limitsColumns(row: Pick<SettingsRow, 'aiBudget' | 'launchLimits'> | undefined, next: LimitsPatch): Partial<typeof schema.workspaceSettings.$inferInsert> {
  const { enabled, perDayMicros, perMonthMicros } = next.spendingLimit ?? {};
  const amounts = { ...(perDayMicros !== undefined ? { perDayMicros } : {}), ...(perMonthMicros !== undefined ? { perMonthMicros } : {}) };
  return {
    ...(next.approvalMode !== undefined ? { approvalMode: next.approvalMode } : {}),
    ...(next.chatApprovals !== undefined ? { chatApprovals: next.chatApprovals } : {}),
    ...(enabled !== undefined ? { spendingLimitEnabled: enabled } : {}),
    ...(Object.keys(amounts).length > 0 ? { aiBudget: { ...((row?.aiBudget ?? {}) as Record<string, unknown>), ...amounts } } : {}),
    ...(next.maxRecipients !== undefined ? { launchLimits: { ...((row?.launchLimits ?? {}) as Record<string, unknown>), maxRecipients: next.maxRecipients } } : {}),
  };
}

/**
 * The first field of `next` that is looser than `current`, or null when `next` only keeps or tightens.
 * Mode order: ask_every < ask_launches < within_limits. Turning chat approvals on loosens; so does a higher
 * recipient limit. The spending limit: off is no limit, so switching it off loosens and switching it on never
 * does, whatever the amounts. Otherwise a higher amount loosens, also while the limit is off: it would wait
 * there for whoever switches it on.
 */
export function loosens(current: Limits, next: LimitsPatch): LooserField | null {
  if (next.approvalMode !== undefined && APPROVAL_MODES.indexOf(next.approvalMode) > APPROVAL_MODES.indexOf(current.approvalMode)) {
    return 'approvalMode';
  }
  if (next.chatApprovals === true && !current.chatApprovals) return 'chatApprovals';
  const [now, then] = [current.spendingLimit, next.spendingLimit ?? {}];
  if (now.enabled && then.enabled === false) return 'spendingLimit.enabled';
  if (now.enabled || then.enabled !== true) {
    if (then.perDayMicros !== undefined && then.perDayMicros > now.perDayMicros) return 'spendingLimit.perDayMicros';
    if (then.perMonthMicros !== undefined && then.perMonthMicros > now.perMonthMicros) return 'spendingLimit.perMonthMicros';
  }
  if (next.maxRecipients !== undefined && next.maxRecipients > current.maxRecipients) return 'maxRecipients';
  return null;
}

/** An assistant acting for the owner: an API key or OAuth client with role owner (`operator` is not the test). */
export function isOwnerAssistant(p: Principal): boolean {
  return (p.kind === 'api_key' || p.kind === 'oauth_client') && p.role === 'owner';
}

/**
 * An owner assistant that may approve in chat (the `approve` tool): the
 * owner's own OAuth sign-in (operator by role) or a key with the operator scope. A limited key the
 * owner handed to an integration keeps role owner but never approves.
 */
export function mayApproveInChat(p: Principal): boolean {
  return isOwnerAssistant(p) && p.operator === true;
}

/** A person signed in to the web app: the only principal that loosens limits over the executor. */
export function isWebSession(p: Principal): boolean {
  return p.kind === 'user' && p.via === 'web';
}

/** Refuses a loosening change from anything but a web session. */
export function assertMayLoosen(principal: Principal, field: string, hint: string = LOOSEN_POLICY_HINT): void {
  if (!isWebSession(principal)) throw loosenForbidden(field, hint);
}

export function loosenForbidden(field: string, hint: string): ZtrError {
  return new ZtrError('forbidden', `only a person may loosen "${field}"`, { field, hint });
}
