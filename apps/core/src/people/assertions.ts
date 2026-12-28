// Field assertions: every known value of a field carries its own provenance; the
// displayed value is chosen per field at read time.
import { sql } from 'drizzle-orm';
import { schema, type Tx } from '@ztr/db';

export interface AssertionInput {
  entityType: string;
  entityId: string;
  field: string;
  value: unknown;
  sourceRecordId: string | null;
  method: string;
  confidence?: number;
  lockedByUser?: boolean;
  /** Defaults to now. */
  observedAt?: Date;
  /** After this instant the assertion is no longer displayed. */
  expiresAt?: Date | null;
  permittedUse?: string[];
}

/** Appends one assertion in the caller's (workspace-scoped) transaction. */
export async function recordAssertion(tx: Tx, a: AssertionInput): Promise<void> {
  await tx.insert(schema.fieldAssertion).values({
    workspaceId: sql`current_setting('app.workspace_id')`,
    entityType: a.entityType,
    entityId: a.entityId,
    field: a.field,
    value: a.value ?? null,
    sourceRecordId: a.sourceRecordId,
    method: a.method,
    confidence: a.confidence ?? null,
    lockedByUser: a.lockedByUser ?? false,
    ...(a.observedAt ? { observedAt: a.observedAt } : {}),
    expiresAt: a.expiresAt ?? null,
    permittedUse: a.permittedUse ?? [],
  });
}

export interface DisplayedField {
  value: unknown;
  source: string | null;
  sourceRecordId: string | null;
  method: string;
  observedAt: Date;
  confidence: number | null;
  lockedByUser: boolean;
}

/**
 * The winning assertion per field: `locked_by_user` wins (the latest lock among several);
 * else highest confidence, then latest `observed_at`. Expired assertions are ignored.
 */
export async function displayFields(
  tx: Tx,
  entityType: string,
  entityId: string,
  now: Date = new Date(),
): Promise<Record<string, DisplayedField>> {
  const res = await tx.execute<{
    field: string;
    value: unknown;
    source: string | null;
    source_record_id: string | null;
    method: string;
    observed_at: string | Date;
    confidence: number | null;
    locked_by_user: boolean;
  }>(sql`
    select distinct on (fa.field)
      fa.field, fa.value, sr.source, fa.source_record_id, fa.method, fa.observed_at,
      fa.confidence, fa.locked_by_user
    from field_assertion fa
    left join source_record sr on sr.id = fa.source_record_id
    where fa.entity_type = ${entityType}
      and fa.entity_id = ${entityId}::uuid
      and (fa.expires_at is null or fa.expires_at > ${now.toISOString()}::timestamptz)
    order by fa.field,
      fa.locked_by_user desc,
      case when fa.locked_by_user then fa.observed_at end desc nulls last,
      fa.confidence desc nulls last,
      fa.observed_at desc,
      fa.created_at desc,
      fa.id desc
  `);
  const out: Record<string, DisplayedField> = {};
  for (const r of res.rows) {
    out[r.field] = {
      value: r.value,
      source: r.source,
      sourceRecordId: r.source_record_id,
      method: r.method,
      observedAt: new Date(r.observed_at),
      confidence: r.confidence === null ? null : Number(r.confidence),
      lockedByUser: r.locked_by_user,
    };
  }
  return out;
}

/** Display value per field (see `displayFields` for the rules). */
export async function displayValues(
  tx: Tx,
  entityType: string,
  entityId: string,
  now?: Date,
): Promise<Record<string, unknown>> {
  const fields = await displayFields(tx, entityType, entityId, now);
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.value]));
}
