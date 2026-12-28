// Person-first "who" tables. Better Auth owns `organization`, hence `organization_record`.
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { tenantPolicy, workspaceId } from '../rls.js';

const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const person = pgTable(
  'person',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    kind: text('kind', { enum: ['business_contact', 'unknown'] }).notNull(),
    displayName: text('display_name'),
    timezone: text('timezone'),
    country: text('country'),
    motion: text('motion', { enum: ['b2b_prospecting', 'opt_in'] }).notNull().default('opt_in'),
    /** How the workspace knows a person added by hand; null when nobody said (imports, forms, replies). */
    relationship: text('relationship', { enum: ['business_contact', 'knows_me'] }),
    erasedAt: timestamp('erased_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('person_tenant', t),
    unique('person_ws_id_uq').on(t.workspaceId, t.id),
    // The People list pages newest first; search matches names by substring.
    index('person_ws_created_idx').on(t.workspaceId, t.createdAt.desc(), t.id.desc()),
    index('person_display_name_trgm_idx').using('gin', sql`${t.displayName} gin_trgm_ops`),
  ],
);

export const organizationRecord = pgTable(
  'organization_record',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    domain: text('domain'),
    country: text('country'),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('organization_record_tenant', t),
    uniqueIndex('organization_record_ws_domain_uq')
      .on(t.workspaceId, t.domain)
      .where(sql`${t.domain} is not null`),
    index('organization_record_name_trgm_idx').using('gin', sql`${t.name} gin_trgm_ops`),
    unique('organization_record_ws_id_uq').on(t.workspaceId, t.id),
  ],
);

export const affiliation = pgTable(
  'affiliation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    personId: uuid('person_id')
      .notNull()
      .references(() => person.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizationRecord.id, { onDelete: 'cascade' }),
    title: text('title'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    isPrimary: boolean('is_primary').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('affiliation_tenant', t),
    index('affiliation_ws_person_idx').on(t.workspaceId, t.personId),
    index('affiliation_ws_org_idx').on(t.workspaceId, t.organizationId),
  ],
);

export const contactPoint = pgTable(
  'contact_point',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    personId: uuid('person_id')
      .notNull()
      .references(() => person.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['email', 'phone', 'platform_id'] }).notNull(),
    platform: text('platform'),
    valueRaw: text('value_raw').notNull(),
    valueCanonical: text('value_canonical').notNull(),
    verificationState: text('verification_state', {
      enum: ['unverified', 'valid', 'invalid', 'risky', 'unknown'],
    })
      .notNull()
      .default('unverified'),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('contact_point_tenant', t),
    // platform is NULL for emails/phones: NULLS NOT DISTINCT (Postgres 15+) makes NULLs collide.
    unique('contact_point_ws_kind_platform_value_uq')
      .on(t.workspaceId, t.kind, t.platform, t.valueCanonical)
      .nullsNotDistinct(),
    index('contact_point_ws_person_idx').on(t.workspaceId, t.personId),
    index('contact_point_value_trgm_idx').using('gin', sql`${t.valueCanonical} gin_trgm_ops`),
    check('contact_point_kind_ck', sql`${t.kind} in ('email', 'phone', 'platform_id')`),
    // A platform id names its platform (telegram, linkedin, …); emails and phones have none.
    check('contact_point_platform_ck', sql`(${t.kind} = 'platform_id') = (${t.platform} is not null)`),
  ],
);

export const entityRedirect = pgTable(
  'entity_redirect',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    entityType: text('entity_type').notNull(),
    fromId: uuid('from_id').notNull(),
    toId: uuid('to_id').notNull(),
    mergedBy: text('merged_by'),
    mergedAt: timestamp('merged_at', { withTimezone: true }).defaultNow().notNull(),
    undoneAt: timestamp('undone_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('entity_redirect_tenant', t),
    index('entity_redirect_ws_from_idx').on(t.workspaceId, t.entityType, t.fromId),
    index('entity_redirect_ws_to_idx').on(t.workspaceId, t.entityType, t.toId),
  ],
);

export const servicePrincipal = pgTable(
  'service_principal',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    kind: text('kind', { enum: ['api_key', 'oauth_client', 'ai_run', 'system'] }).notNull(),
    externalRef: text('external_ref'),
    ...timestamps(),
  },
  (t) => [
    tenantPolicy('service_principal_tenant', t),
    index('service_principal_ws_kind_idx').on(t.workspaceId, t.kind),
  ],
);
