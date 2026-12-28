// The rules of each sending tool (`sending_rule`, 0045): when its messages go out, how many one person gets, its
// time zone and, for `email`, the address under the unsubscribe line. One rule per tool: Instantly, Smartlead and
// lemlist share the one of `sequencers`. Every value is optional; null means nobody set it.
import { eq, sql, type SQL } from 'drizzle-orm';
import { schema, type Tx } from '@ztr/db';
import { isValidTimeZone } from './quiet-hours.js';

export const SENDING_TOOLS = ['email', 'voyciv', 'sequencers', 'whatsapp', 'telegram', 'voice', 'linkedin-outreach'] as const;
export type SendingTool = (typeof SENDING_TOOLS)[number];

export function isSendingTool(v: unknown): v is SendingTool {
  return (SENDING_TOOLS as readonly unknown[]).includes(v);
}

/** Each tool as a person knows it: the name in its manifest. */
export const SENDING_TOOL_NAMES: Readonly<Record<SendingTool, string>> = {
  email: 'Email',
  voyciv: 'VoyCiv',
  sequencers: 'Cold Email',
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
  voice: 'Voice',
  'linkedin-outreach': 'LinkedIn outreach',
};

/** The tools that get a whole campaign and send it by themselves, in one daily range. */
export const HANDED_OVER_TOOLS: ReadonlySet<SendingTool> = new Set<SendingTool>(['voyciv', 'sequencers']);

/**
 * When messages go out, in whole local hours: from `start` (0-23) until `end` (1-24), over midnight when `end` is
 * before `start`; or at any time.
 */
export type SendingHours = { start: number; end: number } | 'any';

/** The hours of a tool nobody set: 08:00 to 20:00. */
export const DEFAULT_SENDING_HOURS = { start: 8, end: 20 } as const satisfies SendingHours;

export interface SendingRule {
  tool: SendingTool;
  timezone: string | null;
  hours: SendingHours | null;
  /** At most `max` messages to one person in `days` days. */
  messagesPerPerson: { max: number; days: number } | null;
  /** Printed under the unsubscribe line; only `email` has one. */
  postalAddress: string | null;
}

function wholeNumber(v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

function parseHours(v: unknown): SendingHours | null {
  if (v === 'any') return 'any';
  if (!v || typeof v !== 'object') return null;
  const { start, end } = v as { start?: unknown; end?: unknown };
  return wholeNumber(start, 0, 23) && wholeNumber(end, 1, 24) && start !== end ? { start, end } : null;
}

function parseMessagesPerPerson(v: unknown): SendingRule['messagesPerPerson'] {
  if (!v || typeof v !== 'object') return null;
  const { max, days } = v as { max?: unknown; days?: unknown };
  return wholeNumber(max, 0) && wholeNumber(days, 1) ? { max, days } : null;
}

/** The stored rule of `tool` in this workspace. A value that is missing or cannot be read is null. */
export async function loadSendingRule(tx: Tx, tool: SendingTool): Promise<SendingRule> {
  const [row] = await tx.select().from(schema.sendingRule).where(eq(schema.sendingRule.toolId, tool)).limit(1);
  return {
    tool,
    timezone: isValidTimeZone(row?.timezone) ? row.timezone : null,
    hours: parseHours(row?.hours),
    messagesPerPerson: parseMessagesPerPerson(row?.messagesPerPerson),
    postalAddress: row?.postalAddress?.trim() ? row.postalAddress : null,
  };
}

/** The hours of a rule, or the default when nobody set them. */
export function effectiveHours(rule: SendingRule): SendingHours {
  return rule.hours ?? { ...DEFAULT_SENDING_HOURS };
}

/** The hours that hold messages back, as `quietHoursAt` takes them; `[0, 0]` is never quiet. */
export function quietWindowOf(hours: SendingHours): [number, number] {
  return hours === 'any' ? [0, 0] : [hours.end % 24, hours.start];
}

/** When a tool may write, in words: "from 08:00 to 20:00", "at any time". */
export function sendingHoursText(hours: SendingHours): string {
  const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;
  return hours === 'any' ? 'at any time' : `from ${hh(hours.start)} to ${hh(hours.end)}`;
}

/**
 * The tool that sent (or sends) a dispatch: the sequencer it was handed to, else the tool a channel's provider names
 * (`whatsapp:whatsapp`), else `email`. The workspace's own mailbox (smtp, gmail, graph) is `email` even when that tool
 * is not installed. `senderToolSql` is the same rule in SQL.
 */
export function senderToolOf(d: { provider: string; sequencerToolId?: string | null }): string {
  const colon = d.provider.indexOf(':');
  return d.sequencerToolId || (colon < 0 ? '' : d.provider.slice(colon + 1)) || 'email';
}

/** `senderToolOf` over `dispatch d`. */
export const senderToolSql: SQL = sql`coalesce(
  nullif(d.sequencer_tool_id, ''),
  case when strpos(d.provider, ':') > 0 then nullif(substr(d.provider, strpos(d.provider, ':') + 1), '') end,
  'email'
)`;
