// Person erasure: a resumable job. Each step runs in its own workspace
// transaction that also appends the step to `erasure_job.steps`, so a crash between steps
// resumes after the last finished one and never repeats a step.
import { and, eq, inArray, ne, notInArray, or, sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { cancelOpenDispatches } from '../dispatch/create.js';
import { suppress } from '../permission/suppression.js';
import { CHANNELS, contactMatchesChannel } from '../gate/channels.js';
import { personAliases } from '../permission/ledger.js';
import { isUuid, resolveEntityId } from '../people/people.js';
import { privacyHooks, type PrivacyHookList, type PrivacyHookQuery } from './hooks.js';
import { forgetMarks } from '../sequence/handover.js';
import { forgetInCachedResponses } from '../jobs/retention.js';
import { eraseFromApprovals } from './approvals.js';

export const ERASURE_STEPS = [
  // First: it closes what still waits, and finds tickets by conversations and addresses later steps delete.
  'clean_approvals',
  'cancel_dispatches',
  'end_enrollments',
  'suppress_contact_points',
  'tool_purge',
  'delete_messages',
  'delete_assertions_and_sources',
  'delete_contact_points',
  'anonymize_person',
] as const;
export type ErasureStep = (typeof ERASURE_STEPS)[number];

export interface ErasureStepRecord {
  name: ErasureStep;
  finishedAt: string;
  count: number;
  detail?: Record<string, number>;
}

export interface ErasureReceipt {
  personId: string;
  finishedAt: string;
  /** Ordered as run (jsonb does not keep object key order). */
  steps: { name: ErasureStep; count: number }[];
  counts: Record<ErasureStep, number>;
  detail: Partial<Record<ErasureStep, Record<string, number>>>;
}

export interface ErasureRunPayload {
  workspaceId: string;
  erasureJobId: string;
}

export interface ErasureDeps {
  db: Db;
  clock?: { now(): Date };
  hooks?: PrivacyHookList;
}

export interface ErasureRunOpts {
  /** Called after each step's transaction commits (only for steps this run performed). */
  afterStep?: (step: ErasureStep) => void | Promise<void>;
}

type StepResult = { count: number; detail?: Record<string, number> };

interface StepCtx {
  tx: Tx;
  workspaceId: string;
  jobId: string;
  personIds: string[];
  hooks: PrivacyHookList;
  now: Date;
}

const actorFor = (jobId: string) => `erasure:${jobId}`;

async function contactPointsOf(tx: Tx, personIds: string[]) {
  const t = schema.contactPoint;
  return tx
    .select({ id: t.id, kind: t.kind, platform: t.platform, valueCanonical: t.valueCanonical })
    .from(t)
    .where(inArray(t.personId, personIds));
}

const STEP_IMPL: Record<ErasureStep, (c: StepCtx) => Promise<StepResult>> = {
  async clean_approvals(c) {
    const { cleaned, closed } = await eraseFromApprovals(c.tx, c.personIds);
    return { count: cleaned, detail: { ticketsCleaned: cleaned, ticketsClosed: closed } };
  },

  async cancel_dispatches(c) {
    return { count: await cancelOpenDispatches(c.tx, { personIds: c.personIds }, 'erasure', actorFor(c.jobId)) };
  },

  async end_enrollments(c) {
    const t = schema.enrollment;
    const rows = await c.tx
      .update(t)
      .set({ state: 'exited_unsub', nextRunAt: null, expectedTransition: null, deadlineAt: null, pausedReason: 'erasure' })
      .where(and(inArray(t.personId, c.personIds), inArray(t.state, ['active', 'paused'])))
      .returning({ id: t.id });
    return { count: rows.length };
  },

  async suppress_contact_points(c) {
    // Every contact point, on every channel that sends to its kind (a phone: WhatsApp and voice),
    // keyed by the channel's normalized value. A value that does not parse for a channel is skipped.
    let n = 0;
    for (const cp of await contactPointsOf(c.tx, c.personIds)) {
      for (const channel of CHANNELS) {
        if (!contactMatchesChannel(cp, channel)) continue;
        try {
          await suppress(c.tx, { channel, canonical: cp.valueCanonical, reason: 'erasure' });
          n++;
        } catch (err) {
          if (!(err instanceof ZtrError && err.code === 'invalid_input')) throw err;
        }
      }
    }
    return { count: n };
  },

  async tool_purge(c) {
    const q: PrivacyHookQuery = { workspaceId: c.workspaceId, personId: c.personIds[0]!, personIds: c.personIds };
    const detail: Record<string, number> = {};
    let n = 0;
    for (const hook of c.hooks.list()) {
      if (!hook.purgePerson) continue;
      const out = await hook.purgePerson(c.tx, q);
      const k = typeof out === 'number' && Number.isFinite(out) ? out : 0;
      detail[hook.toolId] = (detail[hook.toolId] ?? 0) + k;
      n += k;
    }
    // After the hooks: a tool finds the people it may have by these marks.
    const marks = await forgetMarks(c.tx, c.personIds);
    if (marks > 0) detail.handoverMarks = marks;
    return { count: n + marks, detail };
  },

  async delete_messages(c) {
    const cpIds = (await contactPointsOf(c.tx, c.personIds)).map((cp) => cp.id);
    const conv = schema.conversation;
    const part = schema.participant;
    const byPerson = await c.tx.select({ id: conv.id }).from(conv).where(inArray(conv.personId, c.personIds));
    const byParticipant = cpIds.length
      ? await c.tx.select({ id: part.conversationId }).from(part).where(inArray(part.contactPointId, cpIds))
      : [];
    const convIds = [...new Set([...byPerson, ...byParticipant].map((r) => r.id))];
    let messages = 0;
    if (convIds.length) {
      const deleted = await c.tx
        .delete(schema.message)
        .where(inArray(schema.message.conversationId, convIds))
        .returning({ id: schema.message.id });
      messages = deleted.length;
      await c.tx.delete(conv).where(inArray(conv.id, convIds));
    }
    // Rendered dispatch content is message content too; the dispatch rows stay for the audit trail.
    const scrubbed = await c.tx
      .update(schema.dispatch)
      .set({ rendered: null })
      .where(and(inArray(schema.dispatch.personId, c.personIds), sql`${schema.dispatch.rendered} is not null`))
      .returning({ id: schema.dispatch.id });
    // A launch's stored copy of each message is message content too: scrubbed, and the person leaves
    // the launch (an in-review launch's hash then changes, so a pending ticket is voided at decide).
    const lm = schema.campaignLaunchMessage;
    const launchMessages = await c.tx
      .update(lm)
      .set({ subject: null, body: null, payload: null, contentHash: null, state: 'skipped', flag: 'erased', updatedAt: new Date() })
      .where(inArray(lm.personId, c.personIds))
      .returning({ id: lm.id });
    const lr = schema.campaignLaunchRecipient;
    const launchRecipients = await c.tx
      .update(lr)
      .set({ state: 'removed', updatedAt: new Date() })
      .where(and(inArray(lr.personId, c.personIds), ne(lr.state, 'removed')))
      .returning({ id: lr.id });
    return {
      count: messages,
      detail: {
        messages,
        conversations: convIds.length,
        dispatchesScrubbed: scrubbed.length,
        launchMessagesScrubbed: launchMessages.length,
        launchRecipientsRemoved: launchRecipients.length,
      },
    };
  },

  async delete_assertions_and_sources(c) {
    const cpIds = (await contactPointsOf(c.tx, c.personIds)).map((cp) => cp.id);
    const fa = schema.fieldAssertion;
    const about = or(
      and(eq(fa.entityType, 'person'), inArray(fa.entityId, c.personIds)),
      cpIds.length ? and(eq(fa.entityType, 'contact_point'), inArray(fa.entityId, cpIds)) : undefined,
    );
    const deleted = await c.tx.delete(fa).where(about).returning({ sourceRecordId: fa.sourceRecordId });
    const sourceIds = [...new Set(deleted.map((r) => r.sourceRecordId).filter((id): id is string => id !== null))];
    let sources = 0;
    if (sourceIds.length) {
      // A source still backing someone else's assertions stays.
      const stillUsed = c.tx
        .select({ id: fa.sourceRecordId })
        .from(fa)
        .where(and(inArray(fa.sourceRecordId, sourceIds), sql`${fa.sourceRecordId} is not null`));
      const gone = await c.tx
        .delete(schema.sourceRecord)
        .where(and(inArray(schema.sourceRecord.id, sourceIds), notInArray(schema.sourceRecord.id, stillUsed)))
        .returning({ id: schema.sourceRecord.id });
      sources = gone.length;
    }
    return { count: deleted.length + sources, detail: { assertions: deleted.length, sources } };
  },

  async delete_contact_points(c) {
    const cps = await contactPointsOf(c.tx, c.personIds);
    const cpIds = cps.map((cp) => cp.id);
    // Cached responses (an export, a lookup) that still carry the person go too.
    const cachedResponses = await forgetInCachedResponses(c.tx, [...c.personIds, ...cpIds, ...cps.map((cp) => cp.valueCanonical)]);
    const uuidArray = (ids: string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;
    const res = await c.tx.execute<{ n: number }>(
      sql`select ztr_detach_permission_events(${uuidArray(c.personIds)}, ${uuidArray(cpIds)}) as n`,
    );
    const detached = Number(res.rows[0]?.n ?? 0);
    const deleted = cpIds.length
      ? await c.tx.delete(schema.contactPoint).where(inArray(schema.contactPoint.id, cpIds)).returning({ id: schema.contactPoint.id })
      : [];
    return { count: deleted.length, detail: { permissionEventsDetached: detached, cachedResponses } };
  },

  async anonymize_person(c) {
    await c.tx.delete(schema.affiliation).where(inArray(schema.affiliation.personId, c.personIds));
    const rows = await c.tx
      .update(schema.person)
      .set({
        kind: 'unknown',
        displayName: null,
        timezone: null,
        country: null,
        erasedAt: sql`coalesce(${schema.person.erasedAt}, ${c.now.toISOString()}::timestamptz)`,
      })
      .where(inArray(schema.person.id, c.personIds))
      .returning({ id: schema.person.id });
    return { count: rows.length };
  },
};

/**
 * Creates an erasure job for the person (or returns the unfinished one) and marks the person
 * erased at once, so the gate refuses outreach before the steps run. The caller enqueues
 * `QUEUES.erasureRun` with `{ workspaceId, erasureJobId }`.
 */
export async function startErasure(
  tx: Tx,
  workspaceId: string,
  rawPersonId: string,
  now: Date,
): Promise<{ erasureJobId: string; personId: string; created: boolean }> {
  const notFound = () => new ZtrError('not_found', `person "${rawPersonId}" not found`);
  if (!isUuid(rawPersonId)) throw notFound();
  const personId = await resolveEntityId(tx, 'person', rawPersonId);
  const [p] = await tx
    .select({ id: schema.person.id })
    .from(schema.person)
    .where(eq(schema.person.id, personId))
    .for('update');
  if (!p) throw notFound();

  const j = schema.erasureJob;
  const [open] = await tx
    .select({ id: j.id })
    .from(j)
    .where(and(eq(j.personId, personId), inArray(j.status, ['queued', 'running'])))
    .limit(1);
  if (open) return { erasureJobId: open.id, personId, created: false };

  const [job] = await tx.insert(j).values({ workspaceId, personId, status: 'queued', steps: [] }).returning({ id: j.id });
  await tx
    .update(schema.person)
    .set({ erasedAt: sql`coalesce(${schema.person.erasedAt}, ${now.toISOString()}::timestamptz)` })
    .where(eq(schema.person.id, personId));
  return { erasureJobId: job!.id, personId, created: true };
}

/**
 * Runs the job's remaining steps in plan order. Safe to call repeatedly and concurrently: each
 * step locks the job row and is skipped when already recorded. A throw leaves the job `running`
 * with the finished steps recorded, so the pg-boss retry (or a rerun) continues from there.
 */
export async function runErasure(deps: ErasureDeps, payload: ErasureRunPayload, opts: ErasureRunOpts = {}): Promise<void> {
  const { workspaceId, erasureJobId } = payload;
  const hooks = deps.hooks ?? privacyHooks;
  const now = () => deps.clock?.now() ?? new Date();
  const j = schema.erasureJob;

  const lockJob = async (tx: Tx) => {
    const [row] = await tx.select().from(j).where(eq(j.id, erasureJobId)).for('update');
    return row;
  };

  for (const step of ERASURE_STEPS) {
    const ran = await withWorkspace(deps.db, workspaceId, async (tx) => {
      const job = await lockJob(tx);
      if (!job || job.status === 'succeeded') return false;
      const steps = (job.steps as ErasureStepRecord[] | null) ?? [];
      if (steps.some((s) => s.name === step)) return false;
      const at = now();
      const personIds = await personAliases(tx, job.personId);
      const out = await STEP_IMPL[step]({ tx, workspaceId, jobId: job.id, personIds, hooks, now: at });
      const rec: ErasureStepRecord = { name: step, finishedAt: at.toISOString(), count: out.count };
      if (out.detail) rec.detail = out.detail;
      await tx.update(j).set({ status: 'running', steps: [...steps, rec] }).where(eq(j.id, job.id));
      return true;
    });
    if (ran) await opts.afterStep?.(step);
  }

  await withWorkspace(deps.db, workspaceId, async (tx) => {
    const job = await lockJob(tx);
    if (!job || job.status === 'succeeded') return;
    const steps = (job.steps as ErasureStepRecord[] | null) ?? [];
    const counts = {} as Record<ErasureStep, number>;
    const detail: ErasureReceipt['detail'] = {};
    for (const name of ERASURE_STEPS) {
      const s = steps.find((r) => r.name === name);
      if (!s) throw new ZtrError('conflict', `erasure job ${job.id} is missing step "${name}"`);
      counts[name] = s.count;
      if (s.detail) detail[name] = s.detail;
    }
    const receipt: ErasureReceipt = {
      personId: job.personId,
      finishedAt: now().toISOString(),
      steps: ERASURE_STEPS.map((name) => ({ name, count: counts[name] })),
      counts,
      detail,
    };
    await tx.update(j).set({ status: 'succeeded', receipt }).where(eq(j.id, job.id));
    await emitEvent(tx, workspaceId, {
      type: 'privacy.erasure_completed',
      actor: actorFor(job.id),
      entityType: 'erasure_job',
      entityId: job.id,
      payload: { erasureJobId: job.id, personId: job.personId, counts },
    });
  });
}
