// Policy gate: decides whether a message may go to a person's contact point now.
//
// The gate loads one context and runs an ordered list of checks. Each check declares the points
// it applies to. Later tasks add their checks to GATE_CHECKS below (budget_exhausted in 6.4,
// dns_failed in 7.1, account_unhealthy in 7.2) without changing evaluateGate.
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { isUuid, resolveEntityId } from '../people/people.js';
import { livePermission, personAliases, type PermissionEvent, type Purpose } from '../permission/ledger.js';
import { isSuppressed } from '../permission/suppression.js';
import { checkBudget } from '../usage/breaker.js';
import { countAccountSends, countPersonSends } from './caps.js';
import { effectiveTimeZone, quietHoursAt, startOfLocalDay } from './quiet-hours.js';
import { reason, type GateReason, type GateReasonEntry } from './reasons.js';
import { SENDING_TOOL_NAMES, effectiveHours, loadSendingRule, quietWindowOf, sendingHoursText, type SendingRule, type SendingTool } from './sending-rules.js';
import { contactMatchesChannel, isChannel, toolOfChannel, wrongContactPoint, type Channel, type NonEmailChannel } from './channels.js';

export type { GateReason, GateReasonEntry } from './reasons.js';
export type { Channel, NonEmailChannel } from './channels.js';

export type GatePoint = 'collect' | 'enroll' | 'execute';

/** What a transport's optional `preflight` (Transport in @ztr/sdk) answers. */
export type TransportPreflightResult = { ok: true } | { ok: false; reason: 'window_closed' | 'not_initiated' };

/**
 * The transport a send resolved to. For a non-email channel with a `preflight`, the gate calls it
 * (already bound to the provider's ctx by the caller) and blocks with the reason it returns; a
 * preflight that throws or answers anything else blocks too (fail closed). Email never preflights.
 */
/** What the gate hands a transport's preflight: the recipient and, when the caller has one, the message. */
export interface TransportPreflightInput {
  to: string;
  personId?: string;
  body?: string;
  subject?: string;
}

export interface GateTransport {
  /** The transport's channel, e.g. `whatsapp` or `telegram`; must equal the query's channel. */
  channel: Channel;
  preflight?: (i: TransportPreflightInput) => Promise<TransportPreflightResult>;
}

interface GateQueryBase {
  personId: string;
  contactPointId: string;
  purpose: Purpose;
  channelAccountId?: string;
  /** The tool that sends, whose rule holds; without it the channel's own tool, `email` for email. */
  sendingTool?: SendingTool;
  at: Date;
  costMicros?: number;
  /**
   * The message to be sent (dispatch text and subject), passed only to the transport's preflight so
   * it can judge content (e.g. a WhatsApp template outside the 24-hour window). No other rule reads it.
   */
  message?: { body: string; subject?: string };
}

/**
 * What the gate decides on. A non-email query must carry the transport it will send through
 * (`transport` is required by the type); untyped callers that omit it, or whose transport is for
 * another channel, are blocked with `transport_required` at run time.
 */
export type GateQuery =
  | (GateQueryBase & { channel: 'email'; transport?: GateTransport })
  | (GateQueryBase & { channel: NonEmailChannel; transport: GateTransport });

export interface GateResult {
  allowed: boolean;
  reasons: GateReasonEntry[];
  deferUntil?: Date;
}

export interface PolicySettings {
  timezone: string;
  motion: string | null;
  agentMayApproveOutbound: boolean;
  secretEntry: 'secure_link' | 'direct';
  /** The time zone before the latest change, when it changed within the last two days (`capDayStart`). */
  previousTimezone?: { tz: string; changedAt: Date } | null;
}

/** Event recorded when the workspace time zone changes (`policy.settings.update`): `{ from, to }`. */
export const TIMEZONE_CHANGED = 'policy.timezone_changed';

/**
 * Where a mailbox's "today" starts for its daily cap. Normally the start of the local
 * day in the workspace time zone; on the day the time zone changed, the earlier of that and the
 * start of the old zone's day, so a time zone change never hands a mailbox a fresh daily cap.
 */
export function capDayStart(now: Date, s: Pick<PolicySettings, 'timezone' | 'previousTimezone'>): Date {
  const start = startOfLocalDay(now, effectiveTimeZone(null, s.timezone));
  const prev = s.previousTimezone;
  if (!prev) return start;
  const tz = effectiveTimeZone(null, prev.tz);
  const oldNow = startOfLocalDay(now, tz);
  if (oldNow.getTime() !== startOfLocalDay(prev.changedAt, tz).getTime()) return start;
  return oldNow < start ? oldNow : start;
}

/** Workspace policy settings with defaults filled in (a workspace may have no settings row yet). */
export async function loadPolicySettings(tx: Tx): Promise<PolicySettings> {
  const [row] = await tx.select().from(schema.workspaceSettings).limit(1);
  return {
    timezone: row?.timezone ?? 'UTC',
    motion: row?.motion ?? null,
    agentMayApproveOutbound: row?.agentMayApproveOutbound ?? false,
    secretEntry: row?.secretEntry ?? 'direct',
    previousTimezone: await previousTimezone(tx),
  };
}

async function previousTimezone(tx: Tx): Promise<{ tz: string; changedAt: Date } | null> {
  const e = schema.event;
  const [row] = await tx
    .select({ payload: e.payload, at: e.occurredAt })
    .from(e)
    .where(and(eq(e.type, TIMEZONE_CHANGED), gt(e.occurredAt, sql`now() - interval '2 days'`)))
    .orderBy(desc(e.occurredAt))
    .limit(1);
  const from = (row?.payload as { from?: unknown } | null | undefined)?.from;
  return row && typeof from === 'string' ? { tz: from, changedAt: row.at } : null;
}

type Person = typeof schema.person.$inferSelect;
type ContactPoint = typeof schema.contactPoint.$inferSelect;
type ChannelAccount = typeof schema.channelAccount.$inferSelect;

export interface GateContext {
  tx: Tx;
  point: GatePoint;
  q: GateQuery;
  person: Person;
  personIds: string[];
  contactPoint: ContactPoint;
  account: ChannelAccount | null;
  settings: PolicySettings;
  /** The rule of the tool that sends. */
  rule: SendingRule;
  /** The zone its hours are read in: the person's, else the tool's, else the workspace's, else UTC. */
  timeZone: string;
  permission: PermissionEvent | null;
}

interface CheckOutcome {
  reasons: GateReasonEntry[];
  deferUntil?: Date;
  /** Stop evaluating further checks (nothing else is meaningful). */
  final?: boolean;
}

export interface GateCheck {
  name: string;
  points: readonly GatePoint[];
  run(c: GateContext): Promise<CheckOutcome | null>;
}

const ALL: readonly GatePoint[] = ['collect', 'enroll', 'execute'];
const one = (code: GateReason, message?: string): CheckOutcome => ({ reasons: [reason(code, message)] });

/** Ordered checks. Append new checks here; evaluateGate stays unchanged. */
export const GATE_CHECKS: GateCheck[] = [
  {
    name: 'erased',
    points: ALL,
    async run(c) {
      return c.person.erasedAt ? { ...one('erased'), final: true } : null;
    },
  },
  {
    // Fail closed for untyped callers (MCP/JSON, casts): a non-email send without the transport it
    // goes through, or with a transport of another channel, never passes.
    name: 'transport_required',
    points: ALL,
    async run(c) {
      if (c.q.channel === 'email') return null;
      const t = (c.q as { transport?: { channel?: unknown } }).transport;
      if (!t || typeof t !== 'object') {
        return one('transport_required', `A ${c.q.channel} send must name the transport it goes through; none was given, so it is blocked.`);
      }
      if (t.channel !== c.q.channel) {
        return one(
          'transport_required',
          `The transport is for "${String(t.channel)}" but the send is on ${c.q.channel}, so it is blocked.`,
        );
      }
      return null;
    },
  },
  {
    name: 'suppressed',
    points: ALL,
    async run(c) {
      return (await isSuppressed(c.tx, c.q.channel, c.contactPoint.valueCanonical)) ? one('suppressed') : null;
    },
  },
  {
    name: 'invalid_address',
    points: ALL,
    async run(c) {
      return c.contactPoint.verificationState === 'invalid' ? one('invalid_address') : null;
    },
  },
  {
    // Cold email goes to business contacts of every country: following the law there is up to the person
    // who sends. The country of a contact decides nothing here.
    name: 'permission',
    points: ALL,
    async run(c) {
      if (c.permission) return null;
      // Cold outreach is email-only: every other channel needs a live grant for that channel and
      // purpose.
      if (c.q.channel !== 'email') {
        return one('no_permission', `There is no live ${c.q.channel} permission for this purpose; ${c.q.channel} needs one (cold B2B outreach is email-only).`);
      }
      return c.person.motion === 'b2b_prospecting' ? null : one('no_permission');
    },
  },
  {
    name: 'quiet_hours',
    points: ['execute'],
    async run(c) {
      const hours = effectiveHours(c.rule);
      const r = quietHoursAt(c.q.at, c.timeZone, quietWindowOf(hours));
      if (!r.quiet) return null;
      return {
        reasons: [
          reason(
            'quiet_hours',
            `${SENDING_TOOL_NAMES[c.rule.tool]} may write ${sendingHoursText(hours)} (${c.timeZone}); the message waits until ${r.deferUntil!.toISOString()}, it is not dropped.`,
          ),
        ],
        deferUntil: r.deferUntil,
      };
    },
  },
  {
    name: 'frequency_cap',
    points: ['enroll', 'execute'],
    async run(c) {
      const full = await messageLimitReason(c.tx, c.rule, c.personIds, c.q.at);
      return full && { reasons: [full] };
    },
  },
  {
    name: 'dns_failed',
    points: ALL,
    async run(c) {
      const dns = (c.account?.health as { dns?: { mx?: boolean; spf?: string } } | null | undefined)?.dns;
      if (!dns) return null;
      return dns.mx === false || dns.spf === 'missing' ? one('dns_failed') : null;
    },
  },
  {
    name: 'account_unhealthy',
    points: ALL,
    async run(c) {
      if (!c.account) return null;
      if (c.account.status === 'disconnected') {
        return one('account_unhealthy', `The mailbox ${c.account.address} is disconnected (its login keeps failing).`);
      }
      if (c.account.status === 'needs_reauth') {
        return one('account_unhealthy', `The mailbox ${c.account.address} must be reconnected (its sign-in expired or was revoked).`);
      }
      if (c.account.status === 'paused') return one('account_unhealthy', `The mailbox ${c.account.address} is paused.`);
      const smtp = (c.account.health as { smtp?: string } | null | undefined)?.smtp;
      if (smtp === 'failed') return one('account_unhealthy', `The mailbox ${c.account.address} failed its last SMTP check.`);
      return null;
    },
  },
  {
    name: 'account_cap',
    points: ['execute'],
    async run(c) {
      if (!c.account) return null;
      const since = capDayStart(c.q.at, c.settings);
      const n = await countAccountSends(c.tx, c.account.id, since);
      if (n < c.account.dailyCap) return null;
      return one(
        'account_cap',
        `The mailbox has ${n} message(s) sent or reserved today; its daily cap is ${c.account.dailyCap}.`,
      );
    },
  },
  {
    name: 'budget_exhausted',
    points: ['enroll', 'execute'],
    async run(c) {
      if (!c.q.costMicros) return null;
      const r = await checkBudget(c.tx, { kind: 'provider', costMicros: c.q.costMicros, now: c.q.at });
      if (r.ok) return null;
      const which = { per_run: 'per-run', per_hour: 'hourly', per_day: 'daily', per_month: 'monthly', exec_budget: 'approved' }[r.reason!];
      return one('budget_exhausted', `This send would exceed the ${which} spending limit.`);
    },
  },
  {
    name: 'transport_preflight',
    points: ALL,
    async run(c) {
      const t = c.q.transport;
      // PE0-D behaviour: any non-email transport with a preflight is asked. A non-email query whose
      // transport is missing or for another channel is already blocked by `transport_required`.
      if (!t || t.channel === 'email' || !t.preflight) return null;
      let r: TransportPreflightResult;
      try {
        const m = c.q.message;
        r = await t.preflight({
          to: c.contactPoint.valueCanonical,
          personId: c.person.id,
          ...(m ? { body: m.body, ...(m.subject ? { subject: m.subject } : {}) } : {}),
        });
      } catch {
        return one('window_closed', `The ${t.channel} transport could not confirm that a message is allowed now, so the send is blocked.`);
      }
      if (r && r.ok === true) return null;
      const code = r && r.ok === false && (r.reason === 'not_initiated' || r.reason === 'window_closed') ? r.reason : 'window_closed';
      return one(code);
    },
  },
];

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The `frequency_cap` reason when the rule's tool already sent (or reserved) its messages per person to `personIds`, else null. */
async function messageLimitReason(tx: Tx, rule: SendingRule, personIds: string[], at: Date): Promise<GateReasonEntry | null> {
  const limit = rule.messagesPerPerson;
  if (!limit) return null;
  const n = await countPersonSends(tx, personIds, new Date(at.getTime() - limit.days * 86_400_000), rule.tool);
  if (n < limit.max) return null;
  return reason(
    'frequency_cap',
    `${SENDING_TOOL_NAMES[rule.tool]} has sent this person ${plural(n, 'message')} in the last ${plural(limit.days, 'day')}; its limit is ${limit.max}.`,
  );
}

/**
 * Re-checks the messages per person of `tool` for `personId` and everybody merged into them at `at`: the
 * `frequency_cap` reason when the limit is reached, else null (also when the tool has none). `sendDispatch` calls it
 * again under the person's lock (`lockPersonSends`), after the gate ran without it, so two concurrent sends to one
 * person cannot both pass a limit of one.
 */
export async function frequencyCapReason(tx: Tx, personId: string, at: Date, tool: SendingTool): Promise<GateReasonEntry | null> {
  const rule = await loadSendingRule(tx, tool);
  if (!rule.messagesPerPerson) return null;
  return messageLimitReason(tx, rule, await personAliases(tx, await resolveEntityId(tx, 'person', personId)), at);
}

/**
 * Makes sends to one person take turns until the transaction ends. Contacts merged into one share the lock, whichever
 * id a message carries: it is taken on the person they became.
 */
export async function lockPersonSends(tx: Tx, personId: string): Promise<void> {
  const canonical = await resolveEntityId(tx, 'person', personId);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`dispatch-person:${canonical}`}, 0))`);
}

async function loadContext(tx: Tx, point: GatePoint, q: GateQuery): Promise<GateContext> {
  if (!isChannel(q.channel)) {
    throw new ZtrError('invalid_input', `unsupported channel "${String(q.channel)}"`, { fields: ['channel'] });
  }
  if (!isUuid(q.personId)) throw new ZtrError('not_found', `person "${q.personId}" not found`);
  const personId = await resolveEntityId(tx, 'person', q.personId);
  const [person] = await tx.select().from(schema.person).where(eq(schema.person.id, personId));
  if (!person) throw new ZtrError('not_found', `person "${q.personId}" not found`);
  const personIds = await personAliases(tx, personId);

  const cpNotFound = () => new ZtrError('not_found', `contact point "${q.contactPointId}" not found`);
  if (!isUuid(q.contactPointId)) throw cpNotFound();
  const [contactPoint] = await tx.select().from(schema.contactPoint).where(eq(schema.contactPoint.id, q.contactPointId));
  if (!contactPoint) throw cpNotFound();
  if (!personIds.includes(contactPoint.personId)) {
    throw new ZtrError('invalid_input', 'contact point does not belong to this person', { fields: ['contactPointId'] });
  }
  if (!contactMatchesChannel(contactPoint, q.channel)) throw wrongContactPoint(q.channel);

  let account: ChannelAccount | null = null;
  if (q.channelAccountId !== undefined) {
    const aNotFound = () => new ZtrError('not_found', `channel account "${q.channelAccountId}" not found`);
    if (!isUuid(q.channelAccountId)) throw aNotFound();
    const [row] = await tx.select().from(schema.channelAccount).where(eq(schema.channelAccount.id, q.channelAccountId));
    if (!row) throw aNotFound();
    account = row;
  }

  const settings = await loadPolicySettings(tx);
  const rule = await loadSendingRule(tx, q.sendingTool ?? toolOfChannel(q.channel));
  const permission = person.erasedAt
    ? null
    : await livePermission(tx, {
        personId,
        contactPointId: contactPoint.id,
        channel: q.channel,
        purpose: q.purpose,
        at: q.at,
      });

  return {
    tx,
    point,
    q,
    person,
    personIds,
    contactPoint,
    account,
    settings,
    rule,
    timeZone: effectiveTimeZone(person.timezone, rule.timezone, settings.timezone),
    permission,
  };
}

/**
 * Runs every check that applies at `point`. Blocked results list all reasons found; a
 * `quiet_hours` reason comes with `deferUntil` (callers defer, not drop).
 */
export async function evaluateGate(tx: Tx, point: GatePoint, q: GateQuery): Promise<GateResult> {
  // An erased person may have lost their contact points: answer before loading them.
  if (isUuid(q.personId)) {
    const personId = await resolveEntityId(tx, 'person', q.personId);
    const [p] = await tx
      .select({ erasedAt: schema.person.erasedAt })
      .from(schema.person)
      .where(eq(schema.person.id, personId));
    if (p?.erasedAt) return { allowed: false, reasons: [reason('erased')] };
  }
  const c = await loadContext(tx, point, q);
  const reasons: GateReasonEntry[] = [];
  let deferUntil: Date | undefined;
  for (const check of GATE_CHECKS) {
    if (!check.points.includes(point)) continue;
    const out = await check.run(c);
    if (!out) continue;
    reasons.push(...out.reasons);
    if (out.deferUntil && (!deferUntil || out.deferUntil > deferUntil)) deferUntil = out.deferUntil;
    if (out.final) break;
  }
  return deferUntil ? { allowed: reasons.length === 0, reasons, deferUntil } : { allowed: reasons.length === 0, reasons };
}
