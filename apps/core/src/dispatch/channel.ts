// Non-email dispatch: WhatsApp, Telegram, voice and LinkedIn messages go out
// through the `message.send@1` transport of the tool that owns the channel, and ONLY through
// here and `send.ts`. Like email, every such message is a `dispatch` row: the gate runs at
// `enroll` (here) and again at `execute` (send.ts) with the channel and the bound transport (so
// its preflight runs), and nothing is sent before a person approved it, in one of two ways:
//   - one by one: the dispatch is `pending_approval` with its own ticket that a person decides;
//   - by its launch: a step of a reviewed campaign launch starts `approved` with
//     `approved_by_launch_id` set, only while that launch is approved/running, its approval was
//     decided by a person, the message equals the stored `ready` message row (content hash) and
//     the launch's own auto-send limit has room. `send.ts` checks all of it again before sending,
//     for a launch's email dispatches too (a paused launch defers them, a cancelled one cancels).
// Anything else (no launch, a launch from before review, a mismatch) needs its own approval.
// The cold-B2B path is email-only: the gate needs a live grant per channel.
//
// A non-email dispatch has no `channel_account_id`, and its `provider` is `<channel>:<toolId>`
// (email providers never contain a colon). The provider is part of the approval binding, so an
// approval is bound to the channel and the tool as well.
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import {
  HTTP_STATUS,
  methodMaxMicros,
  providerVendor,
  ZtrError,
  type ErrorCode,
  type ManifestV1,
  type Principal,
  type ProviderCtx,
  type ProviderUsage,
  type Transport as SdkTransport,
} from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { evaluateGate, type GateTransport, type TransportPreflightInput, type TransportPreflightResult } from '../gate/gate.js';
import { CHANNEL_TOOL, isChannel, type Channel, type NonEmailChannel } from '../gate/channels.js';
import type { Purpose } from '../permission/ledger.js';
import { contactPointForChannel } from '../people/channel-contact.js';
import { emitEvent } from '../registry/events.js';
import { toolSecret } from '../tools/lifecycle.js';
import { redact } from '../credentials/redact.js';
import { billingOf, type Billing } from '../usage/billing.js';
import { recordUsage } from '../usage/ledger.js';
import { activeProviders, type ActiveProvider, type RouterDeps } from '../tools/router.js';
import { egressFetch } from '../tools/egress.js';
import { toolStore } from '../tools/store.js';
import { canonicalJson } from '../registry/idempotency.js';
import { messageContentHash } from '../campaigns/review.js';
import {
  AUTO_SEND_LIMIT_DECIDER,
  CHANNEL_MESSAGE_ESTIMATE_MICROS,
  channelCostCap,
  channelMessageEstimate,
  claimLaunchLimit,
  contentHash,
  currentBinding as currentBindingOf,
  insertLimitsApproval,
  insertPendingApproval,
  singleMessageAuthorization,
  type DispatchState,
  type Rendered,
} from './create.js';
import { remaining as remainingSpend } from '../usage/reserve.js';
import type { EnqueueInTx } from '../registry/execute.js';
import { QUEUES } from '../jobs/queues.js';
import { MESSAGE_SEND_CAPABILITY, notConfigured } from './transport.js';

export { CHANNEL_TOOL } from '../gate/channels.js';

export function isNonEmailChannel(v: unknown): v is NonEmailChannel {
  return isChannel(v) && v !== 'email';
}

/** `dispatch.provider` of a non-email dispatch. */
export function channelProvider(channel: NonEmailChannel): string {
  return `${channel}:${CHANNEL_TOOL[channel]}`;
}

/**
 * The channel a dispatch goes out on, from its `provider`: `email` for a mailbox provider (no
 * colon), the channel for `<channel>:<toolId>`. Null for anything else (malformed, unknown
 * channel, or a tool that does not own the channel): such a dispatch must never be sent.
 */
export function dispatchChannel(provider: string): Channel | null {
  const i = provider.indexOf(':');
  if (i < 0) return 'email';
  const channel = provider.slice(0, i);
  if (!isNonEmailChannel(channel)) return null;
  return provider === channelProvider(channel) ? channel : null;
}

/** One provider call's context; `settle` records the usage the provider reported on it. */
export interface ProviderCall {
  ctx: ProviderCtx;
  settle(): Promise<void>;
  /** What the provider reported on this call so far; absent on test doubles. */
  reported?(): { costMicros: number; units: Record<string, number> };
}

/** The pricing method a channel message is priced under (`pricing.methods.send`, the transport's method). */
export const SEND_PRICING_METHOD = 'send';

/**
 * The server's price of one message on `channel` through `providerId`, in
 * micro-USD: the provider's `pricing.methods.send`, else its `pricing.default`. A provider that
 * declares no price at all gets core's highest estimate for the channel, never zero. This is what
 * a ticket shows and what is reserved at send time, whatever maximum a caller states.
 */
export function channelPriceMicros(manifest: Pick<ManifestV1, 'providers' | 'limits'>, providerId: string, channel: string): number {
  const declared = methodMaxMicros(manifest, providerId, SEND_PRICING_METHOD);
  if (declared !== null) return declared;
  const known = (CHANNEL_MESSAGE_ESTIMATE_MICROS as Record<string, number>)[channel];
  return known ?? Math.max(...Object.values(CHANNEL_MESSAGE_ESTIMATE_MICROS));
}

/**
 * A tool's `message.send@1` transport for a channel. Nothing here sends: `dispatch/send.ts` is
 * the only caller of `transport.send` (release boundary test), with a context from `open()`.
 */
export interface ToolTransport {
  channel: NonEmailChannel;
  toolId: string;
  providerId: string;
  /** The tool's transport, SDK shape. Errors it throws go through `toolTransportError`. */
  transport: Pick<SdkTransport, 'send'>;
  /** A fresh provider context (settings, credential, egress-checked fetch, usage) for one call. */
  open(): ProviderCall;
  preflight?: (i: TransportPreflightInput) => Promise<TransportPreflightResult>;
  /** The server's price of one message (`channelPriceMicros`), reserved before each send; 0 or absent: free. */
  priceMicros?: number;
  /** What that price is paid with (`pricing.billing` in the manifest); absent: money. */
  billing?: Billing;
}

/**
 * Resolves the transport of the tool that owns `channel` in this workspace (`tx` is
 * workspace-scoped). Throws `unavailable` with `details.reason: 'not_configured'` when that tool
 * is not installed and active or does not provide `message.send@1`.
 */
export type ChannelTransportResolver = (tx: Tx, workspaceId: string, channel: NonEmailChannel) => Promise<ToolTransport>;

/** What the gate gets for a tool transport: its channel and its preflight, nothing that sends. */
export function gateTransport(t: ToolTransport): GateTransport {
  return t.preflight ? { channel: t.channel, preflight: t.preflight } : { channel: t.channel };
}

function isErrorCode(v: unknown): v is ErrorCode {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(HTTP_STATUS, v);
}

/** Tool code bundles its own `@ztr/sdk`: errors are matched by `code`. Anything else stays as thrown (unknown outcome). */
export function toolTransportError(err: unknown): unknown {
  if (err instanceof ZtrError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  if (!isErrorCode(code)) return err;
  return new ZtrError(code, String(redact((err as Error).message ?? code)), (err as { details?: unknown }).details);
}

/** A fresh provider context (settings, credential, egress-checked fetch, usage, store) for one call of `p`. */
export function openProviderCall(tx: Tx, workspaceId: string, p: ActiveProvider): ProviderCall {
  const decl = p.manifest.providers.find((d) => d.id === p.providerId);
  let costMicros = 0;
  const units: Record<string, number> = {};
  const ctx: ProviderCtx = {
    workspaceId,
    settings: p.settings.values,
    secret: async () => toolSecret(tx, p.toolId, p.providerId, p.settings.credentialName, decl ? providerVendor(decl) : undefined),
    fetch: egressFetch(decl?.egress ?? []),
    usage: async (u: ProviderUsage) => {
      if (Number.isFinite(u.costMicros) && u.costMicros > 0) costMicros += u.costMicros;
      if (u.units !== undefined && Number.isFinite(u.units)) units[u.unit ?? 'units'] = (units[u.unit ?? 'units'] ?? 0) + u.units;
    },
    store: toolStore(tx, workspaceId, p.toolId),
  };
  const settle = () => recordUsage(tx, { kind: 'provider', toolId: p.toolId, provider: p.providerId, units, costMicros, billing: billingOf(p.manifest, p.providerId) });
  return { ctx, settle, reported: () => ({ costMicros, units }) };
}

/** The transport of provider `p` for `channel`, with its price and what that is paid with. */
export function bindTransport(tx: Tx, workspaceId: string, channel: NonEmailChannel, p: ActiveProvider): ToolTransport {
  const impl = (p.impl.capabilities as Record<string, unknown>)[MESSAGE_SEND_CAPABILITY] as SdkTransport | undefined;
  if (!impl || typeof impl.send !== 'function') {
    throw notConfigured(`the ${p.toolId} tool has no ${MESSAGE_SEND_CAPABILITY} transport`);
  }
  const open = (): ProviderCall => openProviderCall(tx, workspaceId, p);
  const t: ToolTransport = {
    channel,
    toolId: p.toolId,
    providerId: p.providerId,
    transport: impl,
    open,
    priceMicros: channelPriceMicros(p.manifest, p.providerId, channel),
    billing: billingOf(p.manifest, p.providerId),
  };
  if (typeof impl.preflight === 'function') {
    const preflight = impl.preflight.bind(impl);
    t.preflight = (i) => preflight(open().ctx, i);
  }
  return t;
}

/** The app's resolver: the channel's tool (`CHANNEL_TOOL`) among this workspace's active `message.send@1` providers. */
export function toolChannelTransports(deps: RouterDeps): ChannelTransportResolver {
  return async (tx, workspaceId, channel) => {
    if (!isNonEmailChannel(channel)) throw new ZtrError('invalid_input', `unsupported channel "${String(channel)}"`);
    const toolId = CHANNEL_TOOL[channel];
    const providers = await activeProviders(deps, tx, MESSAGE_SEND_CAPABILITY);
    const p = providers.find((x) => x.toolId === toolId);
    if (!p) throw notConfigured(`the ${toolId} tool is not installed and active, so nothing can be sent on ${channel}`);
    return bindTransport(tx, workspaceId, channel, p);
  };
}

/** Default when nothing is wired: no non-email channel can send. */
export const noChannelTransport: ChannelTransportResolver = async (_tx, _ws, channel) => {
  throw notConfigured(`no ${MESSAGE_SEND_CAPABILITY} transport is configured for ${channel}`);
};

/** The tool whose `task.queue@1` takes a campaign's LinkedIn task steps (never "the first active provider"). */
export const TASK_QUEUE_CAPABILITY = 'task.queue@1';
export const TASK_TOOL = CHANNEL_TOOL.linkedin;

/** A bound `task.queue@1` of the LinkedIn tool: adds one task for a person; nothing is sent. */
export interface ToolTaskQueue {
  toolId: string;
  enqueue(i: { personId: string; kind: string; dueAt: string; note?: string }): Promise<{ taskId: string }>;
}

/** Resolves the LinkedIn tool's task queue in this workspace; throws `unavailable` (`not_configured`) without one. */
export type TaskQueueResolver = (tx: Tx, workspaceId: string) => Promise<ToolTaskQueue>;

/** The app's task queue: the `linkedin-outreach` tool's active `task.queue@1` provider. */
export function toolTaskQueues(deps: RouterDeps): TaskQueueResolver {
  return async (tx, workspaceId) => {
    const providers = await activeProviders(deps, tx, TASK_QUEUE_CAPABILITY);
    const p = providers.find((x) => x.toolId === TASK_TOOL);
    if (!p) throw notConfigured(`the ${TASK_TOOL} tool is not installed and active, so no LinkedIn task can be created`);
    const impl = (p.impl.capabilities as Record<string, unknown>)[TASK_QUEUE_CAPABILITY] as
      | { enqueue(ctx: ProviderCtx, i: { personId: string; kind: string; dueAt: string; note?: string }): Promise<{ taskId: string }> }
      | undefined;
    if (!impl || typeof impl.enqueue !== 'function') throw notConfigured(`the ${TASK_TOOL} tool has no ${TASK_QUEUE_CAPABILITY}`);
    return {
      toolId: p.toolId,
      async enqueue(i) {
        const call = openProviderCall(tx, workspaceId, p);
        try {
          return await impl.enqueue(call.ctx, i);
        } catch (err) {
          throw toolTransportError(err);
        } finally {
          await call.settle();
        }
      },
    };
  };
}

// ---- Launch approval of a non-email message ----------------------------------------

/** Id prefixes of principals that are not a person: a launch approval decided by one never covers a send. */
const MACHINE_DECIDER = /^(api_key|oauth_client|system|ai_run|auto_send_limit|limits|tool|launch|job|key):/;

/** True when `decidedBy` names a person (a `user:` principal; never a key, OAuth client, job or limit). */
export function decidedByPerson(decidedBy: string | null): boolean {
  return typeof decidedBy === 'string' && decidedBy !== '' && !MACHINE_DECIDER.test(decidedBy);
}

/** The idempotency key of one step of one launch recipient: a second claim of it is a no-op. */
export function launchOperationId(launchId: string, personId: string, stepPosition: number): string {
  return `launch:${launchId}:${personId}:${stepPosition}`;
}

export type LaunchMessageRow = typeof schema.campaignLaunchMessage.$inferSelect;

/** What a channel transport gets as the body of a stored message: the tool's machine text (`payload.text`) when it set one, else the reviewed body. */
export function launchTransportBody(m: Pick<LaunchMessageRow, 'body' | 'payload'>): string {
  const t = (m.payload as { text?: unknown } | null)?.text;
  return typeof t === 'string' && t !== '' ? t : (m.body ?? '');
}

export type LaunchCover =
  | { ok: true; launch: { id: string; contentHash: string; status: string }; message: LaunchMessageRow }
  | { ok: false; reason: string; status?: string };

/**
 * Whether a reviewed launch's approval covers this person's message at `stepPosition` on
 * `channel`: the launch is approved/running with a content hash and an authorization for exactly
 * that content (`authorization.contentHash` equals the launch's, whoever decided:
 * a person, a chat approval or the approval mode's limits; a launch from before 0038 without one
 * needs an approval a person decided), the person is still an included recipient, and a `ready`
 * message row on that channel carries a content hash that matches its stored content.
 */
export async function launchCover(
  tx: Tx,
  launchId: string,
  personId: string,
  stepPosition: number,
  channel: Channel,
): Promise<LaunchCover> {
  const [l] = await tx.select().from(schema.campaignLaunch).where(eq(schema.campaignLaunch.id, launchId)).limit(1);
  if (!l) return { ok: false, reason: 'launch_missing' };
  if (l.contentHash === null || (l.approvalId === null && l.authorization === null)) return { ok: false, reason: 'launch_not_reviewed', status: l.status };
  if (l.status !== 'approved' && l.status !== 'running') return { ok: false, reason: `launch_${l.status}`, status: l.status };
  if (l.authorization) {
    if (l.authorization.contentHash !== l.contentHash) return { ok: false, reason: 'launch_authorization_mismatch', status: l.status };
  } else {
    const [a] = await tx.select().from(schema.approval).where(eq(schema.approval.id, l.approvalId!)).limit(1);
    if (!a || a.status !== 'approved' || !decidedByPerson(a.decidedBy)) return { ok: false, reason: 'launch_not_approved_by_a_person', status: l.status };
  }
  const r = schema.campaignLaunchRecipient;
  const [rec] = await tx
    .select({ state: r.state })
    .from(r)
    .where(and(eq(r.launchId, l.id), eq(r.personId, personId)))
    .limit(1);
  if (rec?.state !== 'included') return { ok: false, reason: 'not_a_recipient', status: l.status };
  const m = schema.campaignLaunchMessage;
  const [msg] = await tx
    .select()
    .from(m)
    .where(and(eq(m.launchId, l.id), eq(m.personId, personId), eq(m.stepPosition, stepPosition)))
    .limit(1);
  if (!msg || msg.state !== 'ready' || msg.contentHash === null || msg.body === null) return { ok: false, reason: 'no_ready_message', status: l.status };
  if (msg.channel !== channel) return { ok: false, reason: 'channel_mismatch', status: l.status };
  if (messageContentHash(msg.channel, msg.subject, msg.body, msg.payload) !== msg.contentHash) {
    return { ok: false, reason: 'content_hash_mismatch', status: l.status };
  }
  return { ok: true, launch: { id: l.id, contentHash: l.contentHash, status: l.status }, message: msg };
}

/** True when `rendered` (and its payload) is exactly what the stored message sends. */
export function rendersMessage(rendered: Rendered & { payload?: unknown }, m: LaunchMessageRow): boolean {
  return (
    rendered.text === launchTransportBody(m) &&
    (rendered.subject ?? '') === (m.subject ?? '') &&
    canonicalJson(rendered.payload ?? null) === canonicalJson(m.payload ?? null)
  );
}

/** Content hash of a non-email dispatch: the rendered text, plus the tool payload when there is one. */
export function channelContentHash(rendered: Rendered, payload: unknown): string {
  return payload === null || payload === undefined ? contentHash(rendered) : messageContentHash('dispatch', rendered.subject, rendered.text, payload);
}

export interface CreateChannelDispatchInput {
  operationId: string;
  personId: string;
  channel: NonEmailChannel;
  /** The recipient; defaults to the person's contact point for the channel (`contactPointForChannel`). */
  contactPointId?: string;
  purpose: Purpose;
  text: string;
  subject?: string;
  /** The tool's structured message data (template id, variables), kept with the text and bound with it. */
  payload?: unknown;
  maxCostMicros?: number;
  enrollmentId?: string;
  /**
   * A step of a reviewed launch: the dispatch starts approved by the launch when `launchCover`
   * holds, the text and payload are exactly the stored message, and the launch's limit has room.
   * Otherwise it needs its own approval like any other.
   */
  launch?: { launchId: string; stepPosition: number };
  /**
   * On a gate block that is not "not now" (quiet hours), record the dispatch `failed` with the
   * reasons (`hold_reason` = `blocked: <codes>`) and return it, instead of throwing. For campaign
   * steps: the recipient skips that step and the campaign goes on.
   */
  recordBlocked?: boolean;
}

/** Gate reasons that only mean "not now" for a campaign's non-email step (it has no mailbox): tried again later. */
export const CHANNEL_DEFERRABLE = new Set(['quiet_hours', 'frequency_cap']);

/**
 * Creates a non-email dispatch for `operationId` (idempotent: a repeat returns the existing one).
 * Resolves the channel's tool transport, runs the gate at `enroll` with that transport
 * (blocked → `blocked_by_policy` with the reasons, or a `failed` row with `recordBlocked`), and
 * leaves the dispatch `pending_approval` with a pending approval a person decides, unless its
 * launch covers it (`launch`): then it starts `approved` with `approved_by_launch_id` and is
 * enqueued. Either way `send.ts` re-runs the gate at `execute` before the transport is called.
 */
export async function createChannelDispatch(
  tx: Tx,
  i: CreateChannelDispatchInput,
  principal: Principal,
  opts: { now?: Date; transports: ChannelTransportResolver; enqueue?: EnqueueInTx },
): Promise<{ dispatchId: string; state: DispatchState }> {
  if (!isNonEmailChannel(i.channel)) {
    throw new ZtrError('invalid_input', `channel "${String(i.channel)}" is not a non-email channel (email goes through mailboxes)`, {
      fields: ['channel'],
    });
  }
  const now = opts.now ?? new Date();
  const d = schema.dispatch;
  const existing = async () => {
    const [row] = await tx.select({ id: d.id, state: d.state }).from(d).where(eq(d.operationId, i.operationId));
    return row ? { dispatchId: row.id, state: row.state } : null;
  };
  const prior = await existing();
  if (prior) return prior;

  let contactPointId = i.contactPointId;
  if (contactPointId === undefined) {
    const cp = await contactPointForChannel(tx, i.personId, i.channel);
    if (!cp) throw new ZtrError('invalid_input', `the person has no contact point for ${i.channel}`, { fields: ['contactPointId'] });
    contactPointId = cp.id;
  }

  const provider = channelProvider(i.channel);
  const transport = await opts.transports(tx, principal.workspaceId, i.channel);
  // The server's price of one message (the tool's manifest), else core's estimate.
  const price = transport.priceMicros ?? channelMessageEstimate(provider);
  // A launch step carries that price, so the gate's budget check applies to it.
  const stated = i.maxCostMicros ?? (i.launch ? price : undefined);
  // The caller's maximum may only lower the price; it never lowers what
  // is reserved at send (`send.ts` reserves `transport.priceMicros`).
  const maxCostMicros = channelCostCap(price, stated);
  if (transport.channel !== i.channel || transport.toolId !== CHANNEL_TOOL[i.channel]) {
    throw notConfigured(`the transport resolved for ${i.channel} belongs to another channel or tool`);
  }
  // The spending limit counts money; what a plan's credits pay for does not come out of it.
  const inMoney = transport.billing !== 'credits';
  const gate = await evaluateGate(tx, 'enroll', {
    personId: i.personId,
    contactPointId,
    channel: i.channel,
    purpose: i.purpose,
    sendingTool: CHANNEL_TOOL[i.channel],
    at: now,
    transport: gateTransport(transport),
    message: { body: i.text, ...(i.subject ? { subject: i.subject } : {}) },
    ...(maxCostMicros !== undefined && inMoney ? { costMicros: maxCostMicros } : {}),
  });
  let blocked: typeof gate.reasons | null = null;
  if (!gate.allowed) {
    const notNow = gate.reasons.every((r) => CHANNEL_DEFERRABLE.has(r.code));
    if (!i.recordBlocked || notNow) throw new ZtrError('blocked_by_policy', 'the policy gate blocks this message', { reasons: gate.reasons });
    blocked = gate.reasons;
  }

  const payload = i.payload ?? null;
  const rendered: Rendered & { payload?: unknown } = { subject: i.subject ?? '', text: i.text, ...(payload !== null ? { payload } : {}) };
  // The launch covers this message only when it is exactly the stored, person-approved one.
  let cover: Extract<LaunchCover, { ok: true }> | null = null;
  if (i.launch && blocked === null) {
    const c = await launchCover(tx, i.launch.launchId, i.personId, i.launch.stepPosition, i.channel);
    if (c.ok && rendersMessage(rendered, c.message)) cover = c;
  }
  // An owner assistant's single message in ask_launches/within_limits needs no
  // ticket. Its price must still fit what the day and month caps have left, else nothing is created
  // (`budget_exceeded`); at send it is reserved like any paid message.
  // A standalone paid phone call is not "one message": it always waits for a
  // person's approval (its dispatch ticket), in every approval mode.
  const authorization = !i.launch && !i.enrollmentId && blocked === null && i.channel !== 'voice' ? await singleMessageAuthorization(tx, principal, now) : null;
  if (authorization && price > 0 && inMoney) {
    const room = await remainingSpend(tx, now);
    // No room to report means that there is no limit.
    const over = room === null ? null : price > room.dayMicros ? { reason: 'per_day' as const, left: room.dayMicros } : price > room.monthMicros ? { reason: 'per_month' as const, left: room.monthMicros } : null;
    if (over) {
      throw new ZtrError('budget_exceeded', `this ${i.channel} message costs more than the ${over.reason === 'per_day' ? 'daily' : 'monthly'} spend limit has left`, {
        reason: over.reason,
        estimateMicros: price,
        remainingMicros: over.left,
      });
    }
  }
  const inserted = await tx
    .insert(d)
    .values({
      id: randomUUID(),
      workspaceId: principal.workspaceId,
      operationId: i.operationId,
      state: blocked ? 'failed' : 'pending_approval',
      personId: i.personId,
      contactPointId,
      channelAccountId: null,
      enrollmentId: i.enrollmentId ?? null,
      purpose: i.purpose,
      provider,
      contentHash: cover ? cover.message.contentHash! : channelContentHash(rendered, payload),
      rendered,
      maxCostMicros: maxCostMicros ?? null,
      holdReason: blocked ? `blocked: ${blocked.map((r) => r.code).join(', ')}` : null,
    })
    .onConflictDoNothing({ target: [d.workspaceId, d.operationId] })
    .returning();
  const row = inserted[0];
  if (!row) {
    const again = await existing();
    if (!again) throw new ZtrError('conflict', `dispatch for operation "${i.operationId}" could not be created`);
    return again;
  }

  if (blocked) {
    // Nothing is sent; the row records why this person skipped the message.
    await emitEvent(tx, row.workspaceId, {
      type: 'dispatch.failed',
      actor: principal.id,
      entityType: 'dispatch',
      entityId: row.id,
      payload: { dispatchId: row.id, enrollmentId: row.enrollmentId, channel: i.channel, reasons: blocked, skipStep: true, at: 'enroll' },
    });
    return { dispatchId: row.id, state: 'failed' };
  }

  const limitId = cover ? await claimLaunchLimit(tx, cover.launch, row.maxCostMicros, now) : null;
  let state: DispatchState = 'pending_approval';
  let approvalId: string;
  if (authorization) {
    approvalId = await insertLimitsApproval(tx, row, authorization, now, transport.priceMicros);
    state = 'approved';
  } else if (cover && limitId) {
    const [a] = await tx
      .insert(schema.approval)
      .values({
        workspaceId: row.workspaceId,
        kind: 'dispatch',
        status: 'approved',
        requestedBy: principal.id,
        decidedBy: `${AUTO_SEND_LIMIT_DECIDER}${limitId}`,
        decidedAt: now,
        input: { dispatchId: row.id, autoSendLimitId: limitId, launchId: cover.launch.id },
        bindingHash: currentBindingOf(row),
        preview: { dispatchId: row.id, autoSendLimitId: limitId, launchId: cover.launch.id, channel: i.channel },
        expiresAt: null,
      })
      .returning({ id: schema.approval.id });
    approvalId = a!.id;
    state = 'approved';
  } else {
    approvalId = await insertPendingApproval(tx, row, principal.id, now, transport.priceMicros);
  }
  await tx
    .update(d)
    .set({ approvalId, state, approvedByLaunchId: state === 'approved' && !authorization ? cover!.launch.id : null, ...(authorization ? { authorization } : {}) })
    .where(eq(d.id, row.id));
  await emitEvent(tx, row.workspaceId, {
    type: 'dispatch.created',
    actor: principal.id,
    entityType: 'dispatch',
    entityId: row.id,
    payload: {
      dispatchId: row.id,
      state,
      autoSendLimitId: limitId,
      approvedByLaunchId: state === 'approved' && !authorization ? cover!.launch.id : null,
      enrollmentId: row.enrollmentId,
      channel: i.channel,
      ...(authorization ? { authorizedBy: authorization.by } : {}),
    },
  });
  if (state === 'approved' && opts.enqueue) {
    await opts.enqueue(tx, QUEUES.dispatchSend, { workspaceId: row.workspaceId, dispatchId: row.id });
  }
  return { dispatchId: row.id, state };
}
