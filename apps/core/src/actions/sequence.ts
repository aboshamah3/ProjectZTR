// Host operations for sequencing tools: hidden core actions a tool
// calls through `ctx.run`. Only `sequence.delegate` can make a message leave (`outbound`).
// `dispatch_update`, `record_reply` and `cancel_delegated` run without approval only for the
// system principal of the tool that owns the campaign (registry/approval.ts);
// humans need the listed permission, agents are refused (registry/authorize.ts).
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { checkAutoSendLimit, delegateBatch, previewDelegation, DELEGATE_BATCH_MAX } from '../sequence/delegate.js';
import { cancelDelegated, recordReply, updateDelegatedDispatch } from '../sequence/host.js';
import { compileCampaign, limitHashFor, loadCompilable, stepTemplatesOf } from '../sequence/compile.js';
import { checkDomainDns, type DnsResolver } from '../email/dns.js';
import { stopOutreachFor } from '../campaigns/enrollment.js';
import { eq } from 'drizzle-orm';
import { schema } from '@ztr/db';
import { isUuid } from '../registry/approval.js';

const Reason = z.object({ code: z.string(), message: z.string(), unblock: z.string(), plain: z.string().optional() });

export const SequenceDelegateInput = z.object({
  campaignId: z.string().min(1).max(200),
  autoSendLimitId: z.uuid(),
  senderIds: z.array(z.string().min(1).max(200)).max(100),
  items: z
    .array(z.union([z.object({ enrolmentId: z.uuid() }).strict(), z.object({ personId: z.uuid() }).strict()]))
    .min(1)
    .max(DELEGATE_BATCH_MAX),
});
export const SequenceDelegateOutput = z.object({
  results: z.array(
    z.object({
      personId: z.string().nullable(),
      enrolmentId: z.string().nullable(),
      handedOff: z.boolean(),
      reason: z.string().optional(),
      reasons: z.array(Reason).optional(),
      already: z.boolean().optional(),
      dispatchIds: z.array(z.string()).optional(),
    }),
  ),
});

export const SequenceDispatchUpdateInput = z.object({
  campaignId: z.string().min(1).max(200),
  enrolmentId: z.uuid(),
  stepIndex: z.number().int().min(0).max(100),
  state: z.enum(['accepted', 'bounced', 'failed', 'cancelled']),
  at: z.coerce.date().optional(),
  messageId: z.string().min(1).max(500).optional(),
  hard: z.boolean().optional(),
  reason: z.string().max(200).optional(),
});
export const SequenceDispatchUpdateOutput = z.object({ dispatchId: z.string(), state: z.string(), changed: z.boolean() });

export const SequenceCancelDelegatedInput = z.object({
  enrolmentId: z.uuid(),
  reason: z.string().max(200).optional(),
  /** The person unsubscribed at the sequencer: also record a permission withdrawal (which suppresses the address). */
  unsubscribed: z.boolean().optional(),
});
export const SequenceCancelDelegatedOutput = z.object({ cancelled: z.number(), dispatchIds: z.array(z.string()) });

export const SequenceRecordReplyInput = z.object({
  campaignId: z.string().min(1).max(200),
  enrolmentId: z.uuid(),
  stepIndex: z.number().int().min(0).max(100).optional(),
  at: z.coerce.date().optional(),
  message: z.object({
    subject: z.string().max(2000).optional(),
    text: z.string().max(200_000).optional(),
    html: z.string().max(500_000).optional(),
    messageId: z.string().min(1).max(500).optional(),
    inReplyTo: z.string().max(500).optional(),
  }),
});
export const SequenceRecordReplyOutput = z.object({ conversationId: z.string(), messageId: z.string().nullable(), duplicate: z.boolean() });

export const SequenceAutoSendLimitCheckInput = z.union([
  z.object({ autoSendLimitId: z.uuid(), senderIds: z.array(z.string().min(1).max(200)).max(100) }).strict(),
  z
    .object({
      campaignId: z.uuid(),
      listId: z.uuid(),
      senderIds: z.array(z.string().min(1).max(200)).max(100),
      dailyCap: z.number().int().min(1),
      maxPeople: z.number().int().min(1),
    })
    .strict(),
]);
export const SequenceAutoSendLimitCheckOutput = z.object({
  valid: z.boolean(),
  reason: z.string().optional(),
  /** `limitHashFor` over the current campaign and the given scope (null when not computable). */
  hash: z.string().nullable(),
  unsupported: z.array(z.object({ stepId: z.string(), reason: z.string() })).optional(),
});

export const SequenceDelegatePreviewInput = z
  .object({
    campaignId: z.uuid(),
    listId: z.uuid(),
    senderIds: z.array(z.string().min(1).max(200)).max(100),
    dailyCap: z.number().int().min(1),
    /** The auto-send limit's maximum people; absent: everyone eligible (at least 1). */
    maxPeople: z.number().int().min(1).optional(),
    samples: z.number().int().min(0).max(10).optional(),
  })
  .strict();
export const SequenceDelegatePreviewOutput = z.object({
  total: z.number(),
  eligible: z.number(),
  excluded: z.array(z.object({ reason: z.string(), count: z.number() })),
  samples: z.array(z.object({ personId: z.string(), steps: z.array(z.object({ subject: z.string(), text: z.string() })) })),
  excludedIds: z.array(z.object({ personId: z.string(), reason: z.string() })),
  maxPeople: z.number(),
  campaignVersion: z.number(),
  /** The hash a launch auto-send limit for exactly this scope must carry (`limitHashFor`). */
  hash: z.string(),
  steps: z.array(z.object({ index: z.number(), waitDays: z.number(), subjectField: z.string(), bodyField: z.string() })),
  unsupported: z.array(z.object({ stepId: z.string(), reason: z.string() })),
});

export const SequenceDomainDnsInput = z.object({
  domain: z
    .string()
    .min(1)
    .max(253)
    .regex(/^[A-Za-z0-9.-]+$/, 'a domain name'),
});
export const SequenceDomainDnsOutput = z.object({
  domain: z.string(),
  mx: z.boolean(),
  spf: z.enum(['pass', 'missing', 'invalid']),
  dmarc: z.enum(['pass', 'missing', 'invalid']),
  issues: z.array(z.string()),
});

/** `sequence.*`: hidden host operations for tools that provide or drive `sequence.run@1`. */
export function sequenceActions(o: { dnsResolver?: DnsResolver } = {}): ActionDef<any, any>[] {
  const delegate = defineAction({
    id: 'sequence.delegate',
    version: 1,
    title: 'Hand enrolments to the sequencer',
    description:
      'Hands up to 100 enrolments (or people) of a sequencer campaign to the active sequence.run@1 provider under a human-approved launch auto-send limit. Each person passes the full policy gate first; a blocked person is not handed off and carries the gate reason.',
    input: SequenceDelegateInput,
    output: SequenceDelegateOutput,
    effects: ['outbound'],
    permissions: [],
    idempotent: true,
    mcp: 'hidden',
    handler: (ctx, input) => delegateBatch(ctx, input),
  });

  const dispatchUpdate = defineAction({
    id: 'sequence.dispatch_update',
    version: 1,
    title: 'Record a delegated step outcome',
    description: 'Moves the delegated dispatch of an enrolment step to accepted, bounced, failed or cancelled. Idempotent.',
    input: SequenceDispatchUpdateInput,
    output: SequenceDispatchUpdateOutput,
    effects: ['write'],
    permissions: ['journeys:write'],
    idempotent: true,
    mcp: 'hidden',
    handler: (ctx, input) => updateDelegatedDispatch(ctx.tx, input, ctx.principal.id, ctx.now()),
  });

  const cancel = defineAction({
    id: 'sequence.cancel_delegated',
    version: 1,
    title: 'Cancel remaining delegated steps',
    description:
      'Cancels every still-delegated dispatch of an enrolment (after the person was removed from the sequencer). With unsubscribed, also records a permission withdrawal for the address. Idempotent.',
    input: SequenceCancelDelegatedInput,
    output: SequenceCancelDelegatedOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    mcp: 'hidden',
    handler: (ctx, input) => cancelDelegated(ctx.tx, input, ctx.principal.id, ctx.now()),
  });

  const reply = defineAction({
    id: 'sequence.record_reply',
    version: 1,
    title: 'Record a reply from the sequencer',
    description:
      'Stores a reply reported by the sequencer in the unified inbox, threaded on the step it answers, and emits reply.received. The reply text is untrusted data. Idempotent by message id.',
    input: SequenceRecordReplyInput,
    output: SequenceRecordReplyOutput,
    effects: ['write'],
    permissions: ['journeys:write'],
    idempotent: true,
    mcp: 'hidden',
    async handler(ctx, input) {
      const out = await recordReply(ctx.tx, input, ctx.principal.id, ctx.now());
      // A reply stops the person's remaining steps on every channel, not only this sequence.
      if (!out.duplicate && isUuid(input.enrolmentId)) {
        const [e] = await ctx.tx
          .select({ personId: schema.enrollment.personId })
          .from(schema.enrollment)
          .where(eq(schema.enrollment.id, input.enrolmentId))
          .limit(1);
        if (e) await stopOutreachFor(ctx.tx, e.personId, 'reply', { actor: ctx.principal.id, workspaceId: ctx.workspaceId, evidence: { messageId: out.messageId } });
      }
      return out;
    },
  });

  const autoSendLimitCheck = defineAction({
    id: 'sequence.auto_send_limit_check',
    version: 1,
    title: 'Check a launch auto-send limit',
    description:
      'With autoSendLimitId: whether the launch auto-send limit still matches the campaign, list, senders, daily cap and maximum people a human approved. With a campaign and scope: the hash such an auto-send limit must carry.',
    input: SequenceAutoSendLimitCheckInput,
    output: SequenceAutoSendLimitCheckOutput,
    effects: ['read'],
    permissions: [],
    idempotent: true,
    mcp: 'hidden',
    async handler(ctx, input) {
      if ('autoSendLimitId' in input) {
        const r = await checkAutoSendLimit(ctx.tx, input, ctx.now());
        if (r.valid) return { valid: true, hash: r.hash };
        return { valid: false, reason: r.reason, hash: r.hash, ...(r.unsupported ? { unsupported: r.unsupported } : {}) };
      }
      const campaign = await loadCompilable(ctx.tx, input.campaignId);
      if (campaign.version === 0) throw new ZtrError('conflict', 'campaign has not been activated');
      const { unsupported } = compileCampaign(campaign);
      const hash = limitHashFor({
        campaignVersion: campaign.version,
        stepTemplates: stepTemplatesOf(campaign),
        listId: input.listId,
        senderIds: input.senderIds,
        dailyCap: input.dailyCap,
        maxPeople: input.maxPeople,
      });
      return unsupported.length > 0 ? { valid: false, reason: 'campaign_unsupported', hash, unsupported } : { valid: true, hash };
    },
  });

  const delegatePreview = defineAction({
    id: 'sequence.delegate_preview',
    version: 1,
    title: 'Dry-run a sequencer launch',
    description:
      'Screens every member of the list with exactly the checks a hand-off applies (policy gate at enrolment, email address, maximum people, rendering) and returns the counts per reason, rendered samples and the auto-send limit hash. Writes nothing and calls no provider.',
    input: SequenceDelegatePreviewInput,
    output: SequenceDelegatePreviewOutput,
    effects: ['read'],
    permissions: [],
    idempotent: true,
    mcp: 'hidden',
    async handler(ctx, input) {
      const campaign = await loadCompilable(ctx.tx, input.campaignId);
      if (campaign.version === 0) throw new ZtrError('conflict', 'campaign has not been activated');
      const compiled = compileCampaign(campaign);
      const steps = compiled.steps.map((x) => ({ index: x.index, waitDays: x.waitDays, subjectField: x.subjectField, bodyField: x.bodyField }));
      if (compiled.unsupported.length > 0) {
        const maxPeople = input.maxPeople ?? 1;
        const hash = limitHashFor({
          campaignVersion: campaign.version,
          stepTemplates: stepTemplatesOf(campaign),
          listId: input.listId,
          senderIds: input.senderIds,
          dailyCap: input.dailyCap,
          maxPeople,
        });
        return { total: 0, eligible: 0, excluded: [], samples: [], excludedIds: [], maxPeople, campaignVersion: campaign.version, hash, steps, unsupported: compiled.unsupported };
      }
      const first = await previewDelegation(ctx, {
        campaignId: input.campaignId,
        listId: input.listId,
        maxPeople: input.maxPeople ?? Number.MAX_SAFE_INTEGER,
        ...(input.samples !== undefined ? { samples: input.samples } : {}),
      });
      const maxPeople = input.maxPeople ?? Math.max(1, first.eligible);
      const hash = limitHashFor({
        campaignVersion: campaign.version,
        stepTemplates: stepTemplatesOf(campaign),
        listId: input.listId,
        senderIds: input.senderIds,
        dailyCap: input.dailyCap,
        maxPeople,
      });
      return {
        total: first.total,
        eligible: first.eligible,
        excluded: first.excluded,
        samples: first.samples,
        excludedIds: first.excludedIds,
        maxPeople,
        campaignVersion: campaign.version,
        hash,
        steps,
        unsupported: compiled.unsupported,
      };
    },
  });

  const domainDns = defineAction({
    id: 'sequence.domain_dns',
    version: 1,
    title: 'Check a sending domain',
    description: "Runs core's mailbox DNS checks (MX, SPF, DMARC) for a sequencer sender's domain. Read-only.",
    input: SequenceDomainDnsInput,
    output: SequenceDomainDnsOutput,
    effects: ['read'],
    permissions: [],
    idempotent: true,
    mcp: 'hidden',
    async handler(_ctx, input) {
      const domain = input.domain.trim().toLowerCase().replace(/\.$/, '');
      return { domain, ...(await checkDomainDns(domain, o.dnsResolver)) };
    },
  });

  return [delegate, dispatchUpdate, cancel, reply, autoSendLimitCheck, delegatePreview, domainDns];
}
