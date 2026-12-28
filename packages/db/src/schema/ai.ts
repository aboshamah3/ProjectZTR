// AI layer tables: the offer interview's answers and the summary drafts are grounded in.
import { jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { tenantPolicy, workspaceId } from '../rls.js';

const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const OFFER_STATUSES = ['draft', 'final'] as const;

/** One row per interview; the latest `final` row is the workspace's offer. */
export const offer = pgTable(
  'offer',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    status: text('status', { enum: OFFER_STATUSES }).notNull().default('draft'),
    /** `{ question, answer }[]` in the order asked; `answer: null` marks the pending question. */
    answers: jsonb('answers').$type<{ question: string; answer: string | null }[]>().notNull().default([]),
    /** `OfferSummary` once the interview is complete. */
    summary: jsonb('summary'),
    ...timestamps(),
  },
  (t) => [tenantPolicy('offer_tenant', t)],
);
