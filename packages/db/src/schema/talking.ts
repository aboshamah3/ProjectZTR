// "Talking" tables: sending identities, conversations, messages, delivery events.
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  boolean,
} from 'drizzle-orm/pg-core';
import { tenantPolicy, workspaceId } from '../rls.js';
import { contactPoint, person } from './who.js';

const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const channelAccount = pgTable(
  'channel_account',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    // `gmail`: Gmail API over OAuth; `microsoft`: Microsoft Graph over OAuth.
    // Plain text columns: new values need no migration.
    kind: text('kind', { enum: ['smtp_imap', 'gmail', 'microsoft'] }).notNull().default('smtp_imap'),
    address: text('address').notNull(),
    displayName: text('display_name'),
    // `needs_reauth`: the OAuth grant expired or was revoked; a human reconnects it.
    status: text('status', { enum: ['active', 'paused', 'disconnected', 'needs_reauth'] }).notNull().default('active'),
    dailyCap: integer('daily_cap').notNull().default(30),
    health: jsonb('health'),
    // References `credential` (a later task owns that table); plain uuid here.
    credentialId: uuid('credential_id'),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    imapCursor: jsonb('imap_cursor'),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('channel_account_tenant', t),
    unique('channel_account_ws_address_uq').on(t.workspaceId, t.address),
  ],
);

export const conversation = pgTable(
  'conversation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    personId: uuid('person_id').references(() => person.id, { onDelete: 'set null' }),
    channelAccountId: uuid('channel_account_id').references(() => channelAccount.id, {
      onDelete: 'set null',
    }),
    subject: text('subject'),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    status: text('status', { enum: ['open', 'closed'] }).notNull().default('open'),
    needsReview: boolean('needs_review').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('conversation_tenant', t),
    index('conversation_ws_person_idx').on(t.workspaceId, t.personId),
    index('conversation_ws_last_message_idx').on(t.workspaceId, t.lastMessageAt),
  ],
);

export const participant = pgTable(
  'participant',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversation.id, { onDelete: 'cascade' }),
    contactPointId: uuid('contact_point_id')
      .notNull()
      .references(() => contactPoint.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('participant_tenant', t),
    unique('participant_ws_conversation_cp_uq').on(t.workspaceId, t.conversationId, t.contactPointId),
  ],
);

export const message = pgTable(
  'message',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversation.id, { onDelete: 'cascade' }),
    direction: text('direction', { enum: ['out', 'in'] }).notNull(),
    rfcMessageId: text('rfc_message_id'),
    inReplyTo: text('in_reply_to'),
    references: text('references').array(),
    subject: text('subject'),
    bodyText: text('body_text'),
    bodyHtml: text('body_html'),
    classification: text('classification'),
    classifiedBy: text('classified_by', { enum: ['rule', 'ai'] }),
    // References `dispatch`.
    dispatchId: uuid('dispatch_id'),
    receivedAt: timestamp('received_at', { withTimezone: true }),
    rawRef: text('raw_ref'),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('message_tenant', t),
    unique('message_ws_rfc_message_id_uq').on(t.workspaceId, t.rfcMessageId),
    index('message_ws_conversation_idx').on(t.workspaceId, t.conversationId),
  ],
);

export const deliveryEvent = pgTable(
  'delivery_event',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    // References `dispatch`; plain uuid here.
    dispatchId: uuid('dispatch_id').notNull(),
    kind: text('kind', {
      enum: ['accepted', 'delivered', 'bounced', 'complained', 'opened'],
    }).notNull(),
    providerRef: text('provider_ref'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
    raw: jsonb('raw'),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('delivery_event_tenant', t),
    index('delivery_event_ws_dispatch_idx').on(t.workspaceId, t.dispatchId),
  ],
);
