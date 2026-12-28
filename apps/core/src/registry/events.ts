import { schema, type Tx } from '@ztr/db';
import { redact } from '../credentials/redact.js';

export interface EventInput {
  type: string;
  actor: string;
  entityType?: string;
  entityId?: string;
  payload: unknown;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The person an event is about (the person timeline): `payload.personId` when it is a UUID, else
 * `entityId` when `entityType` is `person`. Migration 0028's backfill applies the same rule.
 */
export function personIdOf(e: Pick<EventInput, 'entityType' | 'entityId' | 'payload'>): string | null {
  const p = e.payload;
  if (p && typeof p === 'object' && !Array.isArray(p)) {
    const v = (p as Record<string, unknown>).personId;
    if (typeof v === 'string' && UUID_RE.test(v)) return v;
  }
  if (e.entityType === 'person' && typeof e.entityId === 'string' && UUID_RE.test(e.entityId)) return e.entityId;
  return null;
}

/**
 * Writes one audit `event` row and its `outbox` row in the caller's transaction. The payload
 * passes through `redact` first, so a known secret or a secret-named key never lands in either.
 */
export async function emitEvent(tx: Tx, workspaceId: string, input: EventInput): Promise<void> {
  const e = { ...input, payload: redact(input.payload) };
  const [row] = await tx
    .insert(schema.event)
    .values({
      workspaceId,
      type: e.type,
      actor: e.actor,
      entityType: e.entityType ?? null,
      entityId: e.entityId ?? null,
      personId: personIdOf(e),
      payload: e.payload ?? null,
    })
    .returning({ id: schema.event.id });
  await tx.insert(schema.outbox).values({
    workspaceId,
    eventId: row!.id,
    topic: e.type,
    payload: e.payload ?? null,
  });
}
