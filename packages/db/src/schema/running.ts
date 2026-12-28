// "Running" tables: dispatch and approval gate, auto-send limits, tools, credentials,
// the audit event log (partitioned by month), outbox, usage, idempotency, webhooks, settings
// and background jobs.
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { tenantPolicy, workspaceId } from '../rls.js';
import { organization } from './auth.js';
import { sourceRecord } from './knowledge.js';
import { campaignLaunch, contactList, enrollment, campaign } from './selling.js';
import { channelAccount } from './talking.js';
import { contactPoint, person } from './who.js';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

const micros = (name: string) => bigint(name, { mode: 'number' });

export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired', 'void'] as const;

export const approval = pgTable(
  'approval',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    kind: text('kind', { enum: ['action', 'dispatch'] }).notNull(),
    status: text('status', { enum: APPROVAL_STATUSES }).notNull().default('pending'),
    requestedBy: text('requested_by').notNull(),
    decidedBy: text('decided_by'),
    actionId: text('action_id'),
    input: jsonb('input'),
    bindingHash: text('binding_hash').notNull(),
    preview: jsonb('preview'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    result: jsonb('result'),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('approval_tenant', t),
    index('approval_ws_status_idx').on(t.workspaceId, t.status, t.createdAt),
    // An auto-send limit's daily count reads approvals by decider and time.
    index('approval_ws_decided_idx').on(t.workspaceId, t.decidedBy, t.decidedAt),
  ],
);

export const DISPATCH_STATES = [
  'pending_approval',
  'approved',
  'sending',
  'accepted',
  'delivered',
  'bounced',
  'failed',
  'cancelled',
  'held_review',
  'voided',
  // Handed to an external sequencer (`sequence.run@1`); it, not core, sends the message.
  'delegated',
] as const;

export const dispatch = pgTable(
  'dispatch',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    operationId: text('operation_id').notNull(),
    state: text('state', { enum: DISPATCH_STATES }).notNull().default('pending_approval'),
    personId: uuid('person_id').references(() => person.id, { onDelete: 'set null' }),
    contactPointId: uuid('contact_point_id').references(() => contactPoint.id, { onDelete: 'set null' }),
    channelAccountId: uuid('channel_account_id').references(() => channelAccount.id, {
      onDelete: 'set null',
    }),
    enrollmentId: uuid('enrollment_id').references(() => enrollment.id, { onDelete: 'set null' }),
    purpose: text('purpose').notNull(),
    provider: text('provider').notNull(),
    contentHash: text('content_hash'),
    rendered: jsonb('rendered'),
    maxCostMicros: micros('max_cost_micros'),
    approvalId: uuid('approval_id').references(() => approval.id),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    leaseOwner: text('lease_owner'),
    idempotencyKey: text('idempotency_key'),
    providerRef: text('provider_ref'),
    holdReason: text('hold_reason'),
    attempts: integer('attempts').notNull().default(0),
    /** When the current run of `unavailable` send failures began; retries stop 24 h later (`stale_retry`). */
    retrySince: timestamp('retry_since', { withTimezone: true }),
    /** For `delegated` dispatches: `<campaignId>:<stepIndex>` at the sequencer. */
    delegateRef: text('delegate_ref'),
    /**
     * For `delegated` dispatches: the tool whose `sequence.run@1` provider accepted the hand-off.
     * It owns the campaign: only its system principal may run the bookkeeping host
     * actions on these dispatches without approval.
     */
    sequencerToolId: text('sequencer_tool_id'),
    /**
     * A non-email step of a reviewed launch that the launch's human approval covers: set only when the launch was approved/running, its
     * approval was decided by a person
     * and this message's content hash equals the stored `ready` message. Null: the dispatch needs
     * its own approval.
     */
    approvedByLaunchId: uuid('approved_by_launch_id').references((): AnyPgColumn => campaignLaunch.id, { onDelete: 'set null' }),
    /**
     * Set when an owner assistant's single message (an Inbox reply, a one-off send)
     * was authorised by the approval mode instead of a per-message ticket: `{ by: 'limits', principalId, at }`.
     * The gate still runs at send. Null otherwise.
     */
    authorization: jsonb('authorization').$type<{ by: 'limits'; principalId: string; at: string }>(),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('dispatch_tenant', t),
    unique('dispatch_ws_operation_uq').on(t.workspaceId, t.operationId),
    index('dispatch_ws_state_idx').on(t.workspaceId, t.state),
    index('dispatch_ws_enrollment_idx').on(t.workspaceId, t.enrollmentId),
    // The gate's frequency cap and the mailbox caps count sends per person and per mailbox.
    index('dispatch_ws_person_state_idx').on(t.workspaceId, t.personId, t.state),
    index('dispatch_ws_account_state_updated_idx').on(t.workspaceId, t.channelAccountId, t.state, t.updatedAt),
  ],
);

export const autoSendLimit = pgTable(
  'auto_send_limit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    status: text('status', { enum: ['open', 'closed'] }).notNull().default('open'),
    campaignId: uuid('campaign_id').references(() => campaign.id),
    campaignVersion: integer('campaign_version'),
    templateHash: text('template_hash'),
    listId: uuid('list_id').references(() => contactList.id),
    channelAccountId: uuid('channel_account_id').references(() => channelAccount.id),
    maxPerDay: integer('max_per_day'),
    maxTotal: integer('max_total'),
    maxCostMicros: micros('max_cost_micros'),
    openedBy: text('opened_by').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    usedCount: integer('used_count').notNull().default(0),
    /** The launch this limit belongs to; null for limits opened before launches. */
    launchId: uuid('launch_id').references(() => campaignLaunch.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [tenantPolicy('auto_send_limit_tenant', t)],
);

export const toolInstall = pgTable(
  'tool_install',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    toolId: text('tool_id').notNull(),
    version: text('version').notNull(),
    schemaVersion: integer('schema_version').notNull().default(0),
    state: text('state', { enum: ['installed', 'needs_key', 'active', 'paused'] })
      .notNull()
      .default('installed'),
    providerId: text('provider_id'),
    mode: text('mode', { enum: ['code', 'api'] }).notNull().default('code'),
    settings: jsonb('settings'),
    reason: text('reason'),
    trust: text('trust', { enum: ['first_party'] }).notNull().default('first_party'),
    checksum: text('checksum'),
    healthCheckedAt: timestamp('health_checked_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('tool_install_tenant', t),
    unique('tool_install_ws_tool_uq').on(t.workspaceId, t.toolId),
  ],
);

export const TOOL_CONNECTION_STATES = ['needs_key', 'active', 'failed', 'paused'] as const;
export type ToolConnectionState = (typeof TOOL_CONNECTION_STATES)[number];

/**
 * One connected provider of an installed tool (several per tool). `tool_install.provider_id`
 * stays the tool's default provider; a tool is active when at least one connection is active.
 * Holds no secret: the credential is referenced by name. Removed with its install.
 */
export const toolConnection = pgTable(
  'tool_connection',
  {
    workspaceId: workspaceId(),
    toolId: text('tool_id').notNull(),
    providerId: text('provider_id').notNull(),
    state: text('state', { enum: TOOL_CONNECTION_STATES }).notNull().default('needs_key'),
    credentialName: text('credential_name'),
    /** The provider's own settings (the install's `settings.values` for this provider). */
    settings: jsonb('settings'),
    lastCheck: text('last_check', { enum: ['ok', 'failed', 'never'] }).notNull().default('never'),
    lastMessage: text('last_message'),
    /** Consecutive failed checks (reset by a passing check). */
    failedChecks: integer('failed_checks').notNull().default(0),
    healthCheckedAt: timestamp('health_checked_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('tool_connection_tenant', t),
    primaryKey({ name: 'tool_connection_pk', columns: [t.workspaceId, t.toolId, t.providerId] }),
    foreignKey({
      name: 'tool_connection_install_fk',
      columns: [t.workspaceId, t.toolId],
      foreignColumns: [toolInstall.workspaceId, toolInstall.toolId],
    }).onDelete('cascade'),
  ],
);
export type ToolConnection = typeof toolConnection.$inferSelect;
export type NewToolConnection = typeof toolConnection.$inferInsert;

export const toolJob = pgTable(
  'tool_job',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    toolId: text('tool_id').notNull(),
    providerId: text('provider_id'),
    capability: text('capability').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    externalId: text('external_id'),
    state: text('state', {
      enum: ['queued', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled'],
    })
      .notNull()
      .default('queued'),
    costMicros: micros('cost_micros'),
    nextOffset: text('next_offset'),
    resultRef: text('result_ref'),
    error: jsonb('error'),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('tool_job_tenant', t),
    unique('tool_job_ws_tool_idempotency_uq').on(t.workspaceId, t.toolId, t.idempotencyKey),
  ],
);

/**
 * Provider key-value store (`ProviderCtx.store` in `@ztr/sdk`): small JSON values a tool's
 * provider keeps between calls (idempotency tokens, id ledgers, sync snapshots). One row per
 * (workspace, tool, key); the capability router scopes every read and write to the calling
 * provider's tool, RLS to the workspace. Writes join the caller's transaction.
 */
export const toolKv = pgTable(
  'tool_kv',
  {
    workspaceId: workspaceId(),
    toolId: text('tool_id').notNull(),
    key: text('key').notNull(),
    value: jsonb('value').notNull(),
    ...timestamps(),
  },
  (t) => [tenantPolicy('tool_kv_tenant', t), primaryKey({ columns: [t.workspaceId, t.toolId, t.key] })],
);

/**
 * A human's acknowledgement of a `risk: high` provider (`tools.acknowledge_risk`): one row per
 * (workspace, tool, provider). Until it exists the core refuses to configure the provider and
 * never routes to it. Only a signed-in person records it (never an agent, API key or tool).
 */
export const toolRiskAck = pgTable(
  'tool_risk_ack',
  {
    workspaceId: workspaceId(),
    toolId: text('tool_id').notNull(),
    providerId: text('provider_id').notNull(),
    /** The tool version whose manifest the person saw. */
    toolVersion: text('tool_version').notNull(),
    /** Better Auth user id of the person who acknowledged. */
    acknowledgedBy: text('acknowledged_by').notNull(),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    tenantPolicy('tool_risk_ack_tenant', t),
    primaryKey({ columns: [t.workspaceId, t.toolId, t.providerId] }),
  ],
);

export const credential = pgTable(
  'credential',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    kind: text('kind', { enum: ['api_key', 'smtp_imap', 'ai'] }).notNull(),
    ciphertext: bytea('ciphertext').notNull(),
    nonce: bytea('nonce').notNull(),
    keyVersion: integer('key_version').notNull(),
    meta: jsonb('meta'),
    /** Display-only masked hint computed at store time (never derivable to the value); null on older rows. */
    hint: jsonb('hint'),
    status: text('status', { enum: ['valid', 'invalid', 'unchecked'] }).notNull().default('unchecked'),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('credential_tenant', t),
    unique('credential_ws_name_uq').on(t.workspaceId, t.name),
  ],
);

export const secretLink = pgTable(
  'secret_link',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    tokenHash: bytea('token_hash').notNull(),
    credentialName: text('credential_name').notNull(),
    kind: text('kind', { enum: ['api_key', 'smtp_imap', 'ai'] }).notNull(),
    schema: jsonb('schema'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdBy: text('created_by').notNull(),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('secret_link_tenant', t),
    index('secret_link_ws_token_idx').on(t.workspaceId, t.tokenHash),
  ],
);

/**
 * Audit event log, range-partitioned by month on `occurred_at` (migration
 * `event_partitions`; the generated CREATE TABLE carries `PARTITION BY RANGE`). The primary
 * key includes `occurred_at` because Postgres requires the partition key in every unique
 * constraint. Partitions are created by `ztr_ensure_event_partition(month date)`.
 */
export const event = pgTable(
  'event',
  {
    id: uuid('id').notNull().defaultRandom(),
    workspaceId: workspaceId(),
    type: text('type').notNull(),
    actor: text('actor').notNull(),
    entityType: text('entity_type'),
    entityId: text('entity_id'),
    // The person the event is about (person timeline): `payload.personId` when it is a UUID, else
    // `entity_id` when `entity_type = 'person'`. Set by emitEvent; old rows backfilled by 0028.
    personId: uuid('person_id'),
    payload: jsonb('payload'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'event_pkey', columns: [t.id, t.occurredAt] }),
    tenantPolicy('event_tenant', t),
    index('event_ws_entity_idx').on(t.workspaceId, t.entityType, t.entityId, t.occurredAt),
    index('event_ws_type_idx').on(t.workspaceId, t.type, t.occurredAt),
    index('event_ws_person_idx').on(t.workspaceId, t.personId, t.occurredAt),
  ],
);

export const outbox = pgTable(
  'outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    // References event(id); no FK because event's key is (id, occurred_at) on a partitioned table.
    eventId: uuid('event_id').notNull(),
    topic: text('topic').notNull(),
    payload: jsonb('payload'),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    /** Failed delivery attempts so far; at 10 the row is dead-lettered. */
    attempts: integer('attempts').notNull().default(0),
    /** Not retried before this (exponential backoff after a failure); null = due now. */
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    /** Set when the row gave up; it is never retried again (left for inspection). */
    deadLetteredAt: timestamp('dead_lettered_at', { withTimezone: true }),
    lastError: text('last_error'),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('outbox_tenant', t),
    index('outbox_unpublished_idx').on(t.createdAt).where(sql`${t.publishedAt} is null`),
    // The relay's prune of published rows (migration 0043).
    index('outbox_published_created_idx').on(t.createdAt).where(sql`${t.publishedAt} is not null`),
    index('outbox_pending_idx')
      .on(t.workspaceId, t.createdAt)
      .where(sql`${t.publishedAt} is null and ${t.deadLetteredAt} is null`),
  ],
);

/** What a cost is paid with: `money`, or the credits of a plan the workspace already pays for. */
export const BILLINGS = ['money', 'credits'] as const;

export const usageLedger = pgTable(
  'usage_ledger',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    kind: text('kind', { enum: ['ai', 'provider'] }).notNull(),
    toolId: text('tool_id'),
    provider: text('provider'),
    units: jsonb('units'),
    costMicros: micros('cost_micros').notNull().default(0),
    billing: text('billing', { enum: BILLINGS }).notNull().default('money'),
    runId: text('run_id'),
    /** The vendor's run id when the provider reports a run's cumulative cost (only the increase is recorded). */
    providerRunId: text('provider_run_id'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('usage_ledger_tenant', t),
    index('usage_ledger_ws_occurred_idx').on(t.workspaceId, t.occurredAt),
    index('usage_ledger_provider_run_idx')
      .on(t.workspaceId, t.toolId, t.provider, t.providerRunId)
      .where(sql`${t.providerRunId} is not null`),
    check('usage_ledger_billing_check', sql`${t.billing} in ('money', 'credits')`),
  ],
);

export const SPEND_RESERVATION_KINDS = ['ai', 'provider', 'send'] as const;
export const SPEND_RESERVATION_STATES = ['held', 'settled', 'released'] as const;

/**
 * Money held against the spend caps before a billable attempt. A `held` row
 * counts against the day and month like a ledger row; `settled` means its real cost is in
 * `usage_ledger`; `released` only when the vendor was provably not reached. Written on its own
 * committed transaction, so a caller rolling back (or crashing) keeps it counted.
 */
export const spendReservation = pgTable(
  'spend_reservation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    kind: text('kind', { enum: SPEND_RESERVATION_KINDS }).notNull(),
    toolId: text('tool_id'),
    provider: text('provider'),
    runId: text('run_id'),
    micros: micros('micros').notNull(),
    billing: text('billing', { enum: BILLINGS }).notNull().default('money'),
    state: text('state', { enum: SPEND_RESERVATION_STATES }).notNull().default('held'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    settledAt: timestamp('settled_at', { withTimezone: true }),
  },
  (t) => [
    tenantPolicy('spend_reservation_tenant', t),
    index('spend_reservation_ws_held_idx').on(t.workspaceId, t.createdAt).where(sql`${t.state} = 'held'`),
    check('spend_reservation_kind_check', sql`${t.kind} in ('ai', 'provider', 'send')`),
    check('spend_reservation_state_check', sql`${t.state} in ('held', 'settled', 'released')`),
    check('spend_reservation_micros_check', sql`${t.micros} >= 0`),
    check('spend_reservation_billing_check', sql`${t.billing} in ('money', 'credits')`),
  ],
);

export const idempotencyKey = pgTable(
  'idempotency_key',
  {
    workspaceId: workspaceId(),
    key: text('key').notNull(),
    actionId: text('action_id').notNull(),
    principalId: text('principal_id').notNull(),
    inputHash: text('input_hash').notNull(),
    response: jsonb('response'),
    ...timestamps(),
  },
  (t) => [
    primaryKey({
      name: 'idempotency_key_pkey',
      columns: [t.workspaceId, t.actionId, t.principalId, t.key],
    }),
    tenantPolicy('idempotency_key_tenant', t),
  ],
);

export const webhookReceipt = pgTable(
  'webhook_receipt',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    slug: text('slug').notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    headers: jsonb('headers'),
    body: bytea('body'),
    status: text('status', { enum: ['stored', 'dispatched', 'failed'] }).notNull().default('stored'),
    receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('webhook_receipt_tenant', t),
    unique('webhook_receipt_ws_slug_dedupe_uq').on(t.workspaceId, t.slug, t.dedupeKey),
  ],
);

export const workspaceSettings = pgTable(
  'workspace_settings',
  {
    workspaceId: workspaceId()
      .primaryKey()
      .references(() => organization.id, { onDelete: 'cascade' }),
    timezone: text('timezone').notNull().default('UTC'),
    regions: text('regions').array().notNull().default([]),
    motion: text('motion'),
    quietHours: jsonb('quiet_hours'),
    frequencyCap: jsonb('frequency_cap'),
    /** Replaced by `chatApprovals`; kept as a column so no data is rewritten. */
    agentMayApproveOutbound: boolean('agent_may_approve_outbound').notNull().default(false),
    secretEntry: text('secret_entry', { enum: ['secure_link', 'direct'] })
      .notNull()
      .default('direct'),
    aiBudget: jsonb('ai_budget'),
    wizard: jsonb('wizard'),
    /** Dismissed route suggestions per user: `{ [userId]: { [suggestionId]: dismissedAtIso } }`. */
    routeDismissals: jsonb('route_dismissals'),
    /** What an owner assistant may run without a ticket; see apps/core/src/usage/limits.ts. */
    approvalMode: text('approval_mode', { enum: ['ask_every', 'ask_launches', 'within_limits'] })
      .notNull()
      .default('ask_launches'),
    /** Whether an owner's MCP client may decide approvals in chat; replaces `agentMayApproveOutbound`. */
    chatApprovals: boolean('chat_approvals').notNull().default(true),
    /** `{ maxRecipients }`: people in one launch that may start without asking (default 200 when null). */
    launchLimits: jsonb('launch_limits'),
    /** Null until the owner confirmed the limits once; after that only a person loosens them. */
    limitsConfirmedAt: timestamp('limits_confirmed_at', { withTimezone: true }),
    /** Whether the day and month amounts in `aiBudget` hold calls back; off until somebody switches it on (0045). */
    spendingLimitEnabled: boolean('spending_limit_enabled').notNull().default(false),
    /** The sender's postal address, printed under the unsubscribe line; null until someone enters it. */
    postalAddress: text('postal_address'),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('workspace_settings_tenant', t),
    check('workspace_settings_approval_mode_check', sql`${t.approvalMode} in ('ask_every', 'ask_launches', 'within_limits')`),
  ],
);

/**
 * The rules of one sending tool (0045; apps/core/src/gate/sending-rules.ts reads them). Every value is optional: null
 * is the default. `hours` is when messages go out, in whole hours: from `start` (0-23) until `end` (1-24), over
 * midnight when `end` is before `start`, or `any`. `postalAddress` only on the `email` row. No foreign key to
 * `tool_install`: a workspace's own mailbox counts as `email` without that tool.
 */
export const sendingRule = pgTable(
  'sending_rule',
  {
    workspaceId: workspaceId(),
    toolId: text('tool_id').notNull(),
    timezone: text('timezone'),
    hours: jsonb('hours').$type<{ start: number; end: number } | 'any'>(),
    messagesPerPerson: jsonb('messages_per_person').$type<{ max: number; days: number }>(),
    postalAddress: text('postal_address'),
    ...timestamps(),
  },
  (t) => [tenantPolicy('sending_rule_tenant', t), primaryKey({ name: 'sending_rule_pk', columns: [t.workspaceId, t.toolId] })],
);

export const importJob = pgTable(
  'import_job',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    status: text('status', { enum: ['queued', 'running', 'succeeded', 'failed', 'cancelled'] })
      .notNull()
      .default('queued'),
    sourceRecordId: uuid('source_record_id').references(() => sourceRecord.id, { onDelete: 'set null' }),
    total: integer('total').notNull().default(0),
    created: integer('created').notNull().default(0),
    updated: integer('updated').notNull().default(0),
    skipped: integer('skipped').notNull().default(0),
    errors: jsonb('errors'),
    ...timestamps(),
  },
  (t) => [tenantPolicy('import_job_tenant', t)],
);

export const erasureJob = pgTable(
  'erasure_job',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    // No FK: the job outlives the person it erases.
    personId: uuid('person_id').notNull(),
    status: text('status', { enum: ['queued', 'running', 'succeeded', 'failed'] })
      .notNull()
      .default('queued'),
    steps: jsonb('steps'),
    receipt: jsonb('receipt'),
    ...timestamps(),
  },
  (t) => [tenantPolicy('erasure_job_tenant', t)],
);

/**
 * One row per instance: a check value of `ZTR_SECRET_KEY` (an HMAC of a fixed constant under a key
 * derived from it), stored on first boot. A later boot under another key (a restore without the
 * original deploy/.env) refuses to start instead of silently losing suppressions and credentials.
 * No workspace: it is the instance's, not a tenant's.
 */
export const instanceKeyCheck = pgTable(
  'instance_key_check',
  {
    id: integer('id').primaryKey().default(1),
    checkValue: bytea('check_value').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [check('instance_key_check_single_row', sql`${t.id} = 1`)],
);

/**
 * `system.next`: per principal, the newest event its `since` already showed, as the
 * event's `occurred_at` in epoch microseconds. Written on its own committed connection and only moved
 * forward (`greatest`), so two calls at once never move it back.
 */
export const nextSeen = pgTable(
  'next_seen',
  {
    workspaceId: workspaceId(),
    principalId: text('principal_id').notNull(),
    eventCursor: bigint('event_cursor', { mode: 'number' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [tenantPolicy('next_seen_tenant', t), primaryKey({ name: 'next_seen_pk', columns: [t.workspaceId, t.principalId] })],
);

export const RUN_AUTHORIZED_BY = ['person', 'chat', 'limits'] as const;

/**
 * Run authority: the maximum a started run may spend (`max_micros`, the start action's
 * execution budget) and what it has claimed so far. Opened by core after a paid start action; job ticks
 * (`JobCtx.withRun`) and manual refreshes of the same run claim from the same row.
 */
export const runAuthority = pgTable(
  'run_authority',
  {
    workspaceId: workspaceId(),
    toolId: text('tool_id').notNull(),
    runId: text('run_id').notNull(),
    maxMicros: micros('max_micros').notNull(),
    spentMicros: micros('spent_micros').notNull().default(0),
    startedBy: text('started_by').notNull(),
    authorizedBy: text('authorized_by', { enum: RUN_AUTHORIZED_BY }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    tenantPolicy('run_authority_tenant', t),
    primaryKey({ name: 'run_authority_pk', columns: [t.workspaceId, t.toolId, t.runId] }),
    check('run_authority_authorized_by_check', sql`${t.authorizedBy} in ('person', 'chat', 'limits')`),
    check('run_authority_micros_check', sql`${t.maxMicros} >= 0 and ${t.spentMicros} >= 0`),
  ],
);

/** One row per spend cap and UTC day a reservation was refused (`budget.exhausted` once a day). */
export const budgetNotice = pgTable(
  'budget_notice',
  {
    workspaceId: workspaceId(),
    cap: text('cap', { enum: ['per_hour', 'per_day', 'per_month'] }).notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    tenantPolicy('budget_notice_tenant', t),
    primaryKey({ name: 'budget_notice_pk', columns: [t.workspaceId, t.cap, t.day] }),
    check('budget_notice_cap_check', sql`${t.cap} in ('per_hour', 'per_day', 'per_month')`),
  ],
);

export const NOTIFY_CHANNELS = ['telegram', 'email', 'webhook'] as const;
export const NOTIFY_DELIVERY_STATES = ['queued', 'sent', 'failed', 'uncertain'] as const;

/**
 * Notification destinations: a Telegram chat with the owner's own bot, an email address or a
 * webhook. `secret_ref` names an encrypted credential (the webhook's signing secret), never a value. `verify` holds a
 * pending pairing or email code as a hash (`codeHash`, `expiresAt`, `tries`, `locked`).
 */
export const notificationDestination = pgTable(
  'notification_destination',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    channel: text('channel', { enum: NOTIFY_CHANNELS }).notNull(),
    address: jsonb('address').notNull().default({}),
    secretRef: text('secret_ref'),
    categories: text('categories').array().notNull(),
    verify: jsonb('verify'),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    pausedAt: timestamp('paused_at', { withTimezone: true }),
    failures: integer('failures').notNull().default(0),
    /** `{ start, end }`, the hours that hold messages back (start = end: never); null is the default (0045). */
    quietHours: jsonb('quiet_hours').$type<{ start: number; end: number }>(),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('notification_destination_tenant', t),
    check('notification_destination_channel_check', sql`${t.channel} in ('telegram', 'email', 'webhook')`),
  ],
);

/**
 * One notification per (destination, event). `kind` `verify` and `test` rows carry a fresh id in
 * `event_id`. `held`: waiting for quiet hours to end (sent grouped). `sending_at`: an attempt began; a retry that finds
 * it set without an outcome records `uncertain` and does not send again.
 */
export const notificationDelivery = pgTable(
  'notification_delivery',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    destinationId: uuid('destination_id')
      .notNull()
      .references(() => notificationDestination.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id').notNull(),
    kind: text('kind', { enum: ['event', 'verify', 'test'] }).notNull().default('event'),
    category: text('category').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    state: text('state', { enum: NOTIFY_DELIVERY_STATES }).notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    held: boolean('held').notNull().default(false),
    sendingAt: timestamp('sending_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    lastError: text('last_error'),
    /**
     * The mailbox an email notification was reserved on (`sendOwnerMail` in dispatch/send.ts, under the
     * channel_account row lock) and when. It counts toward that mailbox's daily cap (`countAccountSends`) once
     * reserved; a definite send failure clears both.
     */
    channelAccountId: uuid('channel_account_id').references(() => channelAccount.id, { onDelete: 'set null' }),
    reservedAt: timestamp('reserved_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('notification_delivery_tenant', t),
    unique('notification_delivery_dest_event_uq').on(t.workspaceId, t.destinationId, t.eventId),
    index('notification_delivery_dest_state_idx').on(t.workspaceId, t.destinationId, t.state),
    check('notification_delivery_state_check', sql`${t.state} in ('queued', 'sent', 'failed', 'uncertain')`),
    check('notification_delivery_kind_check', sql`${t.kind} in ('event', 'verify', 'test')`),
  ],
);
