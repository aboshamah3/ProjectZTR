// "Selling" tables: pipelines, lists and campaigns with enrollments.
import { sql } from 'drizzle-orm';
import {
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { tenantPolicy, workspaceId } from '../rls.js';
import { channelAccount } from './talking.js';
import { organizationRecord, person } from './who.js';

const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const pipeline = pgTable(
  'pipeline',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    ...timestamps(),
  },
  (t) => [tenantPolicy('pipeline_tenant', t)],
);

export const pipelineStage = pgTable(
  'pipeline_stage',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    pipelineId: uuid('pipeline_id')
      .notNull()
      .references(() => pipeline.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    position: integer('position').notNull(),
    kind: text('kind', { enum: ['open', 'won', 'lost'] }).notNull().default('open'),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('pipeline_stage_tenant', t),
    unique('pipeline_stage_ws_pipeline_position_uq').on(t.workspaceId, t.pipelineId, t.position),
  ],
);

export const deal = pgTable(
  'deal',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    personId: uuid('person_id').references(() => person.id, { onDelete: 'set null' }),
    organizationId: uuid('organization_id').references(() => organizationRecord.id, {
      onDelete: 'set null',
    }),
    stageId: uuid('stage_id')
      .notNull()
      .references(() => pipelineStage.id),
    title: text('title').notNull(),
    valueCents: bigint('value_cents', { mode: 'number' }),
    currency: text('currency'),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('deal_tenant', t),
    index('deal_ws_stage_idx').on(t.workspaceId, t.stageId),
    index('deal_ws_person_idx').on(t.workspaceId, t.personId),
  ],
);

export const contactList = pgTable(
  'contact_list',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    filter: jsonb('filter').notNull(),
    /** `live`: membership follows `filter`; `fixed`: membership is the latest snapshot, changed by hand. */
    kind: text('kind', { enum: ['live', 'fixed'] }).notNull().default('live'),
    snapshotVersion: integer('snapshot_version').notNull().default(0),
    ...timestamps(),
  },
  (t) => [tenantPolicy('contact_list_tenant', t)],
);

export const contactListSnapshot = pgTable(
  'contact_list_snapshot',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    listId: uuid('list_id')
      .notNull()
      .references(() => contactList.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    personIds: uuid('person_ids').array().notNull().default([]),
    takenAt: timestamp('taken_at', { withTimezone: true }).defaultNow().notNull(),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('contact_list_snapshot_tenant', t),
    unique('contact_list_snapshot_ws_list_version_uq').on(t.workspaceId, t.listId, t.version),
  ],
);

export const campaign = pgTable(
  'campaign',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    status: text('status', { enum: ['draft', 'active', 'paused', 'archived'] })
      .notNull()
      .default('draft'),
    version: integer('version').notNull().default(1),
    purpose: text('purpose'),
    goalEvent: text('goal_event'),
    reentry: text('reentry', { enum: ['never', 'after_exit'] }).notNull().default('never'),
    expiresAfterDays: integer('expires_after_days'),
    /** `native`: core's dispatcher sends; `sequencer`: steps are handed to `sequence.run@1`. */
    delivery: text('delivery', { enum: ['native', 'sequencer'] }).notNull().default('native'),
    ...timestamps(),
  },
  (t) => [tenantPolicy('campaign_tenant', t)],
);

/** Every campaign step kind (mirrors @ztr/sdk `STEP_KINDS`; migration 0030). */
export const CAMPAIGN_STEP_KINDS = ['email', 'wait', 'whatsapp_template', 'telegram_message', 'linkedin_task', 'call'] as const;

export const campaignStep = pgTable(
  'campaign_step',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => campaign.id, { onDelete: 'cascade' }),
    campaignVersion: integer('campaign_version').notNull(),
    position: integer('position').notNull(),
    // email and wait are core's; the others are declared by channel tools (`outreach.steps[]`, @ztr/sdk StepKind).
    kind: text('kind', { enum: CAMPAIGN_STEP_KINDS }).notNull(),
    waitHours: integer('wait_hours'),
    subjectTemplate: text('subject_template'),
    bodyTemplate: text('body_template'),
    /** A tool step's settings, validated against the tool's config schema when saved (null for email and wait). */
    config: jsonb('config'),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('campaign_step_tenant', t),
    unique('campaign_step_ws_campaign_version_position_uq').on(
      t.workspaceId,
      t.campaignId,
      t.campaignVersion,
      t.position,
    ),
  ],
);

export const ENROLLMENT_STATES = [
  'active',
  'paused',
  'completed',
  'exited_goal',
  'exited_reply',
  'exited_unsub',
  'exited_bounce',
  'failed',
] as const;

export const enrollment = pgTable(
  'enrollment',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    personId: uuid('person_id')
      .notNull()
      .references(() => person.id, { onDelete: 'cascade' }),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => campaign.id, { onDelete: 'cascade' }),
    campaignVersion: integer('campaign_version').notNull(),
    channelAccountId: uuid('channel_account_id').references(() => channelAccount.id, {
      onDelete: 'set null',
    }),
    state: text('state', { enum: ENROLLMENT_STATES }).notNull().default('active'),
    stepPosition: integer('step_position').notNull().default(0),
    version: integer('version').notNull().default(0),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    expectedTransition: text('expected_transition'),
    deadlineAt: timestamp('deadline_at', { withTimezone: true }),
    pausedReason: text('paused_reason'),
    /** The launch that enrolled this person; null for enrollments from before launches. */
    launchId: uuid('launch_id').references((): AnyPgColumn => campaignLaunch.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('enrollment_tenant', t),
    index('enrollment_ws_launch_idx').on(t.workspaceId, t.launchId),
    // One live (non-terminal) enrollment per person and campaign.
    uniqueIndex('enrollment_ws_person_campaign_live_uq')
      .on(t.workspaceId, t.personId, t.campaignId)
      .where(sql`${t.state} in ('active', 'paused')`),
    index('enrollment_ws_account_next_run_idx')
      .on(t.workspaceId, t.channelAccountId, t.nextRunAt)
      .where(sql`${t.state} = 'active'`),
  ],
);

export const LAUNCH_STATUSES = ['draft', 'in_review', 'approved', 'running', 'paused', 'finished', 'cancelled'] as const;

/**
 * One launch of a campaign: it owns the audience (a frozen snapshot of a list, or the
 * picked people), the senders, the limits and the approval. `senders` is `Sender[]` (one entry
 * per channel, see apps/core/src/campaigns/launch.ts).
 */
/** What `campaign_launch.authorization` holds. */
export interface LaunchAuthorization {
  by: 'person' | 'chat' | 'limits';
  principalId: string;
  at: string;
  recipients: number;
  contentHash: string;
}

export const campaignLaunch = pgTable(
  'campaign_launch',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => campaign.id, { onDelete: 'cascade' }),
    campaignVersion: integer('campaign_version').notNull(),
    listId: uuid('list_id').references(() => contactList.id, { onDelete: 'set null' }),
    listSnapshotVersion: integer('list_snapshot_version'),
    status: text('status', { enum: LAUNCH_STATUSES }).notNull().default('draft'),
    senders: jsonb('senders').notNull().default([]),
    maxPerDay: integer('max_per_day'),
    maxTotal: integer('max_total'),
    maxCostMicros: bigint('max_cost_micros', { mode: 'number' }),
    contentHash: text('content_hash'),
    approvalId: uuid('approval_id'),
    /**
     * Who authorised this launch to send, for which content and how many people:
     * `{ by: 'person' | 'chat' | 'limits', principalId, at, recipients, contentHash }`. Null before
     * approval, and on launches approved before migration 0038 (their approval row decides).
     */
    authorization: jsonb('authorization').$type<LaunchAuthorization>(),
    createdBy: text('created_by').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('campaign_launch_tenant', t),
    index('campaign_launch_ws_campaign_idx').on(t.workspaceId, t.campaignId, t.createdAt),
  ],
);

export const campaignLaunchRecipient = pgTable(
  'campaign_launch_recipient',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    launchId: uuid('launch_id')
      .notNull()
      .references(() => campaignLaunch.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => person.id, { onDelete: 'cascade' }),
    state: text('state', { enum: ['included', 'excluded', 'removed'] }).notNull().default('included'),
    excludedReason: text('excluded_reason'),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('campaign_launch_recipient_tenant', t),
    unique('campaign_launch_recipient_ws_launch_person_uq').on(t.workspaceId, t.launchId, t.personId),
  ],
);

export const campaignLaunchMessage = pgTable(
  'campaign_launch_message',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    launchId: uuid('launch_id')
      .notNull()
      .references(() => campaignLaunch.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => person.id, { onDelete: 'cascade' }),
    stepPosition: integer('step_position').notNull(),
    channel: text('channel').notNull(),
    senderRef: text('sender_ref'),
    subject: text('subject'),
    body: text('body'),
    payload: jsonb('payload'),
    contentHash: text('content_hash'),
    state: text('state', { enum: ['ready', 'flagged', 'skipped'] }).notNull().default('ready'),
    flag: text('flag'),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('campaign_launch_message_tenant', t),
    unique('campaign_launch_message_ws_launch_person_step_uq').on(t.workspaceId, t.launchId, t.personId, t.stepPosition),
  ],
);
