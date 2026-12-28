// `tools.sending_rules.get` and `tools.sending_rules.update`: the rule of one sending tool (gate/sending-rules.ts).
// A stricter rule works at once. A looser one is a person's: they set it in the web app, and from anywhere else it
// becomes a ticket that shows the rule of now and the new one, and is refused when the rule changed since.
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { LIVE_STATES } from '../campaigns/enrollment.js';
import { loadPolicySettings, type PolicySettings } from '../gate/gate.js';
import { effectiveTimeZone, isValidTimeZone, quietHoursAt } from '../gate/quiet-hours.js';
import {
  HANDED_OVER_TOOLS,
  SENDING_TOOLS,
  SENDING_TOOL_NAMES,
  effectiveHours,
  loadSendingRule,
  quietWindowOf,
  sendingHoursText,
  type SendingHours,
  type SendingRule,
  type SendingTool,
} from '../gate/sending-rules.js';
import { registerDirectCallRule, type RuleChange } from '../registry/approval.js';
import { emitEvent } from '../registry/events.js';
import { isWebSession } from '../usage/limits.js';

/** A typed postal address as it is stored and printed: one trimmed line per row, no blank lines or control characters. */
export function postalLines(v: string): string[] {
  return v
    .split(/[\r\n]+/)
    .map((l) => l.replace(/[\s\p{Cc}]+/gu, ' ').trim())
    .filter(Boolean);
}
/** Printed under the unsubscribe line (`email/headers.ts`); empty or null clears it. */
export const PostalAddress = z
  .string()
  .max(300)
  .refine((v) => postalLines(v).length === 0 || (postalLines(v).join(' ').length >= 10 && /\p{L}/u.test(v)), 'write the full postal address: street or PO box, city, postcode and country')
  .refine((v) => postalLines(v).length <= 6, 'use at most 6 lines for the postal address');

const Range = z.object({ start: z.number().int().min(0).max(23), end: z.number().int().min(1).max(24) }).strict();
const Hours = z.union([z.literal('any'), Range.refine((h) => h.start !== h.end, 'the hours need a start and an end that differ')]);
const MessagesPerPerson = z.object({ max: z.number().int().min(0).max(100), days: z.number().int().min(1).max(90) }).strict();
const Id = z.enum(SENDING_TOOLS);

export const SendingRulesGetInput = z.object({ id: Id }).strict();
export const SendingRulesUpdateInput = z
  .object({
    id: Id,
    timezone: z.string().min(1).max(100).refine(isValidTimeZone, 'unknown IANA time zone').nullable().optional(),
    hours: Hours.nullable().optional(),
    messagesPerPerson: MessagesPerPerson.nullable().optional(),
    postalAddress: PostalAddress.nullable().optional(),
  })
  .strict();
const HoursView = z.union([z.literal('any'), z.object({ start: z.number().int(), end: z.number().int() })]);
export const SendingRulesView = z.object({
  id: Id,
  /** What somebody set; null is the default. */
  timezone: z.string().nullable(),
  hours: HoursView.nullable(),
  /** What counts: the hours, and the zone they are read in for a person whose own time zone is not known. */
  effectiveHours: HoursView,
  effectiveTimezone: z.string(),
  messagesPerPerson: z.object({ max: z.number().int(), days: z.number().int() }).nullable(),
  postalAddress: z.string().nullable(),
  /** Nobody set anything on this tool. */
  isDefault: z.boolean(),
  note: z.string().optional(),
});

type UpdateInput = z.output<typeof SendingRulesUpdateInput>;

export const SETTINGS_UPDATED = 'policy.settings.updated';

/**
 * True while nobody has chosen the workspace's time zone. The stored default is `UTC`, never null, so the
 * row must still look untouched (that zone, no motion from the setup) and no earlier update may have
 * named a time zone: an owner who confirmed UTC chose it, and clearing the motion does not reopen it.
 */
export async function timeZoneNeverSet(tx: Tx, current: Pick<PolicySettings, 'timezone' | 'motion'>): Promise<boolean> {
  if (current.timezone !== 'UTC' || current.motion !== null) return false;
  const e = schema.event;
  const [chosen] = await tx
    .select({ id: e.id })
    .from(e)
    .where(and(eq(e.type, SETTINGS_UPDATED), sql`${e.payload}->'changed' ? 'timezone'`))
    .limit(1);
  return chosen === undefined;
}

/** One change of a rule at a time, also while it has no row yet. Held until the transaction ends. */
async function lockRule(tx: Tx, tool: SendingTool): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('sending-rule:' || current_setting('app.workspace_id') || ':' || ${tool}, 0))`);
}

interface Zoned extends SendingRule {
  /** The tool's time zone, else the workspace's, else UTC. */
  zone: string;
}

const zoned = (rule: SendingRule, workspaceZone: string): Zoned => ({ ...rule, zone: effectiveTimeZone(rule.timezone, workspaceZone) });

/** The rule of now (locked) and the rule this call would leave. Refuses what this tool cannot have. */
async function planned(tx: Tx, input: UpdateInput): Promise<{ now: Zoned; next: Zoned; zoneInForce: boolean }> {
  if (input.postalAddress !== undefined && input.id !== 'email') {
    throw new ZtrError('invalid_input', 'Only Email has a postal address.', { fields: ['postalAddress'] });
  }
  const { hours } = input;
  if (HANDED_OVER_TOOLS.has(input.id) && hours && hours !== 'any' && hours.end < hours.start) {
    throw new ZtrError('invalid_input', 'This tool sends by itself and needs one range within a day, for example 8 to 20.', { fields: ['hours'] });
  }
  await lockRule(tx, input.id);
  const settings = await loadPolicySettings(tx);
  const rule = await loadSendingRule(tx, input.id);
  const next: SendingRule = {
    ...rule,
    ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
    ...(hours !== undefined ? { hours } : {}),
    ...(input.messagesPerPerson !== undefined ? { messagesPerPerson: input.messagesPerPerson } : {}),
    ...(input.postalAddress !== undefined ? { postalAddress: postalLines(input.postalAddress ?? '').join('\n') || null } : {}),
  };
  return {
    now: zoned(rule, settings.timezone),
    next: zoned(next, settings.timezone),
    zoneInForce: rule.timezone !== null || !(await timeZoneNeverSet(tx, settings)),
  };
}

/** The local hours in which a tool with these hours may write. */
function openHours(hours: SendingHours): number[] {
  const quiet = quietWindowOf(hours);
  return Array.from({ length: 24 }, (_, h) => h).filter((h) => !quietHoursAt(new Date(Date.UTC(2026, 0, 1, h)), 'UTC', quiet).quiet);
}

/** True when a message could go out under `next` that `now` holds back. */
function loosens({ now, next, zoneInForce }: Awaited<ReturnType<typeof planned>>): boolean {
  const open = new Set(openHours(effectiveHours(now)));
  if (openHours(effectiveHours(next)).some((h) => !open.has(h))) return true;
  if (zoneInForce && next.zone !== now.zone) return true;
  const [a, b] = [now.messagesPerPerson, next.messagesPerPerson];
  return a !== null && (b === null || b.max > a.max || b.days < a.days);
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Both rules in words, only what changes: "Cold Email may write from 08:00 to 20:00". */
function changeWords(now: Zoned, next: Zoned): RuleChange {
  const name = SENDING_TOOL_NAMES[now.tool];
  const zoneChanges = now.zone !== next.zone;
  const hoursChange = zoneChanges || sendingHoursText(effectiveHours(now)) !== sendingHoursText(effectiveHours(next));
  const limit = (r: Zoned) => (r.messagesPerPerson ? `at most ${count(r.messagesPerPerson.max, 'message')} in ${count(r.messagesPerPerson.days, 'day')}` : 'any number of messages');
  const limitChanges = limit(now) !== limit(next);
  const words = (r: Zoned) => {
    const parts = [
      ...(hoursChange ? [`write ${sendingHoursText(effectiveHours(r))}${zoneChanges ? ` (time zone ${r.zone})` : ''}`] : []),
      ...(limitChanges ? [`send one person ${limit(r)}`] : []),
    ];
    return `${name} may ${parts.join(' and ')}`;
  };
  const address = now.postalAddress === next.postalAddress ? '' : next.postalAddress === null ? ', without a postal address' : ', with a new postal address';
  return { title: hoursChange ? `Change when ${name} may write` : `Change how often ${name} may write to one person`, from: words(now), to: `${words(next)}${address}` };
}

/** What a ticket holds of the rule it was made under. The postal address decides nothing and stays out. */
const basisOf = (r: Zoned) => ({ timezone: r.zone, hours: effectiveHours(r), messagesPerPerson: r.messagesPerPerson });

/** Whether `tool` still has messages in hand: a launch it runs, or an enrolment handed to it. */
async function stillSending(tx: Tx, tool: SendingTool): Promise<boolean> {
  const res = await tx.execute<{ busy: boolean }>(sql`
    select exists (
      select 1 from campaign_launch l
      where l.status in ('running', 'paused') and l.senders @> ${JSON.stringify([{ via: 'tool', toolId: tool }])}::jsonb
    ) or exists (
      select 1 from dispatch d join enrollment e on e.id = d.enrollment_id
      where d.state = 'delegated' and d.sequencer_tool_id = ${tool}
        and e.state in (${sql.join(LIVE_STATES.map((s) => sql`${s}`), sql`, `)})
    ) as busy`);
  return res.rows[0]?.busy === true;
}

function view(r: Zoned): z.output<typeof SendingRulesView> {
  return {
    id: r.tool,
    timezone: r.timezone,
    hours: r.hours,
    effectiveHours: effectiveHours(r),
    effectiveTimezone: r.zone,
    messagesPerPerson: r.messagesPerPerson,
    postalAddress: r.postalAddress,
    isDefault: r.timezone === null && r.hours === null && r.messagesPerPerson === null && r.postalAddress === null,
  };
}

/** `tools.sending_rules.get`, `tools.sending_rules.update`. */
export function sendingRulesActions(): ActionDef<any, any>[] {
  const get = defineAction({
    id: 'tools.sending_rules.get',
    version: 1,
    title: 'Get sending rules',
    description:
      'When one sending tool may write, how many messages one person gets from it, its time zone, and for email the postal address under the unsubscribe line. `hours: null` means nobody set them: `effectiveHours` is what counts (08:00 to 20:00 in the time zone of the person, else `effectiveTimezone`).',
    input: SendingRulesGetInput,
    output: SendingRulesView,
    effects: ['read'],
    permissions: [],
    idempotent: true,
    async handler(ctx, { id }) {
      return view(zoned(await loadSendingRule(ctx.tx, id), (await loadPolicySettings(ctx.tx)).timezone));
    },
  });

  const update = defineAction({
    id: 'tools.sending_rules.update',
    version: 1,
    title: 'Change sending rules',
    description:
      'Changes the rule of one sending tool; what is left out stays, null goes back to the default (08:00 to 20:00, no message limit, the time zone of the workspace, no address). `hours` are whole local hours, { start: 0-23, end: 1-24 }, over midnight when the end is before the start, or "any"; `messagesPerPerson` is { max, days }. A stricter rule works at once. A looser one (more hours, a higher or no message limit, another time zone) waits for a yes unless a person sets it in the web app. `postalAddress` is only for email: the address the person gives you, never a made-up one.',
    input: SendingRulesUpdateInput,
    output: SendingRulesView,
    effects: ['write'],
    permissions: ['policy:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const { now, next } = await planned(ctx.tx, input);
      const fields = ['timezone', 'hours', 'messagesPerPerson', 'postalAddress'] as const;
      const changed = fields.filter((f) => JSON.stringify(now[f]) !== JSON.stringify(next[f]));
      if (changed.length > 0) {
        const { timezone, hours, messagesPerPerson, postalAddress } = next;
        const set = { timezone, hours, messagesPerPerson, postalAddress };
        const t = schema.sendingRule;
        await ctx.tx
          .insert(t)
          .values({ workspaceId: ctx.workspaceId, toolId: input.id, ...set })
          .onConflictDoUpdate({ target: [t.workspaceId, t.toolId], set: { ...set, updatedAt: ctx.now() } });
        await emitEvent(ctx.tx, ctx.workspaceId, {
          type: 'tools.sending_rules.updated',
          actor: ctx.principal.id,
          payload: { toolId: input.id, changed, via: ctx.principal.via },
        });
      }
      const handedOver = HANDED_OVER_TOOLS.has(input.id) && (await stillSending(ctx.tx, input.id));
      return { ...view(next), ...(handedOver ? { note: 'Campaigns that were already handed over keep the old hours.' } : {}) };
    },
  });

  registerDirectCallRule(
    update,
    async (tx, raw, principal) => {
      const plan = await planned(tx, raw as UpdateInput);
      if (isWebSession(principal)) return null;
      return loosens(plan) ? { ask: 'loosens_rule', change: changeWords(plan.now, plan.next), basis: basisOf(plan.now) } : 'run';
    },
    { basis: async (tx, raw) => basisOf((await planned(tx, raw as UpdateInput)).now), directOnly: true },
  );

  return [get, update];
}
