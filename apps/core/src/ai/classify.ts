// Reply classification. Runs on `reply.received` for messages the rules left as a
// plain `reply`. The reply text reaches the model only as untrusted data and the model can return
// only a label: it can never run an action or touch an approval. An AI `unsubscribe` verdict
// pauses the person's live enrollments and puts the conversation in review; it never withdraws
// permission or suppresses on its own (a human decides that).
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { schema, type Db, type Tx } from '@ztr/db';
import { isUuid } from '../registry/approval.js';
import { emitEvent } from '../registry/events.js';
import { personAliases } from '../permission/ledger.js';
import { transition } from '../campaigns/enrollment.js';
import { subscribe, type OutboxEvent } from '../jobs/outbox-relay.js';
import { loadPrompt, runAi, workspaceModel, type CommitUsage } from './service.js';

export const REPLY_CLASSES = ['positive', 'question', 'not_now', 'negative', 'unsubscribe', 'other'] as const;
export type ReplyClass = (typeof REPLY_CLASSES)[number];

const ClassSchema = z.object({ label: z.enum(REPLY_CLASSES) });
const ACTOR = 'system:ai';
/** Classification the rules give a human reply they could not classify further. */
const UNCLASSIFIED = 'reply';

/** Asks the model for a label. The text is passed only as untrusted data. */
export async function classifyReply(tx: Tx, text: string, runId = randomUUID(), commit?: CommitUsage): Promise<ReplyClass> {
  const out = await runAi(tx, {
    task: 'reply.classify',
    system: loadPrompt('classify'),
    trusted: `Classify the reply below. Labels: ${REPLY_CLASSES.join(', ')}.`,
    untrusted: [{ label: 'reply', text }],
    schema: ClassSchema,
    runId,
    // One word, but a model that thinks first counts its thinking as output too.
    maxOutputTokens: 2048,
    // The model bills even when the relay batch rolls back: reserve and record on a committed connection.
    ...(commit ? { commitUsage: commit } : {}),
  });
  return out.label;
}

/**
 * Classifies one stored inbound message when it has no rule classification, stores the label with
 * `classified_by: 'ai'` and applies the unsubscribe hold. Returns the label, or `null` when
 * skipped (already classified, no AI key, or not an inbound message).
 */
export async function classifyStoredReply(tx: Tx, workspaceId: string, messageId: string, usageDb?: Db): Promise<ReplyClass | null> {
  if (!isUuid(messageId)) return null;
  const m = schema.message;
  const [msg] = await tx.select().from(m).where(eq(m.id, messageId)).for('update');
  if (!msg || msg.direction !== 'in') return null;
  if (msg.classifiedBy !== 'rule' || msg.classification !== UNCLASSIFIED) return null;
  if (!(await workspaceModel(tx))) return null;

  const label = await classifyReply(
    tx,
    `${msg.subject ? `Subject: ${msg.subject}\n\n` : ''}${msg.bodyText ?? ''}`,
    randomUUID(),
    usageDb ? { db: usageDb, workspaceId } : undefined,
  );
  await tx.update(m).set({ classification: label, classifiedBy: 'ai' }).where(eq(m.id, msg.id));

  const [conv] = await tx
    .select({ id: schema.conversation.id, personId: schema.conversation.personId })
    .from(schema.conversation)
    .where(eq(schema.conversation.id, msg.conversationId));
  const personId = conv?.personId ?? null;

  if (label === 'unsubscribe') {
    if (conv) await tx.update(schema.conversation).set({ needsReview: true }).where(eq(schema.conversation.id, conv.id));
    if (personId) {
      const ids = await personAliases(tx, personId);
      const e = schema.enrollment;
      const live = await tx.select().from(e).where(and(inArray(e.personId, ids), eq(e.state, 'active')));
      for (const en of live) {
        const ok = await transition(tx, en.id, { state: en.state, version: en.version }, {
          state: 'paused',
          pausedReason: 'ai_unsubscribe',
          nextRunAt: null,
        });
        if (!ok) continue;
        await emitEvent(tx, workspaceId, {
          type: 'enrollment.paused',
          actor: ACTOR,
          entityType: 'enrollment',
          entityId: en.id,
          payload: { enrollmentId: en.id, personId, reason: 'ai_unsubscribe', messageId: msg.id },
        });
      }
    }
  }
  await emitEvent(tx, workspaceId, {
    type: 'reply.classified',
    actor: ACTOR,
    entityType: 'message',
    entityId: msg.id,
    payload: { messageId: msg.id, conversationId: msg.conversationId, personId, classification: label, classifiedBy: 'ai', needsReview: label === 'unsubscribe' },
  });
  return label;
}

/** The `reply.received` subscriber. Model failures leave the message as `reply` and are logged, never retried in a loop. */
/** The app pool the classification's AI usage commits on (set by `registerAiSubscribers`). */
let classifyUsageDb: Db | undefined;

export async function onReplyReceived(tx: Tx, event: OutboxEvent): Promise<void> {
  const p = (event.payload ?? {}) as { messageId?: unknown };
  if (typeof p.messageId !== 'string') return;
  await tx.execute('savepoint ai_classify');
  try {
    await classifyStoredReply(tx, event.workspaceId, p.messageId, classifyUsageDb);
    await tx.execute('release savepoint ai_classify');
  } catch (err) {
    await tx.execute('rollback to savepoint ai_classify');
    const code = (err as { code?: unknown } | null)?.code;
    console.error(`[ai] reply classification skipped for message ${p.messageId}: ${typeof code === 'string' ? code : (err as Error)?.name ?? 'error'}`);
  }
}

/** Registers the classification subscriber. Returns a function that removes it. */
export function registerAiSubscribers(usageDb?: Db): () => void {
  if (usageDb) classifyUsageDb = usageDb;
  const off = subscribe('reply.received', onReplyReceived);
  return () => {
    off();
    if (usageDb && classifyUsageDb === usageDb) classifyUsageDb = undefined;
  };
}
