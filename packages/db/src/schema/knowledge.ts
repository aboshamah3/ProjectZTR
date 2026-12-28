// "What we know" tables: provenance of raw records and per-field assertions.
import { boolean, index, jsonb, pgTable, real, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { tenantPolicy, workspaceId } from '../rls.js';

const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const sourceRecord = pgTable(
  'source_record',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    source: text('source', { enum: ['csv', 'form', 'manual', 'module'] }).notNull(),
    toolId: text('tool_id'),
    /** A tool's prospecting source (`prospecting.sources[].id`), its run and the result row saved. */
    sourceId: text('source_id'),
    runId: text('run_id'),
    resultId: text('result_id'),
    raw: jsonb('raw').notNull(),
    rights: text('rights', { enum: ['user_attested', 'first_party', 'provider_licensed'] }).notNull(),
    attestedBy: text('attested_by'),
    retainUntil: timestamp('retain_until', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('source_record_tenant', t),
    index('source_record_ws_source_idx').on(t.workspaceId, t.source),
    index('source_record_ws_tool_run_idx').on(t.workspaceId, t.toolId, t.runId),
  ],
);

export const fieldAssertion = pgTable(
  'field_assertion',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    field: text('field').notNull(),
    value: jsonb('value'),
    sourceRecordId: uuid('source_record_id').references(() => sourceRecord.id, { onDelete: 'set null' }),
    method: text('method').notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true }).defaultNow().notNull(),
    confidence: real('confidence'),
    permittedUse: text('permitted_use').array().notNull().default([]),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    lockedByUser: boolean('locked_by_user').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('field_assertion_tenant', t),
    index('field_assertion_ws_entity_field_idx').on(t.workspaceId, t.entityType, t.entityId, t.field),
  ],
);
