import { z } from 'zod';
import { ZtrError, defineAction, type ActionCtx, type ActionDef, type Principal } from '@ztr/sdk';
import { emitEvent } from '../registry/events.js';
import { assertPersonExists, isHumanSession, registerDirectCallRule } from '../registry/approval.js';
import { permissionHistory, recordPermission } from '../permission/ledger.js';
import { and, eq } from 'drizzle-orm';
import { schema } from '@ztr/db';
import { canonicalFor, isSuppressed, suppress, unsuppress } from '../permission/suppression.js';
import { resolveEntityId, isUuid } from '../people/people.js';
import { channelContactFilter } from '../people/channel-contact.js';

const Purpose = z.enum(['marketing', 'service', 'requested_reply']);
// Every outbound channel; email stays the default so existing callers are unchanged.
// Grants, withdrawals and suppressions are kept per channel: one channel never authorizes another.
const Channel = z.enum(schema.OUTBOUND_CHANNELS).default('email');

export const PermissionRecordInput = z.object({
  personId: z.string().min(1),
  contactPointId: z.string().uuid().optional(),
  channel: Channel,
  purpose: Purpose,
  kind: z.enum(['grant', 'withdraw']),
  lawfulBasis: z.enum(['consent', 'legitimate_interest', 'contract']),
  surface: z.string().max(200).optional(),
  noticeVersion: z.string().max(100).optional(),
  evidence: z.record(z.string(), z.unknown()).optional(),
  expiresAt: z.coerce.date().optional(),
  occurredAt: z.coerce.date().optional(),
});
export const PermissionRecordOutput = z.object({ recorded: z.literal(true), suppressed: z.boolean() });

export const PermissionHistoryInput = z.object({
  personId: z.string().min(1),
  limit: z.number().int().min(1).max(200).default(100),
});
const PermissionEventView = z.object({
  id: z.string(),
  // Null only after erasure detached the event from its person.
  personId: z.string().nullable(),
  contactPointId: z.string().nullable(),
  channel: z.enum(schema.OUTBOUND_CHANNELS),
  purpose: Purpose,
  kind: z.enum(['grant', 'withdraw']),
  lawfulBasis: z.enum(['consent', 'legitimate_interest', 'contract']),
  // Read only: `permission.record` no longer takes one, older events may name one.
  jurisdiction: z.string().nullable(),
  surface: z.string().nullable(),
  noticeVersion: z.string().nullable(),
  evidence: z.unknown(),
  expiresAt: z.date().nullable(),
  occurredAt: z.date(),
});
export const PermissionHistoryOutput = z.object({ events: z.array(PermissionEventView) });

// `address`: an email, an E.164 phone (whatsapp, voice) or a platform id (telegram, linkedin).
const Address = z.object({ channel: Channel, address: z.string().min(3).max(320) });
export const SuppressionAddInput = Address.extend({
  reason: z.enum(['unsubscribe', 'complaint', 'bounce', 'manual']).default('manual'),
});
export const SuppressionAddOutput = z.object({ suppressed: z.literal(true) });
export const SuppressionCheckInput = Address;
export const SuppressionCheckOutput = z.object({ suppressed: z.boolean() });
export const SuppressionRemoveInput = Address;
export const SuppressionRemoveOutput = z.object({ removed: z.boolean() });

async function ledgerEvent(ctx: ActionCtx, type: string, payload: Record<string, unknown>, personId?: string) {
  // Ids and enums only: never addresses or evidence.
  await emitEvent(ctx.tx, ctx.workspaceId, {
    type,
    actor: ctx.principal.id,
    ...(personId ? { entityType: 'person', entityId: personId } : {}),
    payload,
  });
}

/**
 * A grant is what the send gate trusts, so recording one needs more than editing a
 * contact. Only an owner or admin (`policy:manage`, which an owner's operator key and sign-in hold)
 * records a grant; a member (`people:write` only) may record withdrawals, never grants. An assistant
 * or key (anything but a person in the web app or the local CLI) must also attach evidence for a
 * grant on a channel other than email, or for a marketing consent, so it cannot make one up from
 * nothing. Withdrawals stay open to everyone who edits contacts: stopping is always safe.
 *
 * Evidence an assistant writes is still only its word, so its direct grant also waits for a
 * person (`registerDirectCallRule` below); this check runs again when the approved grant is recorded.
 */
function assertMayGrant(ctx: ActionCtx, input: z.output<typeof PermissionRecordInput>): void {
  const p = ctx.principal;
  if (!p.permissions.has('policy:manage')) {
    throw new ZtrError('forbidden', 'only an owner or admin records a permission grant; anyone who edits contacts may record a withdrawal', {
      reason: 'grant_needs_policy_manage',
    });
  }
  assertEvidence(p, input);
}

function assertEvidence(p: Principal, input: z.output<typeof PermissionRecordInput>): void {
  const needsEvidence = input.channel !== 'email' || (input.purpose === 'marketing' && input.lawfulBasis === 'consent');
  const hasEvidence = input.evidence !== undefined && Object.values(input.evidence).some((v) => v !== null && v !== undefined && String(v).trim() !== '');
  if (!isHumanSession(p) && needsEvidence && !hasEvidence) {
    throw new ZtrError('invalid_input', 'a consent grant from an assistant needs evidence: where and when the person agreed (evidence: { source, … })', {
      fields: ['evidence'],
      reason: 'evidence_required',
    });
  }
}

export function permissionActions(): ActionDef<any, any>[] {
  const record = defineAction({
    id: 'permission.record',
    version: 1,
    title: 'Record permission',
    description:
      'Appends a grant or withdraw to the permission ledger for a person (and optionally one contact point of the channel) on one channel (default email) and purpose. A withdraw also suppresses the address(es) on that channel only.',
    input: PermissionRecordInput,
    output: PermissionRecordOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      if (input.kind === 'grant') assertMayGrant(ctx, input);
      const { occurredAt, ...rest } = input;
      const { withdrawnContactPointIds } = await recordPermission(ctx.tx, { ...rest, occurredAt: occurredAt ?? ctx.now() });
      const personId = await resolveEntityId(ctx.tx, 'person', input.personId);
      await ledgerEvent(
        ctx,
        'permission.recorded',
        { personId, contactPointId: input.contactPointId ?? null, channel: input.channel, purpose: input.purpose, kind: input.kind },
        personId,
      );
      // The withdrawal subscriber (dispatch/withdrawal.ts) acts per contact point: one event per
      // suppressed point of the channel, in the same shape the unsubscribe route emits (plus the channel).
      for (const contactPointId of withdrawnContactPointIds) {
        await ledgerEvent(
          ctx,
          'permission.withdrawn',
          { personId, contactPointId, purpose: input.purpose, channel: input.channel, surface: input.surface ?? 'permission.record' },
          personId,
        );
      }
      return { recorded: true as const, suppressed: withdrawnContactPointIds.length > 0 };
    },
  });

  // An assistant's grant is a question to a person, in every approval mode and for the owner's
  // own key and sign-in too; a withdrawal never waits. What could never be recorded is refused here,
  // before anyone is asked.
  registerDirectCallRule(record, async (tx, raw, principal) => {
    const input = raw as z.output<typeof PermissionRecordInput>;
    if (input.kind === 'withdraw') return 'run';
    if (isHumanSession(principal)) return null;
    assertEvidence(principal, input);
    await assertPersonExists(tx, input.personId);
    return 'ask';
  });

  const history = defineAction({
    id: 'permission.history',
    version: 1,
    title: 'Permission history',
    description: 'Lists permission ledger events for a person (including people merged into them), newest first.',
    input: PermissionHistoryInput,
    output: PermissionHistoryOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      if (!isUuid(input.personId)) throw new ZtrError('not_found', `person "${input.personId}" not found`);
      const rows = await permissionHistory(ctx.tx, input.personId, input.limit);
      return {
        events: rows.map((r) => ({
          id: r.id,
          personId: r.personId,
          contactPointId: r.contactPointId,
          channel: r.channel,
          purpose: r.purpose,
          kind: r.kind,
          lawfulBasis: r.lawfulBasis,
          jurisdiction: r.jurisdiction,
          surface: r.surface,
          noticeVersion: r.noticeVersion,
          evidence: r.evidence ?? null,
          expiresAt: r.expiresAt,
          occurredAt: r.occurredAt,
        })),
      };
    },
  });

  const add = defineAction({
    id: 'suppression.add',
    version: 1,
    title: 'Suppress address',
    description: 'Adds an address to the suppression list of one channel (default email). Only a keyed fingerprint of the canonical address is stored.',
    input: SuppressionAddInput,
    output: SuppressionAddOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      await suppress(ctx.tx, { channel: input.channel, canonical: input.address, reason: input.reason });
      // The people whose contact point has this address, so subscribers (sequencer stops) can act
      // on them. Ids only: the address itself never enters an event.
      const cp = schema.contactPoint;
      const owners = await ctx.tx
        .select({ id: cp.id, personId: cp.personId })
        .from(cp)
        .where(and(channelContactFilter(input.channel), eq(cp.valueCanonical, canonicalFor(input.channel, input.address))));
      const personIds = [...new Set(owners.map((o) => o.personId))];
      await ledgerEvent(
        ctx,
        'suppression.added',
        {
          channel: input.channel,
          reason: input.reason,
          personIds,
          contactPointIds: owners.map((o) => o.id),
          ...(owners.length === 1 ? { personId: owners[0]!.personId, contactPointId: owners[0]!.id } : {}),
        },
        personIds.length === 1 ? personIds[0] : undefined,
      );
      return { suppressed: true as const };
    },
  });

  const check = defineAction({
    id: 'suppression.check',
    version: 1,
    title: 'Check suppression',
    description: 'Says whether an address (any spelling) is on the suppression list of one channel (default email).',
    input: SuppressionCheckInput,
    output: SuppressionCheckOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      return { suppressed: await isSuppressed(ctx.tx, input.channel, input.address) };
    },
  });

  const remove = defineAction({
    id: 'suppression.remove',
    version: 1,
    title: 'Remove suppression',
    description: 'Admin only: removes an address from the suppression list. Emits suppression.removed with the actor.',
    input: SuppressionRemoveInput,
    output: SuppressionRemoveOutput,
    effects: ['admin', 'write'],
    permissions: ['policy:manage'],
    idempotent: false,
    mcp: 'hidden',
    async handler(ctx, input) {
      const row = await unsuppress(ctx.tx, input.channel, input.address);
      if (row) {
        await ledgerEvent(ctx, 'suppression.removed', {
          suppressionId: row.id,
          channel: input.channel,
          reason: row.reason,
          actor: ctx.principal.id,
        });
      }
      return { removed: row !== null };
    },
  });

  return [record, history, add, check, remove];
}
