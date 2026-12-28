import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { subscribe, type OutboxEvent } from '../jobs/outbox-relay.js';

export const DEFAULT_STAGES = [
  { name: 'New', kind: 'open' },
  { name: 'Contacted', kind: 'open' },
  { name: 'Replied', kind: 'open' },
  { name: 'Meeting booked', kind: 'open' },
  { name: 'Won', kind: 'won' },
  { name: 'Lost', kind: 'lost' },
] as const;

const wsId = () => sql<string>`current_setting('app.workspace_id')`;

/**
 * Creates the workspace's default pipeline and its six stages once. Idempotent and safe under
 * concurrent callers (a transaction-scoped advisory lock serialises the check and insert).
 */
export async function ensureDefaultPipeline(tx: Tx): Promise<{ pipelineId: string }> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('pipeline:' || current_setting('app.workspace_id')))`);
  const [existing] = await tx
    .select({ id: schema.pipeline.id })
    .from(schema.pipeline)
    .orderBy(asc(schema.pipeline.createdAt), asc(schema.pipeline.id))
    .limit(1);
  if (existing) return { pipelineId: existing.id };
  const [p] = await tx
    .insert(schema.pipeline)
    .values({ workspaceId: wsId() as unknown as string, name: 'Sales pipeline' })
    .returning({ id: schema.pipeline.id });
  await tx.insert(schema.pipelineStage).values(
    DEFAULT_STAGES.map((s, i) => ({
      workspaceId: wsId() as unknown as string,
      pipelineId: p!.id,
      name: s.name,
      position: i,
      kind: s.kind,
    })),
  );
  return { pipelineId: p!.id };
}

/**
 * Moves a deal; entering a won/lost stage sets `closed_at`, leaving one clears it. The
 * result says whether this move newly won the deal (`kind === 'won' && !wasWon`); callers emit
 * `deal.won` for that via `emitDealWon`.
 */
export async function moveDeal(
  tx: Tx,
  dealId: string,
  stageId: string,
  now: Date,
): Promise<{
  from: string;
  to: string;
  closed: boolean;
  /** Kind of the target stage. */
  kind: 'open' | 'won' | 'lost';
  /** Whether the deal was already in a won stage before the move. */
  wasWon: boolean;
  personId: string | null;
}> {
  const [stage] = await tx
    .select({ id: schema.pipelineStage.id, kind: schema.pipelineStage.kind })
    .from(schema.pipelineStage)
    .where(eq(schema.pipelineStage.id, stageId))
    .limit(1);
  if (!stage) throw new ZtrError('not_found', `stage "${stageId}" not found`);
  const [cur] = await tx
    .select({ stageId: schema.deal.stageId, personId: schema.deal.personId })
    .from(schema.deal)
    .where(eq(schema.deal.id, dealId))
    .for('update')
    .limit(1);
  if (!cur) throw new ZtrError('not_found', `deal "${dealId}" not found`);
  const [prev] = await tx
    .select({ kind: schema.pipelineStage.kind })
    .from(schema.pipelineStage)
    .where(eq(schema.pipelineStage.id, cur.stageId))
    .limit(1);
  const closed = stage.kind !== 'open';
  await tx
    .update(schema.deal)
    .set({ stageId, closedAt: closed ? now : null })
    .where(eq(schema.deal.id, dealId));
  return { from: cur.stageId, to: stageId, closed, kind: stage.kind, wasWon: prev?.kind === 'won', personId: cur.personId };
}

/** Emits `deal.won` (a campaign goal event). personId may be null. */
export async function emitDealWon(
  tx: Tx,
  workspaceId: string,
  actor: string,
  o: { dealId: string; personId: string | null; stageId: string },
): Promise<void> {
  await emitEvent(tx, workspaceId, {
    type: 'deal.won',
    actor,
    entityType: 'deal',
    entityId: o.dealId,
    payload: { dealId: o.dealId, personId: o.personId, stageId: o.stageId },
  });
}

/** Payload of `reply.received` and `reply.classified` that this tool reads. */
interface ReplyReceived {
  personId?: unknown;
  classification?: unknown;
}

/**
 * Subscribes to `reply.received` and `reply.classified` (the AI classifier's verdict):
 * a `positive` reply moves the person's deals in `New` or `Contacted` to `Replied`
 * (same pipeline). Returns an unsubscribe function.
 */
export function registerSellingSubscribers(): () => void {
  const offs = (['reply.received', 'reply.classified'] as const).map((type) => subscribe(type, onPositiveReply));
  return () => {
    for (const off of offs) off();
  };
}

async function onPositiveReply(tx: Tx, event: OutboxEvent): Promise<void> {
  const p = (event.payload ?? {}) as ReplyReceived;
  if (p.classification !== 'positive' || typeof p.personId !== 'string') return;
  const st = schema.pipelineStage;
  const rows = await tx
    .select({ id: schema.deal.id, pipelineId: st.pipelineId })
    .from(schema.deal)
    .innerJoin(st, eq(st.id, schema.deal.stageId))
    .where(and(eq(schema.deal.personId, p.personId), inArray(st.name, ['New', 'Contacted'])));
  for (const row of rows) {
    const [replied] = await tx
      .select({ id: st.id })
      .from(st)
      .where(and(eq(st.pipelineId, row.pipelineId), eq(st.name, 'Replied')))
      .limit(1);
    if (!replied) continue;
    const moved = await moveDeal(tx, row.id, replied.id, new Date());
    await emitEvent(tx, event.workspaceId, {
      type: 'deal.moved',
      actor: 'system',
      entityType: 'deal',
      entityId: row.id,
      payload: { dealId: row.id, personId: moved.personId, from: moved.from, to: moved.to, reason: 'reply.positive' },
    });
  }
}
