// `campaigns.launches.*`: create a draft launch, review it (render and
// store every message), read the stored messages, submit it for a person's approval, read it, take a
// person out, pause, resume, cancel. Only `submit` leads to sending, and only through a person's
// approval of the reviewed content (campaigns/review.ts, registry/approval.ts `registerTicketBinding`).
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionCtx, type ActionDef, type CapabilityOptions, type ProviderCtx, type SequenceRun, type SequenceSender } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { redact } from '../credentials/redact.js';
import { activeProviders, asZtrError } from '../tools/router.js';
import { capabilityServedBy } from '../tools/served-by.js';
import { startDelegatedLaunch } from '../sequence/delegate.js';
import { MESSAGE_LIMIT } from '../sequence/message-limit.js';
import { plainFor } from '../campaigns/safety.js';
import { ChannelSenders, assertSendersSupport, findSequencer, pinSequencerSenders, sendersFor, sequencerSenderOf, type SequencerInfo } from '../campaigns/senders.js';
import { actionBindingHash, registerTicketBinding } from '../registry/approval.js';
import { isOwnerAssistant, loadLimits } from '../usage/limits.js';
import { executeAction, type ExecuteDeps } from '../registry/execute.js';
import { toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';
import { declaredSteps, pickStep, type DeclaredStep } from '../campaigns/step-types.js';
import {
  LaunchCreateInput,
  LaunchView,
  cancelLaunch,
  createLaunch,
  launchView,
  listLaunches,
  loadLaunch,
  pauseLaunch,
  removeRecipient,
  resumeLaunch,
  validateSenders,
  type PeoplePager,
} from '../campaigns/launch.js';
import {
  LaunchMessagesOutput,
  LaunchSubmitInput,
  ReviewOutput,
  approveLaunch,
  checkSubmit,
  launchMaxCost,
  launchRecipientCount,
  listLaunchMessages,
  mayApproveLaunch,
  reviewLaunch,
  type ChannelPrices,
  type StepToolRunner,
} from '../campaigns/review.js';
import { isNonEmailChannel, toolChannelTransports } from '../dispatch/channel.js';

export { LaunchCreateInput, LaunchView };
export const LaunchCreateOutput = z.object({ launchId: z.string(), status: z.enum(['draft', 'in_review']), included: z.number(), excluded: z.number() });
export const LaunchIdInput = z.object({ launchId: z.uuid() }).strict();
export const LaunchListInput = z.object({ campaignId: z.uuid().optional() }).strict();
export const LaunchListOutput = z.object({ launches: z.array(LaunchView) });
export const LaunchRemoveRecipientInput = z.object({ launchId: z.uuid(), personId: z.uuid() }).strict();
export const LaunchRemoveRecipientOutput = z.object({ launchId: z.string(), personId: z.string(), state: z.literal('removed'), endedEnrollments: z.number() });
export const LaunchStateOutput = z.object({ launchId: z.string(), status: LaunchView.shape.status });
export { LaunchMessagesOutput, LaunchSubmitInput, ReviewOutput as LaunchReviewOutput };
export const LaunchMessagesInput = z.object({ launchId: z.uuid(), personId: z.uuid().optional(), cursor: z.string().max(200).optional() }).strict();
export const LaunchSubmitOutput = z.object({
  launchId: z.string(),
  /** `finished` when nobody was left to write to: everybody had already got the message, or was refused. */
  status: z.enum(['approved', 'running', 'finished']),
  approvalId: z.string(),
  /** True when the launch is sending now (running), false while a tool has yet to pick it up. */
  started: z.boolean(),
  enrolled: z.number(),
  skipped: z.array(z.object({ personId: z.string(), reason: z.string(), plain: z.string().optional() })),
  autoSendLimitId: z.string(),
  maxTotal: z.number(),
  /** Set when a sequencing tool sends the launch's email: what was handed to it on approval. */
  delegated: z
    .object({ toolId: z.string(), providerCampaignId: z.string(), handedOff: z.number(), skipped: z.array(z.object({ personId: z.string(), reason: z.string() })) })
    .optional(),
});
export const CampaignSendersInput = z.object({ campaignId: z.uuid() }).strict();
export const CampaignSendersOutput = z.object({ channels: z.array(ChannelSenders) });

/** Launch actions' dependencies; `sequencers` replaces the installed-provider lookup in tests. */
export type LaunchDeps = ExecuteDeps & { modules?: ToolRuntime; sequencers?: (tx: Tx) => Promise<SequencerInfo[]> };

/**
 * The active sequencing providers (`sequence.run@1`) with what they run, read from the installed
 * tools' provider objects (core never imports a tool). A provider without `supportedSteps` runs
 * email and waits (what `sequence.run@1` always did).
 */
export async function sequencersOf(deps: LaunchDeps | undefined, tx: Tx, senders?: unknown): Promise<SequencerInfo[]> {
  // Only an email tool sender can be a sequencing provider: other launches need no lookup.
  const emailTool =
    Array.isArray(senders) && senders.some((s) => (s as { via?: unknown; channel?: unknown } | null)?.via === 'tool' && (s as { channel?: unknown }).channel === 'email');
  if (senders !== undefined && !emailTool) return [];
  if (deps?.sequencers) return deps.sequencers(tx);
  let modules: ToolRuntime;
  try {
    modules = deps?.modules ?? toolRuntimeFromEnv();
  } catch (err) {
    // A launch that names a tool email sender must not pass as "no sequencers": it would be
    // approved and never start. Without such a sender (a bare harness), no tool sequences.
    if (emailTool) {
      throw new ZtrError('invalid_input', 'the sequencing tools cannot be read right now, so a tool email sender cannot be checked; try again or use a mailbox', {
        fields: ['senders'],
        reason: 'sequencers_unavailable',
        cause: err instanceof Error ? err.message.slice(0, 200) : 'unknown',
      });
    }
    return [];
  }
  const providers = await activeProviders({ modules }, tx, 'sequence.run@1');
  const seen = new Set<string>();
  const out: SequencerInfo[] = [];
  // One entry per connected provider: a tool with several sequencers (`sequencers`: Instantly,
  // Smartlead, lemlist) is listed once per connection, under the provider's name.
  for (const p of providers) {
    const key = `${p.toolId}/${p.providerId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const cap = (p.impl.capabilities as Record<string, Partial<SequenceRun> | undefined>)['sequence.run@1'] ?? {};
    const several = p.manifest.providers.length > 1;
    out.push({
      toolId: p.toolId,
      providerId: p.providerId,
      title: several ? (p.manifest.providers.find((d) => d.id === p.providerId)?.name ?? p.providerId) : p.manifest.name,
      supportedSteps: Array.isArray(cap.supportedSteps) ? cap.supportedSteps : ['email', 'wait'],
      accounts: [],
      ...(cap.limits ? { limits: cap.limits } : {}),
      ...(several ? { several: true } : {}),
    });
  }
  return out;
}

/**
 * Fills in the sending accounts a provider's `senders` answered with. When there is none to choose,
 * `accountsError` says why; a tool's own error text is passed on, anything else is not.
 */
async function readAccounts(q: SequencerInfo, ask: () => Promise<SequenceSender[]>): Promise<void> {
  try {
    const list = await ask();
    q.accounts = list.filter((x) => x.state !== 'disconnected').map((x) => ({ id: x.id, label: x.address }));
    if (q.accounts.length === 0) q.accountsError = list.length === 0 ? `no mailbox is connected at ${q.title} yet` : 'its mailboxes are disconnected there';
  } catch (err) {
    q.accountsError = String(redact(asZtrError(err)?.message ?? '')).slice(0, 300) || 'its mailboxes could not be read; try again';
  }
}

/** Reads the sending accounts of these providers, each by name and without a fallback to another one. */
async function loadAccounts(ctx: ActionCtx, sequencers: SequencerInfo[]): Promise<void> {
  for (const q of sequencers.filter((x) => x.providerId)) {
    await readAccounts(q, async () => (await ctx.capability('sequence.run@1', { providerId: `${q.toolId}/${q.providerId}` })).senders({} as ProviderCtx));
  }
  const unnamed = sequencers.filter((x) => !x.providerId);
  if (unnamed.length === 0) return;
  // Without provider ids: the sending accounts of the provider core's router picks.
  let cap: SequenceRun;
  try {
    cap = await ctx.capability('sequence.run@1');
  } catch (err) {
    for (const q of unnamed) await readAccounts(q, () => Promise.reject(err));
    return;
  }
  await readAccounts(unnamed.find((q) => q.toolId === capabilityServedBy(cap)) ?? unnamed[0]!, () => cap.senders({} as ProviderCtx));
}

/**
 * The server's price of one message per paid channel (the active channel tool's
 * manifest, `channelPriceMicros`), or null (then core's per-message estimate) when the channel's
 * tool is not active or no tool runtime is configured.
 */
export function channelPricesOf(deps: { modules?: ToolRuntime } | undefined, tx: Tx, workspaceId: string): ChannelPrices | undefined {
  const modules = deps?.modules;
  if (!modules) return undefined;
  const resolve = toolChannelTransports({ modules });
  return async (channel) => {
    if (!isNonEmailChannel(channel)) return null;
    try {
      return (await resolve(tx, workspaceId, channel)).priceMicros ?? null;
    } catch {
      return null;
    }
  };
}

/** `campaigns.launches.*` core actions. */
/**
 * Review's way to the tools of a campaign's tool steps: the installed manifests, and the
 * step's read actions run by id through the executor as the caller, each in its own savepoint so a
 * failure (tool not active, missing permission) flags the message and leaves the review usable.
 * Only read actions run from here.
 */
function stepToolRunner(deps: LaunchDeps, ctx: ActionCtx): StepToolRunner {
  let steps: DeclaredStep[] | undefined;
  const prices = channelPricesOf(deps, ctx.tx, ctx.workspaceId);
  return {
    async step(kind) {
      steps ??= await declaredSteps(ctx.tx, deps.modules ?? toolRuntimeFromEnv());
      return pickStep(steps, kind);
    },
    async run(id, input) {
      const def = deps.registry.get(id);
      if (!def || def.effects.length === 0 || !def.effects.every((e) => e === 'read')) {
        throw new ZtrError('forbidden', `"${id}" is not a read action; review runs only read actions of a tool`);
      }
      return ctx.tx.transaction((sp) => executeAction(deps, id, input, ctx.principal, { tx: sp, nested: true }));
    },
    async sequencerLimits(toolId) {
      const q = (await sequencersOf(deps, ctx.tx)).find((x) => x.toolId === toolId);
      return q?.limits ?? null;
    },
    ...(prices ? { channelPrice: prices } : {}),
  };
}

export function launchActions(deps?: LaunchDeps): ActionDef<any, any>[] {
  const create = defineAction({
    id: 'campaigns.launches.create',
    version: 1,
    title: 'Create campaign launch',
    description:
      'Creates a draft launch of the live version of a campaign. target: { personIds } | { listId } (a list is snapshotted now; the launch keeps that snapshot) | { sourceRun } | { filter }. senders: at most one per channel, { channel, via: "mailbox", accountIds } or { channel, via: "tool", toolId, providerId?, accountIds } (providerId picks one connection of a tool with several, e.g. toolId "sequencers" with "instantly", "smartlead" or "lemlist"; without it the tool default connection is stored on the launch, so a later change of the default does not move it); a tool must be active. limits: { maxPerDay?, maxTotal?, maxCostMicros? }. People who cannot get email (no address, suppressed, no permission) are stored as excluded with the reason; so is everybody this campaign has already written to or is writing to (already_written, already_enrolled), because nobody gets the same message twice; and, when a sequencing tool sends the email, everybody who would get more messages from it than its limit of messages per person allows (message_limit), counting what it already sent them and what it still has in hand. Made again while the same launch is still open, it answers with that launch (its status may be in_review). Nothing is sent: review and submit the launch for a person to approve.',
    input: LaunchCreateInput,
    output: LaunchCreateOutput,
    effects: ['write'],
    permissions: ['journeys:write'],
    idempotent: false,
    async handler(ctx, input) {
      // The plain sender checks first (one per channel, installed and active, the channel's tool),
      // then whether a tool email sender is an active sequencing provider that runs every step.
      await validateSenders(ctx.tx, input.senders);
      const sequencers = await sequencersOf(deps, ctx.tx, input.senders);
      // No account chosen: the refusal below says why when there is none to choose.
      const email = input.senders.find((s) => s.channel === 'email');
      const chosen = email?.via === 'tool' && email.accountIds.length === 0 ? findSequencer(sequencers, email) : undefined;
      if (chosen) await loadAccounts(ctx, [chosen]);
      await assertSendersSupport(ctx.tx, { campaignId: input.campaignId, senders: input.senders }, sequencers);
      // A tool with several sequencers (`sequencers`): the launch keeps the provider that runs it now.
      const senders = pinSequencerSenders(input.senders, sequencers);
      const pager: PeoplePager = (i) => ctx.run('people.list', i);
      const r = await createLaunch(ctx.tx, { ...input, senders }, ctx.principal, { now: ctx.now(), pager });
      return r;
    },
  });

  const get = defineAction({
    id: 'campaigns.launches.get',
    version: 1,
    title: 'Get campaign launch',
    description: 'Returns a launch: status, senders, limits, recipient counts and the reasons people were excluded.',
    input: LaunchIdInput,
    output: LaunchView,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    handler: async (ctx, input) => launchView(ctx.tx, await loadLaunch(ctx.tx, input.launchId)),
  });

  const list = defineAction({
    id: 'campaigns.launches.list',
    version: 1,
    title: 'List campaign launches',
    description: 'Lists launches, newest first (at most 200), optionally of one campaign.',
    input: LaunchListInput,
    output: LaunchListOutput,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    handler: async (ctx, input) => ({ launches: await listLaunches(ctx.tx, input.campaignId) }),
  });

  const remove = defineAction({
    id: 'campaigns.launches.remove_recipient',
    version: 1,
    title: 'Remove a person from a launch',
    description: 'Takes one person out of a launch at any time: nothing further is sent to them for it (their enrollment ends, unsent messages are withdrawn). Needs no new approval.',
    input: LaunchRemoveRecipientInput,
    output: LaunchRemoveRecipientOutput,
    effects: ['write'],
    permissions: ['journeys:write'],
    idempotent: true,
    async handler(ctx, input) {
      const r = await removeRecipient(ctx.tx, input.launchId, input.personId, ctx.principal.id);
      return { launchId: input.launchId, personId: input.personId, ...r };
    },
  });

  const stateAction = (id: 'pause' | 'resume' | 'cancel', title: string, description: string, fn: typeof pauseLaunch) =>
    defineAction({
      id: `campaigns.launches.${id}`,
      version: 1,
      title,
      description,
      input: LaunchIdInput,
      output: LaunchStateOutput,
      effects: ['write'],
      permissions: ['journeys:write'],
      idempotent: true,
      async handler(ctx, input) {
        const l = await fn(ctx.tx, input.launchId, ctx.principal.id);
        return { launchId: l.id, status: l.status };
      },
    });

  const review = defineAction({
    id: 'campaigns.launches.review',
    version: 1,
    title: 'Review campaign launch',
    description:
      'Renders every message of a draft launch once (one per included recipient per message step), stores it and sets the launch in_review. Returns recipients, exclusions with reasons, counts per step (ready, skipped, flagged; someone a tool step cannot reach, such as no linked Telegram chat or no recorded call consent, is skipped for that step with the reason and continues), the first 100 flagged recipients (missing_variable:<name>, too_long, template_not_approved, template_variables_not_supported, no_sender, tool_not_active:<tool>), the maximum cost. People this campaign or the same text has already reached are left out (already_written, already_enrolled), and so is whoever would get more messages from the sequencing tool that sends than its limit allows (message_limit); each review asks that anew. Also returns refusals (why submit would refuse the whole launch, each with a reason and a plain sentence: nobody_to_write_to when no message is left to send, address_not_public while this server has no public address of its own and a mailbox sends the email, too_many_messages when a sequencing tool sends and the campaign itself has more emails in the period than its limit of messages per person, and the limits below), overLimits (limits.maxTotal / limits.maxCostMicros the reviewed messages exceed; submit is refused while any is listed) and the contentHash to submit. Running it again replaces the stored messages, except while a sending tool may already have these people (its answer was lost): then the stored text stays. Nothing is sent.',
    input: LaunchIdInput,
    output: ReviewOutput,
    effects: ['write'],
    permissions: ['journeys:write'],
    idempotent: true,
    handler: async (ctx, input) => reviewLaunch(ctx.tx, input.launchId, ctx.principal.id, deps ? stepToolRunner(deps, ctx) : undefined, ctx.now()),
  });

  const messages = defineAction({
    id: 'campaigns.launches.messages',
    version: 1,
    title: 'Read launch messages',
    description: 'Pages through the stored messages of a reviewed launch (100 per page), by person then step, optionally one person only: the exact copy each recipient will get.',
    input: LaunchMessagesInput,
    output: LaunchMessagesOutput,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    handler: async (ctx, input) =>
      listLaunchMessages(ctx.tx, input.launchId, { ...(input.personId ? { personId: input.personId } : {}), ...(input.cursor ? { cursor: input.cursor } : {}) }),
  });

  const submit = defineAction({
    id: 'campaigns.launches.submit',
    version: 1,
    title: 'Submit campaign launch',
    description:
      'Asks a person to approve a reviewed launch: { launchId, contentHash } (the hash review returned). Returns approval_required with the approval id; report it to the person, who says yes in the chat or approves in the web app. In the approval mode within_limits, an owner\'s assistant starts a launch of at most launchLimits.maxRecipients people (counted once each, whatever the number of steps) whose maximum cost fits the spending limit, when one is on, without a ticket: the launch records authorization.by "limits" and the output has started: true. A person in the web app who may decide approvals may pass approve: true to approve in the same call; from a key or OAuth client approve: true is forbidden. Refused with conflict (details.reason and details.plain say why) while a message is flagged (details.flagged), when review lists refusals (nobody_to_write_to, address_not_public, too_many_messages), when the launch changed since review, or when the ready messages exceed limits.maxTotal (reason over_max_total) or the maximum cost exceeds limits.maxCostMicros (reason over_max_cost). On approval the recipients are enrolled under one auto-send limit for exactly the reviewed messages; whoever the campaign or the same text reached since the review, or who would now pass the message limit of the sequencing tool, comes back in skipped with the reason and a plain sentence, and when nobody is left the launch is finished at once.',
    input: LaunchSubmitInput,
    output: LaunchSubmitOutput,
    effects: ['outbound', 'spend'],
    permissions: ['journeys:write'],
    idempotent: false,
    estimateCost: async (ctx, input) => ({
      maxMicros: await launchMaxCost(ctx.tx, (input as LaunchSubmitInput).launchId, channelPricesOf(deps, ctx.tx, ctx.workspaceId)),
      currency: 'USD' as const,
      basis: 'the reviewed messages: email through a connected mailbox costs nothing per message; other channels at the channel tool\'s declared price per message (core\'s estimate when it declares none)',
    }),
    async handler(ctx, input) {
      const { tx, principal } = ctx;
      // Reached by a person approving in the same call (`approve: true`, checked again below), by
      // whoever decides this ticket (`approvals.decide`: a person; a chat approval), or by an
      // owner assistant whose launch the approval mode lets start (`within_limits`, checked
      // again below). Every other call was turned into a ticket before the handler
      // (`registerTicketBinding` below).
      if (principal.kind !== 'user' && !isOwnerAssistant(principal)) throw new ZtrError('forbidden', 'only a person may approve a launch');
      const current = await loadLaunch(tx, input.launchId);
      const sequencers = await sequencersOf(deps, tx, current.senders);
      await assertSendersSupport(tx, current, sequencers);
      const l = await checkSubmit(tx, input, principal, channelPricesOf(deps, tx, ctx.workspaceId));
      const now = ctx.now();
      let approvalId: string;
      let by: 'person' | 'chat' | 'limits' = 'person';
      const binding = actionBindingHash(submit, input);
      // The ticket being decided right now, if any: stamped with the decider by `approvals.decide`.
      const t = schema.approval;
      const [decided] = await tx
        .select({ id: t.id, decidedAt: t.decidedAt })
        .from(t)
        .where(and(eq(t.actionId, submit.id), eq(t.status, 'pending'), eq(t.bindingHash, binding), eq(t.decidedBy, principal.id)))
        .limit(1);
      if (principal.kind !== 'user') {
        if (decided && decided.decidedAt !== null) {
          // A chat approval: only `approvals.decide` stamps a ticket, under its own rules.
          approvalId = decided.id;
          by = 'chat';
        } else {
          // No ticket, so the approval mode let it start. Checked again here, under the lock.
          const limits = await loadLimits(tx);
          const recipients = await launchRecipientCount(tx, l.id);
          if (limits.approvalMode !== 'within_limits' || recipients > limits.maxRecipients) {
            throw new ZtrError('forbidden', 'this launch needs a person\'s approval; submit it without approve and report the approval id');
          }
          const [row] = await tx
            .insert(schema.approval)
            .values({
              workspaceId: ctx.workspaceId,
              kind: 'action',
              status: 'approved',
              requestedBy: principal.id,
              decidedBy: `limits:${principal.id}`,
              decidedAt: now,
              actionId: submit.id,
              input,
              bindingHash: binding,
              preview: { title: submit.title, effects: submit.effects, version: submit.version, launchId: l.id, contentHash: l.contentHash, recipients, authorization: 'limits', cost: null },
              expiresAt: null,
            })
            .returning({ id: schema.approval.id });
          approvalId = row!.id;
          by = 'limits';
        }
      } else if (input.approve === true) {
        if (!mayApproveLaunch(principal)) throw new ZtrError('forbidden', 'only a person who may decide approvals can approve a launch');
        const [row] = await tx
          .insert(schema.approval)
          .values({
            workspaceId: ctx.workspaceId,
            kind: 'action',
            status: 'approved',
            requestedBy: principal.id,
            decidedBy: principal.id,
            decidedAt: now,
            actionId: submit.id,
            input,
            bindingHash: binding,
            preview: { title: submit.title, effects: submit.effects, version: submit.version, launchId: l.id, contentHash: l.contentHash, cost: null },
            expiresAt: null,
          })
          .returning({ id: schema.approval.id });
        approvalId = row!.id;
      } else {
        // The ticket being decided right now: stamped with this person by `approvals.decide`.
        if (!decided || decided.decidedAt === null) throw new ZtrError('forbidden', 'a launch is approved by deciding its ticket, or by a person passing approve: true');
        approvalId = decided.id;
      }
      const approved = await approveLaunch(tx, l, approvalId, principal, now, by);
      // A sequencing tool sends the email: this approval starts it with the frozen copy.
      const seq = sequencerSenderOf(l.senders, sequencers);
      if (!seq || approved.status === 'finished') return { ...approved, started: approved.status === 'running' };
      // The approval starts exactly the provider the person approved (no fallback to another one).
      // A sender that names only its tool (VoyCiv) is pinned to that tool's connected provider, so
      // another tool's provider can never answer: the sender check runs here, before any provider
      // campaign exists, not after the start.
      const pinned = seq.providerId ?? sequencers.find((q) => q.toolId === seq.toolId && q.providerId)?.providerId;
      const named = pinned ? `${seq.toolId}/${pinned}` : undefined;
      const routed = named ? { ...ctx, capability: ((name: string, o?: CapabilityOptions) => ctx.capability(name as 'sequence.run@1', o ?? { providerId: named })) as ActionCtx['capability'] } : ctx;
      const toolName = sequencers.find((q) => q.toolId === seq.toolId && (!pinned || !q.providerId || q.providerId === pinned))?.title ?? seq.toolId;
      const started = await startDelegatedLaunch(routed, { launchId: l.id, toolId: seq.toolId, toolName, senderIds: seq.accountIds, db: deps!.db });
      // Over at once when the tool or the policy gate left out everybody.
      const status = (await loadLaunch(tx, l.id)).status === 'finished' ? ('finished' as const) : ('running' as const);
      // Left out for the tool's messages per person since the review: with the sentence, like everybody else in `skipped`.
      const full = started.skipped.filter((s) => s.reason === MESSAGE_LIMIT).map((s) => ({ ...s, plain: plainFor(s.reason) }));
      return { ...approved, skipped: [...approved.skipped, ...full], status, started: status === 'running', delegated: started };
    },
  });
  registerTicketBinding(submit, {
    async check(tx, raw, principal) {
      const input = LaunchSubmitInput.parse(raw);
      // A sender that cannot run the campaign is refused before anything else (no ticket for it).
      const current = await loadLaunch(tx, input.launchId);
      await assertSendersSupport(tx, current, await sequencersOf(deps, tx, current.senders));
      const l = await checkSubmit(tx, input, principal, channelPricesOf(deps, tx, principal.workspaceId));
      // Only a person who may decide approvals, passing approve: true, skips the ticket. The locked launch's facts go to the approval mode before the decision (distinct people).
      return { ticket: !(input.approve === true && mayApproveLaunch(principal)), launch: { recipients: await launchRecipientCount(tx, l.id) } };
    },
    async ticketed(tx, raw, approvalId) {
      const input = LaunchSubmitInput.parse(raw);
      await tx.update(schema.campaignLaunch).set({ approvalId, updatedAt: new Date() }).where(eq(schema.campaignLaunch.id, input.launchId));
    },
  });

  const senders = defineAction({
    id: 'campaigns.senders',
    version: 1,
    title: 'Campaign senders',
    description:
      'Who can send each channel of a campaign: per channel the options { via: "mailbox" | "tool", toolId?, providerId?, title, accounts, accountsError?, supports, why?, suggested }. accountsError says why a sending tool has no account to choose (its own error, no mailbox connected there, or all of them disconnected): tell the person, because a launch needs one. Every sequencing provider is listed for email: VoyCiv, and each connected provider of the sequencers tool (Instantly, Smartlead, lemlist; toolId "sequencers", providerId names it), with supports: false and why when the campaign has a step it cannot run (for example a WhatsApp step). suggested is VoyCiv on email when it is active and supports the campaign, else another sequencing provider that does, otherwise the first connected mailbox. Pass the chosen options as the launch senders ({ channel, via: "tool", toolId, providerId?, accountIds }).',
    input: CampaignSendersInput,
    output: CampaignSendersOutput,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    async handler(ctx, input) {
      const sequencers = await sequencersOf(deps, ctx.tx);
      await loadAccounts(ctx, sequencers);
      const stepTools = await declaredSteps(ctx.tx, deps?.modules ?? toolRuntimeFromEnv());
      return { channels: await sendersFor(ctx.tx, input.campaignId, { sequencers, stepTools }) };
    },
  });

  return [
    senders,
    create,
    review,
    messages,
    submit,
    get,
    list,
    remove,
    stateAction('pause', 'Pause campaign launch', 'Pauses a running launch: nothing more is sent, for people already enrolled too, by core or by the sequencing tool that sends it, until it is resumed.', pauseLaunch),
    stateAction('resume', 'Resume campaign launch', 'Resumes a paused launch under its existing approval; what it sends does not change.', resumeLaunch),
    stateAction('cancel', 'Cancel campaign launch', 'Cancels a launch: every enrollment it made ends, unsent messages are withdrawn and a sequencing tool stops its campaign.', cancelLaunch),
  ];
}
