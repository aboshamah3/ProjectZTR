import type { ActionCtx } from './action.js';
import { ZtrError, type ErrorCode } from './errors.js';
import type { StepKind } from './outreach.js';
import type { OptionsPage, OptionsQuery } from './options.js';

export type JobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled';

export interface KeyValue {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface ProviderUsage {
  costMicros: number;
  units?: number;
  unit?: string;
}

export interface ProviderCtx {
  workspaceId: string;
  settings: unknown;
  /** The decrypted credential, or null. Never log or return it. */
  secret(): Promise<string | null>;
  /** Egress-checked against the provider's declared hosts. */
  fetch: typeof fetch;
  usage(u: ProviderUsage): Promise<void>;
  store: KeyValue;
  /**
   * Present during health checks of providers that declare `requires: ['ai']`: whether the
   * workspace's AI key (`ai.status`) is configured. Never exposes the key.
   */
  ai?: { status(): Promise<{ configured: boolean; status: 'valid' | 'invalid' | 'unchecked' | null }> };
}

export interface AsyncCapability<I, O> {
  start(ctx: ProviderCtx, i: I, o: { idempotencyKey: string }): Promise<{ externalId: string }>;
  status(
    ctx: ProviderCtx,
    externalId: string,
    o: { offset: number; limit: number },
  ): Promise<{
    state: JobState;
    items: O[];
    nextOffset: number;
    costMicros: number;
    /**
     * True when `costMicros` is the run's total so far (it grows across polls) rather than this
     * call's cost; with `providerRunId`, core records only the increase for that run.
     */
    cumulative?: boolean;
    /** The vendor's run id the cumulative cost belongs to. */
    providerRunId?: string;
    error?: { code: ErrorCode; message: string };
  }>;
  cancel(ctx: ProviderCtx, externalId: string): Promise<void>;
}

/**
 * Minimal transport contract. The dispatcher is the only caller; richer
 * message shapes are owned by that task.
 */
export interface Transport {
  send(
    ctx: ProviderCtx,
    i: { to: string; subject?: string; body: string },
    o: { idempotencyKey: string },
  ): Promise<{ externalId: string }>;
  /**
   * Optional pre-send check for channels with a delivery window (e.g. WhatsApp's 24-hour session or
   * a conversation the recipient must start). The outbound gate calls it before `send`.
   * `body`/`subject` are the message core is about to send (the approved dispatch text, passed at
   * enroll and again at execute), so a channel can allow some content only (e.g. WhatsApp: an
   * approved template outside the 24-hour window). Optional: callers without a message omit them.
   */
  preflight?(
    ctx: ProviderCtx,
    i: { to: string; personId?: string; body?: string; subject?: string },
  ): Promise<{ ok: true } | { ok: false; reason: 'window_closed' | 'not_initiated' }>;
}

export interface LeadSourceInput {
  query: string;
  location?: string;
  limit: number;
}

export interface LeadSourceItem {
  name: string;
  website?: string;
  phone?: string;
  address?: string;
  country?: string;
  externalId: string;
}

export interface SequenceStep {
  index: number;
  waitDays: number;
  subjectField: string;
  bodyField: string;
}

export interface SequenceProspect {
  email: string;
  firstName?: string;
  lastName?: string;
  company?: string;
  /** Rendered subject/body per step; keys = subjectField/bodyField. */
  fields: Record<string, string>;
  /** Enrolment id; echoed back in events. */
  externalRef: string;
}

export interface SequenceEvent {
  /** Upstream event id, unique per workspace. */
  id: string;
  type: 'sent' | 'opened' | 'clicked' | 'replied' | 'bounced' | 'unsubscribed' | 'failed';
  at: string;
  campaignId: string;
  externalRef: string;
  stepIndex?: number;
  message?: { subject?: string; text?: string; html?: string; messageId?: string; inReplyTo?: string };
}

export interface SequenceSender {
  id: string;
  address: string;
  state: 'ok' | 'warming' | 'disconnected' | 'paused';
  dailyLimit: number;
}

/** One step a sequencing provider runs for a launch: an email step, with the waits before it folded in. */
export interface SequenceLaunchStep {
  /** 0-based among the launch's email steps. */
  index: number;
  /** The campaign step's position (`campaign_step.position`). */
  position: number;
  /** Whole days to wait after the previous email step (0 for the first). */
  waitDays: number;
}

/** One recipient of a launch with the frozen, human-approved copy of every email step. */
export interface SequenceLaunchRecipient {
  personId: string;
  email: string;
  /** Core's enrolment id; echoed back in events (as `SequenceEvent.externalRef`). */
  externalRef: string;
  firstName?: string;
  lastName?: string;
  company?: string;
  /** The reviewed copy (`campaign_launch_message`), one per email step: never a template. */
  messages: { stepPosition: number; subject: string; body: string }[];
}

export interface SequenceLaunchStartInput {
  launchId: string;
  name: string;
  recipients: SequenceLaunchRecipient[];
  steps: SequenceLaunchStep[];
  senderIds: string[];
  dailyCap: number;
  window: { tz: string; days: number[]; start: string; end: string };
}

export interface SequenceLaunchStartResult {
  /** The provider's campaign id (dispatch `delegate_ref` is `<campaignId>:<step index>`). */
  campaignId: string;
  accepted: string[];
  rejected: { externalRef: string; reason: string }[];
}

export interface SequenceRun {
  /**
   * The campaign step kinds this provider can run (VoyCiv: `['email', 'wait']`). A launch whose
   * campaign has any other kind cannot name this provider as a sender.
   */
  supportedSteps: readonly StepKind[];
  /**
   * The longest subject and body one recipient's step may have here (for example a prospect field
   * limit). Review flags a longer message `too_long`; nothing is ever cut. Absent: core's limits.
   */
  limits?: { subjectMax: number; bodyMax: number };
  /**
   * Starts one approved launch: creates the provider campaign for `steps`, adds every recipient with
   * their frozen copy and starts sending. Idempotent per `idempotencyKey` (core passes the launch id).
   */
  start(ctx: ProviderCtx, i: SequenceLaunchStartInput, o: { idempotencyKey: string }): Promise<SequenceLaunchStartResult>;
  senders(ctx: ProviderCtx): Promise<SequenceSender[]>;
  /** Pre-launch path (campaign templates rendered per person); kept for launches made before `start`. */
  createCampaign(
    ctx: ProviderCtx,
    i: {
      name: string;
      steps: SequenceStep[];
      senderIds: string[];
      dailyCap: number;
      window: { tz: string; days: number[]; start: string; end: string };
    },
    o: { idempotencyKey: string },
  ): Promise<{ campaignId: string }>;
  addProspects(
    ctx: ProviderCtx,
    campaignId: string,
    people: SequenceProspect[],
    o: { idempotencyKey: string },
  ): Promise<{ accepted: string[]; rejected: { externalRef: string; reason: string }[] }>;
  /** Idempotent. */
  removeProspect(ctx: ProviderCtx, campaignId: string, externalRef: string): Promise<void>;
  setState(ctx: ProviderCtx, campaignId: string, state: 'running' | 'paused'): Promise<void>;
  events(
    ctx: ProviderCtx,
    o: { cursor: string | null; limit: number },
  ): Promise<{ events: SequenceEvent[]; cursor: string }>;
  stats(
    ctx: ProviderCtx,
    campaignId: string,
  ): Promise<{ sent: number; opened: number; clicked: number; replied: number; bounced: number; unsubscribed: number }>;
}

// ---- Part E capabilities -------------------------------------------------------------------

export interface PageFetchInput {
  url: string;
  /** Render JavaScript (headless browser) before extracting. */
  render?: boolean;
}
export interface PageFetchResult {
  url: string;
  status: number;
  title: string;
  text: string;
  links: string[];
}
export type PageFetch = (ctx: ProviderCtx, i: PageFetchInput) => Promise<PageFetchResult>;

export interface PersonEnrichInput {
  firstName?: string;
  lastName?: string;
  domain?: string;
  linkedinUrl?: string;
}
export interface PersonEnrichResult {
  email?: string;
  title?: string;
  phone?: string;
  /** 0..1. */
  confidence: number;
  costMicros: number;
  verified?: boolean;
}
export type PersonEnrich = (ctx: ProviderCtx, i: PersonEnrichInput) => Promise<PersonEnrichResult>;

export interface PeopleSearchFilters {
  titles?: string[];
  seniorities?: string[];
  departments?: string[];
  keywords?: string;
  companyDomains?: string[];
  industries?: string[];
  employeeRanges?: string[];
  /** ISO 3166-1 alpha-2. */
  countries?: string[];
  limit?: number;
}
/**
 * What a person did on a post, for sources that find people through a post (for example the
 * people who commented on or reacted to a LinkedIn post). Saved with the person as
 * `people.create`'s `engagement`.
 */
export interface PeopleSearchEngagement {
  kind: 'comment' | 'reaction';
  /** The comment text (kind `comment`). */
  text?: string;
  /** The reaction, as the provider names it, for example `LIKE` or `PRAISE` (kind `reaction`). */
  reactionType?: string;
  /** The post they engaged with. */
  postUrl: string;
}
export interface PeopleSearchItem {
  name: string;
  title?: string;
  company?: string;
  domain?: string;
  linkedinUrl?: string;
  country?: string;
  /** Set by post-engagement sources: what this person did on the post. */
  engagement?: PeopleSearchEngagement;
}
export interface PeopleSearch extends AsyncCapability<PeopleSearchFilters, PeopleSearchItem> {
  /** Sizes an audience before a (paid) search. */
  count(ctx: ProviderCtx, filters: PeopleSearchFilters): Promise<{ count: number; costMicros: number }>;
}

export interface WebSearchInput {
  query: string;
  limit: number;
}
export interface WebSearchResult {
  results: { url: string; title: string; snippet: string }[];
}
export type WebSearch = (ctx: ProviderCtx, i: WebSearchInput) => Promise<WebSearchResult>;

export interface MailboxWarmupStatus {
  state: string;
  score?: number;
  inboxRate?: number;
}
export interface MailboxWarmup {
  start(ctx: ProviderCtx, i: { mailboxId: string }): Promise<void>;
  stop(ctx: ProviderCtx, i: { mailboxId: string }): Promise<void>;
  status(ctx: ProviderCtx, i: { mailboxId: string }): Promise<MailboxWarmupStatus>;
}

export interface TaskQueueInput {
  personId: string;
  kind: string;
  /** ISO 8601. */
  dueAt: string;
  note?: string;
}
export interface TaskQueue {
  enqueue(ctx: ProviderCtx, i: TaskQueueInput): Promise<{ taskId: string }>;
  complete(ctx: ProviderCtx, taskId: string): Promise<void>;
}

export interface CalendarBooked {
  externalId: string;
  personId?: string;
  /** ISO 8601. */
  startsAt: string;
  /** ISO 8601. */
  endsAt: string;
}
export interface CalendarBook {
  link(ctx: ProviderCtx, i: { personId: string }): Promise<{ url: string }>;
  /** Parses the provider's booking webhook payload. */
  onBooked(ctx: ProviderCtx, payload: unknown): Promise<CalendarBooked>;
}

export interface PaymentLinkInput {
  /** Minor units (cents). */
  amount: number;
  /** ISO 4217. */
  currency: string;
  description: string;
  personId: string;
}
export type PaymentLink = (ctx: ProviderCtx, i: PaymentLinkInput) => Promise<{ url: string; externalId: string }>;

export interface SignalWatchInput {
  keywords: string[];
  sources: string[];
}
export interface SignalWatchItem {
  url: string;
  author?: string;
  text: string;
  /** ISO 8601. */
  at: string;
}
export type SignalWatch = AsyncCapability<SignalWatchInput, SignalWatchItem>;

export interface VisitorVisit {
  companyDomain: string;
  pages: string[];
  /** ISO 8601. */
  at: string;
}
export interface VisitorIdentify {
  /** Parses the provider's webhook payload into company visits. */
  parse(ctx: ProviderCtx, webhookPayload: unknown): Promise<VisitorVisit[]>;
}

export interface CrmChange {
  entity: 'person' | 'company' | 'deal';
  op: 'upsert' | 'delete';
  /** Id on the external CRM. */
  externalId: string;
  /** Id in ProjectZTR, when known. */
  localId?: string;
  fields: Record<string, unknown>;
  /** ISO 8601. */
  at: string;
}
export interface CrmSync {
  pull(ctx: ProviderCtx, cursor: string | null): Promise<{ changes: CrmChange[]; cursor: string }>;
  push(
    ctx: ProviderCtx,
    changes: CrmChange[],
  ): Promise<{ applied: number; rejected: { externalId: string; reason: string }[] }>;
}

export interface VoiceCallStatus {
  state: 'queued' | 'ringing' | 'in_progress' | 'completed' | 'failed' | 'no_answer' | 'busy';
  durationSecs?: number;
  transcript?: string;
  recordingUrl?: string;
  costMicros?: number;
}
export interface VoiceCall {
  start(
    ctx: ProviderCtx,
    i: { personId: string; to: string; script: string; idempotencyKey: string },
  ): Promise<{ externalId: string }>;
  status(ctx: ProviderCtx, externalId: string): Promise<VoiceCallStatus>;
}

// ---- mailbox.provision@1: buying domains and mailboxes --------------------------------------------

/** What a bought mailbox runs on. A `microsoft` one is connected with the Microsoft sign-in, never with a password. */
export type MailboxPlatform = 'google' | 'microsoft' | 'smtp';

export interface MailboxProvisionAccount {
  /** Money left in the account at the provider, in micro-USD; null when the provider does not say. */
  balanceMicros: number | null;
  /** How often the provider charges a mailbox again. ZTR's spend limits do not see those renewals. */
  billingCycle: 'monthly' | 'quarterly' | 'yearly';
  /** The price of one mailbox for one billing cycle, per platform on offer. */
  mailboxPrices: { platform: MailboxPlatform; priceMicros: number }[];
  /** Mailboxes already paid for and not used yet, at a provider that sells them in advance. */
  freeMailboxSlots?: number;
}

export interface DomainOffer {
  domain: string;
  available: boolean;
  /** The price of the first year; null when it cannot be bought or the provider names none. */
  priceMicros: number | null;
  /** The price of each year after that, when the provider names it. */
  renewalMicros?: number;
  premium?: boolean;
}

/** Who the domain is registered to. It goes to the provider and is not kept by ZTR. */
export interface DomainRegistrant {
  firstName: string;
  lastName: string;
  organization?: string;
  email: string;
  /** E.164. */
  phone: string;
  address: string;
  city: string;
  region?: string;
  postalCode: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
}

export interface DomainBuyInput {
  domain: string;
  /**
   * The most this one item may cost now. Core lowers it to what it reserved for the call (never above
   * the approved amount): a provider whose live price is higher buys nothing.
   */
  maxMicros: number;
  registrant: DomainRegistrant;
}

export interface MailboxBuyInput {
  /** An active domain of the account. */
  domain: string;
  /** The part of the address before the `@`. */
  localPart: string;
  firstName: string;
  lastName: string;
  platform: MailboxPlatform;
  /** As `DomainBuyInput.maxMicros`. */
  maxMicros: number;
}

export interface ProvisionPurchase {
  /** The provider's id of the bought item: what every later call names. */
  reference: string;
  /**
   * What was really charged for this call. 0 is a real answer: a slot paid for earlier, or an item an
   * earlier call already bought.
   */
  costMicros: number;
}

/** `pending`: paid, not usable yet. `ending`: cancelled, works until it would have renewed. */
export type ProvisionState = 'pending' | 'active' | 'ending' | 'ended' | 'failed';

export interface ProvisionedDomain {
  reference: string;
  domain: string;
  state: ProvisionState;
  /** ISO 8601; null when unknown or when it does not renew. */
  renewsAt: string | null;
}

export interface ProvisionedMailbox {
  reference: string;
  address: string;
  platform: MailboxPlatform;
  state: ProvisionState;
  /** ISO 8601; null when unknown or when it does not renew. */
  renewsAt: string | null;
}

export interface MailServer {
  host: string;
  port: number;
  /** TLS from the first byte (ports 465 and 993); false for STARTTLS. */
  secure: boolean;
}

export type ProvisionedMailboxCredentials =
  | {
      signIn: 'password';
      address: string;
      password: string;
      /** The login name, when it differs from the address. */
      username?: string;
      smtp: MailServer;
      imap: MailServer;
    }
  /** A Microsoft mailbox: no password is handed over. */
  | { signIn: 'microsoft'; address: string };

/**
 * Buying domains and mailboxes. A provider never tops up a balance, changes a plan or opens a payment
 * page. The capability never falls back to another provider, and only the tool that provides it (or core)
 * may use it. `ctx.store` is saved at once here, also when the action fails later: write an order down
 * before the vendor is called.
 */
export interface MailboxProvision {
  account(ctx: ProviderCtx): Promise<MailboxProvisionAccount>;
  searchDomains(ctx: ProviderCtx, i: { query: string; limit: number }): Promise<{ domains: DomainOffer[] }>;
  /**
   * Buys one domain. Core serves the two buying methods only inside a paid action with a cost estimate,
   * and records `costMicros`. After an error it counts the whole reserved amount as spent, unless the
   * error's `details.charged` is `false`: set that only when the vendor certainly charged nothing (the
   * price was too high, the balance too low). Same `idempotencyKey`, same purchase: never a second one.
   */
  buyDomain(ctx: ProviderCtx, i: DomainBuyInput, o: { idempotencyKey: string }): Promise<ProvisionPurchase>;
  /** The account's domains, or only those named. */
  listDomains(ctx: ProviderCtx, i: { references?: string[] }): Promise<{ domains: ProvisionedDomain[] }>;
  /** Buys one mailbox; the rules of `buyDomain`. */
  buyMailbox(ctx: ProviderCtx, i: MailboxBuyInput, o: { idempotencyKey: string }): Promise<ProvisionPurchase>;
  /** The account's mailboxes, or only those named. */
  listMailboxes(ctx: ProviderCtx, i: { references?: string[] }): Promise<{ mailboxes: ProvisionedMailbox[] }>;
  /** Stops the next renewal; the mailbox works until `endsAt` (ISO 8601, null when the provider does not say). Idempotent. */
  cancelMailbox(ctx: ProviderCtx, i: { reference: string }): Promise<{ endsAt: string | null }>;
  /**
   * The login of one mailbox. Core alone calls it, from `mailboxes.connect_bought`; any tool that asks
   * is refused. Price it 0 in the manifest, and never store, log or report the password. An error's code
   * reaches the person, its text does not: `not_found` for no such mailbox, `conflict` when it is not
   * ready yet.
   */
  credentials(ctx: ProviderCtx, i: { reference: string }): Promise<ProvisionedMailboxCredentials>;
}

/** Declaration-merges into the empty `Capabilities` interface from `action.ts`. */
declare module './action.js' {
  interface Capabilities {
    'email.verify@1': (
      ctx: ProviderCtx,
      i: { email: string },
    ) => Promise<{ status: 'valid' | 'invalid' | 'risky' | 'unknown'; reason?: string; costMicros: number }>;
    'lead.source@1': AsyncCapability<LeadSourceInput, LeadSourceItem>;
    'message.send@1': Transport;
    'sequence.run@1': SequenceRun;
    'page.fetch@1': PageFetch;
    'person.enrich@1': PersonEnrich;
    'people.search@1': PeopleSearch;
    'web.search@1': WebSearch;
    'mailbox.warmup@1': MailboxWarmup;
    'mailbox.provision@1': MailboxProvision;
    'task.queue@1': TaskQueue;
    'calendar.book@1': CalendarBook;
    'payment.link@1': PaymentLink;
    'signal.watch@1': SignalWatch;
    'visitor.identify@1': VisitorIdentify;
    'crm.sync@1': CrmSync;
    'voice.call@1': VoiceCall;
  }
}

/** Field names the pass-through path uses for step `index` (`SequenceStep.subjectField` / `bodyField`). */
export const launchSubjectField = (index: number) => `step${index}_subject`;
export const launchBodyField = (index: number) => `step${index}_body`;

export type { Capabilities } from './action.js';

/** Options of `ctx.capability(name, options)`. */
export interface CapabilityOptions {
  /**
   * Use only this connected provider of the tool(s) providing the capability, with no fallback to
   * another one: a provider id (`leadocean`), or `<toolId>/<providerId>` when two tools share one.
   * A provider that is not connected, or connected but not active, is refused with `tool_inactive`
   * (`details.reason`: `provider_not_connected` or `provider_not_active`).
   */
  providerId?: string;
}

/** Which connected provider answered a routed capability call. */
export interface ServedProvider {
  toolId: string;
  providerId: string;
}

/**
 * Core attaches a function under this key to every capability `ctx.capability` returns; it gives
 * the provider that answered the last successful call (after any fallback). A registered symbol,
 * so it is the same in core and in a tool that bundles its own copy of this package.
 */
export const SERVED_PROVIDER: unique symbol = Symbol.for('ztr.capability.servedProvider');

/** The provider that answered the last successful call of `capability`; null before one or when unknown. */
export function servedProvider(capability: unknown): ServedProvider | null {
  if (capability === null || (typeof capability !== 'object' && typeof capability !== 'function')) return null;
  const f = (capability as { [SERVED_PROVIDER]?: unknown })[SERVED_PROVIDER];
  if (typeof f !== 'function') return null;
  const v = (f as () => ServedProvider | null)();
  return v && typeof v.toolId === 'string' && typeof v.providerId === 'string' ? { toolId: v.toolId, providerId: v.providerId } : null;
}

import type { Capabilities } from './action.js';

/**
 * A provider's smallest real work call (for example a one-result search), run after `check` to
 * prove the key can do real work, not only sign in. `cost: 'free'` when the vendor charges
 * nothing for it: core runs it on every connect (`tools.connect`, `tools.configure`). Otherwise
 * `cost.maxMicros` is the most it can cost (the vendor's minimum): it runs only from
 * `tools.check` with `{ deep: true }`, behind the spend gate (an approval for keys and agents).
 * A free probe must never bill; report a paid probe's real cost with `ctx.usage`.
 */
export interface ProviderProbe {
  cost: 'free' | { maxMicros: number; basis?: string };
  run(ctx: ProviderCtx): Promise<{ ok: boolean; message?: string }>;
}

/** True when a probe declares `cost: 'free'` (or a maximum of 0). */
export function probeIsFree(probe: ProviderProbe): boolean {
  return probe.cost === 'free' || !(probe.cost.maxMicros > 0);
}

/** The most a probe can cost, in micro-USD (0 for a free one). */
export function probeMaxMicros(probe: ProviderProbe): number {
  return probe.cost === 'free' ? 0 : Number.isFinite(probe.cost.maxMicros) && probe.cost.maxMicros > 0 ? Math.ceil(probe.cost.maxMicros) : 0;
}

/**
 * The provider's own lists a field can offer as choices (`x-options: { kind: 'provider' }`),
 * served by the core action `tools.options`.
 */
export interface ProviderOptions {
  /** The only resources `tools.options` serves for this provider. Each is a free read at the vendor. */
  resources: readonly string[];
  /** One page of `query.resource`. Never spends (no `ctx.usage` with a cost) and never returns the key. */
  list(ctx: ProviderCtx, query: OptionsQuery): Promise<OptionsPage>;
}

export interface ProviderImpl {
  /** Whether the key works. It should be free: core runs it when a key is saved, on request and every 15 minutes. */
  check(ctx: ProviderCtx): Promise<{ ok: boolean; message?: string }>;
  /**
   * Only when the vendor has no free way to test a key: the most one `check` costs. Core then leaves a working
   * connection out of the check every 15 minutes, and counts each check that passes or runs out of time as money
   * spent: what it reported with `ctx.usage`, or `maxMicros` when it reported none.
   */
  checkCost?: { maxMicros: number; basis?: string };
  /** Optional: one real work call after `check` (see `ProviderProbe`). */
  probe?: ProviderProbe;
  /** Optional: lists from the vendor account that fields offer as choices (see `ProviderOptions`). */
  options?: ProviderOptions;
  capabilities: Partial<Capabilities>;
}

export type EventHandler = (ctx: ActionCtx, event: { type: string; payload: unknown }) => Promise<void>;
