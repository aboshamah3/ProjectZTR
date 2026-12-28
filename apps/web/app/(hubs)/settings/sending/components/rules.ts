import type { ActionMap } from '@ztr/client';

export type Policy = ActionMap['policy.settings.get']['output'];
export type Limits = ActionMap['limits.get']['output'];
export type ApprovalMode = Limits['approvalMode'];
export type SendingRule = ActionMap['tools.sending_rules.get']['output'];
export type SendingToolId = ActionMap['tools.sending_rules.get']['input']['id'];

/** The tools that send messages, each with a rule of its own, in the order they are shown. */
export const SENDING_TOOLS = ['email', 'voyciv', 'sequencers', 'whatsapp', 'telegram', 'voice', 'linkedin-outreach'] as const satisfies readonly SendingToolId[];

export const MODE_TEXT: Record<ApprovalMode, { label: string; rule: string }> = {
  ask_every: {
    label: 'Ask me every time',
    rule: 'Every paid search, launch and message from your assistant waits for your approval.',
  },
  ask_launches: {
    label: 'Ask me before each launch',
    rule: 'Launches wait for your approval. A paid search runs without asking when ZTR can say what it will cost and no spending limit that is on stops it.',
  },
  within_limits: {
    label: 'Run within my limits',
    rule: 'Launches and paid searches start without asking when ZTR can say what they cost. A launch to more people than you set waits for you, and a spending limit that is on refuses what would go over it.',
  },
};

/** Rules that always hold, whatever is set here (enforced by the server for the web app and MCP). */
export const ALWAYS_RULES = [
  'A spending limit that is on refuses a paid search or launch that would go over it, in every mode.',
  'Whatever else your assistant wants to send, apart from a launch or one message to one person, always waits for a person. Starting to warm up a mailbox is an example.',
  'A reply that the AI in ZTR writes always waits for a person.',
  'Your assistant can make a rule stricter by itself. Only a person signed in here can loosen what is set on this page, and a looser rule for a sending tool needs a person’s yes.',
] as const;

/** The dearest single search among the modules, at the limits they come with (USD). A test compares it with their price lists. */
export const DEAREST_SEARCH_USD = 25;

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** What the number of people per launch does now: only one mode starts a launch without asking. */
export function peopleText({ approvalMode, maxRecipients }: Pick<Limits, 'approvalMode' | 'maxRecipients'>): string {
  return approvalMode === 'within_limits'
    ? `A launch to at most ${maxRecipients} ${maxRecipients === 1 ? 'person' : 'people'} can start without asking you.`
    : `People per launch without asking: ${maxRecipients}. This counts only with “${MODE_TEXT.within_limits.label}”; now every launch waits for you.`;
}

const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;

/**
 * "08:00 to 20:00 in the person’s own time zone (Europe/London when it is not known), no message limit",
 * "any time, at most 3 messages per person in 30 days". For email also the postal address under each message.
 */
export function sendingRuleText({
  id,
  effectiveHours: hours,
  effectiveTimezone: zone,
  messagesPerPerson: limit,
  postalAddress,
}: Pick<SendingRule, 'id' | 'effectiveHours' | 'effectiveTimezone' | 'messagesPerPerson' | 'postalAddress'>): string {
  const when = hours === 'any' ? 'any time' : `${hh(hours.start)} to ${hh(hours.end)} in the person’s own time zone (${zone} when it is not known)`;
  const rule = `${when}, ${limit ? `at most ${count(limit.max, 'message')} per person in ${count(limit.days, 'day')}` : 'no message limit'}`;
  if (id !== 'email') return rule;
  return postalAddress
    ? `${rule}. Postal address under each email: ${postalAddress.split('\n').join(', ')}.`
    : `${rule}. No postal address is set for the foot of your emails.`;
}

/** Dollars typed by a person to micro-USD; null when it is not a valid amount. */
export function dollarsToMicros(s: string): number | null {
  const t = s.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const micros = Math.round(Number(t) * 1_000_000);
  return micros <= 1_000_000_000_000 ? micros : null;
}

export function microsToDollars(m: number): string {
  const d = m / 1_000_000;
  return Number.isInteger(d) ? String(d) : d.toFixed(2);
}

/** True when `tz` is an IANA time zone this browser knows. */
export function validTimeZone(tz: string): boolean {
  if (!tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

/** The field a server refusal names (`details.field`, such as `spendingLimit.perDayMicros`, or `details.fields[0]`), if any. */
export function refusedField(e: unknown): string | null {
  const d = (e as { details?: unknown } | null)?.details as { field?: unknown; fields?: unknown } | undefined;
  if (typeof d?.field === 'string') return d.field;
  if (Array.isArray(d?.fields) && typeof d.fields[0] === 'string') return d.fields[0];
  return null;
}
