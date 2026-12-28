// Public ingress tables: enquiry forms and the fixed-window rate limiter that guards
// every unauthenticated route.
import { integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { tenantPolicy, workspaceId } from '../rls.js';

const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const FORM_FIELDS = ['name', 'email', 'phone', 'company', 'message'] as const;
export type FormField = (typeof FORM_FIELDS)[number];

export const form = pgTable(
  'form',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    fields: jsonb('fields').$type<FormField[]>().notNull(),
    consentText: text('consent_text').notNull(),
    noticeVersion: text('notice_version').notNull(),
    successMessage: text('success_message').notNull(),
    ...timestamps(),
  },
  (t) => [tenantPolicy('form_tenant', t), unique('form_ws_slug_uq').on(t.workspaceId, t.slug)],
);

/**
 * Fixed-window counters: one row per (workspace, bucket, window start). Buckets never hold raw
 * IP addresses, only keyed hashes.
 */
export const rateLimitWindow = pgTable(
  'rate_limit_window',
  {
    workspaceId: workspaceId(),
    bucket: text('bucket').notNull(),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    count: integer('count').notNull().default(0),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'rate_limit_window_pkey', columns: [t.workspaceId, t.bucket, t.windowStart] }),
    tenantPolicy('rate_limit_window_tenant', t),
  ],
);
