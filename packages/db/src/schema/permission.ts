// Permission ledger and suppression list. `permission_event` is append-only.
import { sql } from 'drizzle-orm';
import { check, customType, type AnyPgColumn, index, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { tenantPolicy, workspaceId } from '../rls.js';
import { contactPoint, person } from './who.js';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

/**
 * Outbound channels. Core's `gate/channels.ts` builds its `Channel` type from this
 * list; the CHECK constraints below (migration 0014) keep the columns to these values.
 */
export const OUTBOUND_CHANNELS = ['email', 'whatsapp', 'telegram', 'voice', 'linkedin'] as const;

const channelCheck = (name: string, col: AnyPgColumn) =>
  check(name, sql`${col} in (${sql.raw(OUTBOUND_CHANNELS.map((c) => `'${c}'`).join(', '))})`);

const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * Append-only: the `permission_event_append_only` trigger (migrations 0004, 0008) rejects UPDATE
 * and DELETE, except the erasure transition (person_id and contact_point_id set to null) made by
 * the SECURITY DEFINER function `ztr_detach_permission_events`.
 */
export const permissionEvent = pgTable(
  'permission_event',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    // Nullable only for erasure: `ztr_detach_permission_events` (migration 0008) nulls it.
    personId: uuid('person_id').references(() => person.id),
    contactPointId: uuid('contact_point_id').references(() => contactPoint.id),
    channel: text('channel', { enum: OUTBOUND_CHANNELS }).notNull().default('email'),
    purpose: text('purpose', { enum: ['marketing', 'service', 'requested_reply'] }).notNull(),
    kind: text('kind', { enum: ['grant', 'withdraw'] }).notNull(),
    lawfulBasis: text('lawful_basis', { enum: ['consent', 'legitimate_interest', 'contract'] }).notNull(),
    jurisdiction: text('jurisdiction'),
    surface: text('surface'),
    noticeVersion: text('notice_version'),
    evidence: jsonb('evidence'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('permission_event_tenant', t),
    index('permission_event_ws_person_idx').on(t.workspaceId, t.personId, t.occurredAt),
    channelCheck('permission_event_channel_ck', t.channel),
  ],
);

export const suppression = pgTable(
  'suppression',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    channel: text('channel', { enum: OUTBOUND_CHANNELS }).notNull().default('email'),
    fingerprint: bytea('fingerprint').notNull(),
    reason: text('reason', {
      enum: ['unsubscribe', 'complaint', 'bounce', 'manual', 'erasure'],
    }).notNull(),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('suppression_tenant', t),
    unique('suppression_ws_channel_fingerprint_uq').on(t.workspaceId, t.channel, t.fingerprint),
    channelCheck('suppression_channel_ck', t.channel),
  ],
);
