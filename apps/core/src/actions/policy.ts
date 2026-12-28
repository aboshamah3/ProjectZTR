import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { TIMEZONE_CHANGED, evaluateGate, loadPolicySettings } from '../gate/gate.js';
import { isValidTimeZone } from '../gate/quiet-hours.js';
import { GATE_REASONS, reason, type GateReason } from '../gate/reasons.js';
import { effectiveHours, loadSendingRule, quietWindowOf } from '../gate/sending-rules.js';
import { isUuid, resolveEntityId } from '../people/people.js';
import { assertMayLoosen } from '../usage/limits.js';
import { SETTINGS_UPDATED, timeZoneNeverSet } from './sending-rules.js';

const REASON_CODES = Object.keys(GATE_REASONS) as [GateReason, ...GateReason[]];
const Hour = z.number().int().min(0).max(23);

export const PolicyExplainInput = z.object({
  personId: z.string().min(1),
  contactPointId: z.uuid().optional(),
  channel: z.literal('email').default('email'),
  purpose: z.enum(['marketing', 'service', 'requested_reply']).default('marketing'),
  channelAccountId: z.uuid().optional(),
  point: z.enum(['collect', 'enroll', 'execute']).default('execute'),
  at: z.coerce.date().optional(),
});
export const PolicyExplainOutput = z.object({
  personId: z.string(),
  contactPointId: z.string().nullable(),
  point: z.enum(['collect', 'enroll', 'execute']),
  allowed: z.boolean(),
  reasons: z.array(z.object({ code: z.enum(REASON_CODES), message: z.string(), unblock: z.string(), plain: z.string().optional() })),
  deferUntil: z.date().optional(),
});

export const PolicySettingsView = z.object({
  timezone: z.string(),
  motion: z.string().nullable(),
  /** Only for the installed versions of the VoyCiv module, which read its sending hours here. */
  quietHours: z.object({ start: Hour, end: Hour }),
  agentMayApproveOutbound: z.boolean(),
  secretEntry: z.enum(['secure_link', 'direct']),
});
export const PolicySettingsGetInput = z.object({});

export const PolicySettingsUpdateInput = z
  .object({
    timezone: z.string().min(1).max(100).refine(isValidTimeZone, 'unknown IANA time zone').optional(),
    motion: z.enum(['b2b_prospecting', 'opt_in']).nullable().optional(),
    agentMayApproveOutbound: z.boolean().optional(),
    secretEntry: z.enum(['secure_link', 'direct']).optional(),
  })
  .strict();

/**
 * VoyCiv's hours the way the installed VoyCiv module (1.4.5) reads them: it opens from `end` to `start`, both 0 to 23.
 * A day that ends at midnight, and "any time", therefore close one hour early; a `start` of 0 would leave it no hour.
 */
async function voycivQuietHours(tx: Tx): Promise<{ start: number; end: number }> {
  const [start, end] = quietWindowOf(effectiveHours(await loadSendingRule(tx, 'voyciv')));
  return { start: start === 0 ? 23 : start, end };
}

async function view(tx: Tx): Promise<z.output<typeof PolicySettingsView>> {
  const s = await loadPolicySettings(tx);
  return {
    timezone: s.timezone,
    motion: s.motion,
    quietHours: await voycivQuietHours(tx),
    agentMayApproveOutbound: s.agentMayApproveOutbound,
    secretEntry: s.secretEntry,
  };
}

/** `policy.explain`, `policy.settings.get`, `policy.settings.update`. */
export function policyActions(): ActionDef<any, any>[] {
  const explain = defineAction({
    id: 'policy.explain',
    version: 1,
    title: 'Explain policy',
    description:
      'Explains whether the gate would let a message go to a person now, listing every blocking reason with what would unblock it.',
    input: PolicyExplainInput,
    output: PolicyExplainOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      if (!isUuid(input.personId)) throw new ZtrError('not_found', `person "${input.personId}" not found`);
      const personId = await resolveEntityId(ctx.tx, 'person', input.personId);
      let contactPointId = input.contactPointId ?? null;
      if (!contactPointId) {
        const cp = schema.contactPoint;
        const [row] = await ctx.tx
          .select({ id: cp.id })
          .from(cp)
          .where(and(eq(cp.personId, personId), eq(cp.kind, 'email')))
          .orderBy(asc(cp.createdAt))
          .limit(1);
        contactPointId = row?.id ?? null;
      }
      const at = input.at ?? ctx.now();
      if (!contactPointId) {
        const [p] = await ctx.tx
          .select({ id: schema.person.id, erasedAt: schema.person.erasedAt })
          .from(schema.person)
          .where(eq(schema.person.id, personId));
        if (!p) throw new ZtrError('not_found', `person "${input.personId}" not found`);
        const r = p.erasedAt ? reason('erased') : reason('invalid_address', 'The person has no email address.');
        return { personId, contactPointId: null, point: input.point, allowed: false, reasons: [r] };
      }
      const result = await evaluateGate(ctx.tx, input.point, {
        personId,
        contactPointId,
        channel: input.channel,
        purpose: input.purpose,
        ...(input.channelAccountId ? { channelAccountId: input.channelAccountId } : {}),
        at,
      });
      return { personId, contactPointId, point: input.point, ...result };
    },
  });

  const get = defineAction({
    id: 'policy.settings.get',
    version: 1,
    title: 'Get policy settings',
    description:
      'The settings for the whole workspace: time zone, motion, whether agents may approve outbound messages, and how keys are entered (secretEntry). `quietHours` is there only for installed versions of the VoyCiv module: it is when VoyCiv may not write. The hours, the message limit, the time zone and the postal address of each sending tool are in tools.sending_rules.get.',
    input: PolicySettingsGetInput,
    output: PolicySettingsView,
    effects: ['read'],
    permissions: [],
    idempotent: true,
    async handler(ctx) {
      return view(ctx.tx);
    },
  });

  const update = defineAction({
    id: 'policy.settings.update',
    version: 1,
    title: 'Update policy settings',
    description:
      'Admin only: changes the settings for the whole workspace. "agentMayApproveOutbound" can only be changed from the web app, and "secretEntry" can only be set to "direct" there. The first time zone can be set from anywhere; a later change is a person\'s, in the web app. Sending hours, message limits and the postal address belong to each sending tool: tools.sending_rules.update.',
    input: PolicySettingsUpdateInput,
    output: PolicySettingsView,
    effects: ['admin', 'write'],
    permissions: ['policy:manage'],
    idempotent: false,
    async handler(ctx, input) {
      if (input.agentMayApproveOutbound !== undefined && ctx.principal.via !== 'web') {
        throw new ZtrError('forbidden', '"agentMayApproveOutbound" can only be changed from the web app', {
          fields: ['agentMayApproveOutbound'],
        });
      }
      // An assistant may hand key entry back to people, but only a person opens it up again.
      if (input.secretEntry === 'direct' && ctx.principal.via !== 'web') {
        throw new ZtrError('forbidden', 'letting assistants save keys ("secretEntry": "direct") can only be switched on from the web app', {
          fields: ['secretEntry'],
        });
      }
      // The time zone moves the sending hours and the mailboxes' "today"; an assistant or key
      // sets it the first time only (the setup's owner step does). A person may always change it.
      const current = input.timezone !== undefined ? await loadPolicySettings(ctx.tx) : null;
      const before = current?.timezone ?? null;
      const tzChanged = input.timezone !== undefined && input.timezone !== before;
      if (tzChanged && !(await timeZoneNeverSet(ctx.tx, current!))) assertMayLoosen(ctx.principal, 'timezone');
      const set: Partial<typeof schema.workspaceSettings.$inferInsert> = {};
      if (input.timezone !== undefined) set.timezone = input.timezone;
      if (input.motion !== undefined) set.motion = input.motion;
      if (input.agentMayApproveOutbound !== undefined) set.agentMayApproveOutbound = input.agentMayApproveOutbound;
      if (input.secretEntry !== undefined) set.secretEntry = input.secretEntry;
      const changed = Object.keys(set);
      if (changed.length > 0) {
        await ctx.tx
          .insert(schema.workspaceSettings)
          .values({ workspaceId: ctx.workspaceId, ...set })
          .onConflictDoUpdate({ target: schema.workspaceSettings.workspaceId, set });
        // The old zone keeps bounding the mailboxes' daily caps until its day ends (capDayStart).
        if (tzChanged) {
          await emitEvent(ctx.tx, ctx.workspaceId, { type: TIMEZONE_CHANGED, actor: ctx.principal.id, payload: { from: before, to: input.timezone } });
        }
        await emitEvent(ctx.tx, ctx.workspaceId, {
          type: SETTINGS_UPDATED,
          actor: ctx.principal.id,
          payload: { changed, via: ctx.principal.via },
        });
      }
      return view(ctx.tx);
    },
  });

  return [explain, get, update];
}
