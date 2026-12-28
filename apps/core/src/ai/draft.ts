// Grounded drafts. The trusted prompt holds the offer, the template and only the
// person facts whose `permitted_use` includes `personalization`; thread text goes in as untrusted.
// The draft is linted and becomes a `pending_approval` dispatch created by an `ai_run` principal,
// so the drafter can never approve it.
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, type Principal } from '@ztr/sdk';
import { schema, type Db, type Tx } from '@ztr/db';
import { isUuid } from '../registry/approval.js';
import { emitEvent } from '../registry/events.js';
import type { EnqueueInTx } from '../registry/execute.js';
import { personAliases, type Purpose } from '../permission/ledger.js';
import { assertEmailDispatchAllowed, createDispatch } from '../dispatch/create.js';
import { aiRunPrincipal } from '../auth/principal.js';
import { draftReply, replyTarget } from '../inbox/inbox.js';
import { latestOffer } from './offer.js';
import { lintCopy, type LintIssue } from './lint.js';
import { aiStepMax, loadPrompt, runAi } from './service.js';
import { usdAtMost } from '../registry/approval-summary.js';

export const PERSONALIZATION = 'personalization';
const THREAD_MESSAGES = 6;

export interface DraftInput {
  personId: string;
  stepId?: string;
  conversationId?: string;
  /** Who asked for the draft; recorded on the event. The dispatch is created by the AI run. */
  principal: Principal;
  now?: Date;
  enqueue?: EnqueueInTx;
  /** Connection the model's usage row commits on, outside `tx` (the app's db). */
  usageDb?: Db;
}

export interface DraftResult {
  subject: string;
  text: string;
  groundedIn: string[];
  lint: LintIssue[];
  dispatchId: string;
  state: string;
  runId: string;
}

const DraftSchema = z.object({ subject: z.string().min(1).max(200), text: z.string().min(1).max(20_000) });

export interface PersonFact {
  id: string;
  entity: 'person' | 'organization';
  field: string;
  value: unknown;
}

/**
 * The latest unexpired assertion per field for the person (and their primary organization),
 * keeping only assertions permitted for personalization.
 */
export async function personalizationFacts(tx: Tx, personId: string, now: Date): Promise<PersonFact[]> {
  const ids = await personAliases(tx, personId);
  const af = schema.affiliation;
  const orgs = await tx
    .select({ id: af.organizationId })
    .from(af)
    .where(and(inArray(af.personId, ids), isNull(af.endedAt)))
    .orderBy(desc(af.isPrimary), asc(af.createdAt))
    .limit(1);
  const fa = schema.fieldAssertion;
  const entityMatch = orgs[0]
    ? or(and(eq(fa.entityType, 'person'), inArray(fa.entityId, ids)), and(eq(fa.entityType, 'organization'), eq(fa.entityId, orgs[0].id)))
    : and(eq(fa.entityType, 'person'), inArray(fa.entityId, ids));
  const rows = await tx
    .select({ id: fa.id, entityType: fa.entityType, field: fa.field, value: fa.value })
    .from(fa)
    .where(and(entityMatch, sql`${PERSONALIZATION} = any(${fa.permittedUse})`, or(isNull(fa.expiresAt), gt(fa.expiresAt, now))))
    .orderBy(desc(fa.lockedByUser), desc(fa.observedAt), desc(fa.createdAt));
  const seen = new Set<string>();
  const out: PersonFact[] = [];
  for (const r of rows) {
    const key = `${r.entityType}:${r.field}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: r.id, entity: r.entityType === 'organization' ? 'organization' : 'person', field: r.field, value: r.value });
  }
  return out;
}

async function primaryEmail(tx: Tx, personId: string): Promise<string> {
  const ids = await personAliases(tx, personId);
  const cp = schema.contactPoint;
  const [row] = await tx
    .select({ id: cp.id })
    .from(cp)
    .where(and(inArray(cp.personId, ids), eq(cp.kind, 'email')))
    .orderBy(asc(cp.createdAt))
    .limit(1);
  if (!row) throw new ZtrError('conflict', 'the person has no email address');
  return row.id;
}

interface StepTarget {
  kind: 'step';
  stepId: string;
  subjectTemplate: string;
  bodyTemplate: string;
  purpose: Purpose;
  channelAccountId: string;
  enrollmentId?: string;
}

async function stepTarget(tx: Tx, personId: string, stepId: string): Promise<StepTarget> {
  const notFound = () => new ZtrError('not_found', `campaign step "${stepId}" not found`);
  if (!isUuid(stepId)) throw notFound();
  const [step] = await tx
    .select({ step: schema.campaignStep, purpose: schema.campaign.purpose })
    .from(schema.campaignStep)
    .innerJoin(schema.campaign, eq(schema.campaign.id, schema.campaignStep.campaignId))
    .where(eq(schema.campaignStep.id, stepId));
  if (!step) throw notFound();
  if (step.step.kind !== 'email') throw new ZtrError('invalid_input', 'only email steps can be drafted', { fields: ['stepId'] });
  const ids = await personAliases(tx, personId);
  const e = schema.enrollment;
  const [en] = await tx
    .select({ id: e.id, channelAccountId: e.channelAccountId })
    .from(e)
    .where(and(inArray(e.personId, ids), eq(e.campaignId, step.step.campaignId), inArray(e.state, ['active', 'paused'])))
    .limit(1);
  let channelAccountId = en?.channelAccountId ?? null;
  if (!channelAccountId) {
    const [acct] = await tx
      .select({ id: schema.channelAccount.id })
      .from(schema.channelAccount)
      .where(eq(schema.channelAccount.status, 'active'))
      .orderBy(asc(schema.channelAccount.createdAt))
      .limit(1);
    channelAccountId = acct?.id ?? null;
  }
  if (!channelAccountId) throw new ZtrError('conflict', 'no active mailbox to send from');
  return {
    kind: 'step',
    stepId,
    subjectTemplate: step.step.subjectTemplate ?? '',
    bodyTemplate: step.step.bodyTemplate ?? '',
    purpose: (step.purpose as Purpose | null) ?? 'marketing',
    channelAccountId,
    ...(en ? { enrollmentId: en.id } : {}),
  };
}

async function threadText(tx: Tx, conversationId: string): Promise<{ id: string; direction: 'in' | 'out'; text: string }[]> {
  const m = schema.message;
  const rows = await tx
    .select({ id: m.id, direction: m.direction, subject: m.subject, bodyText: m.bodyText })
    .from(m)
    .where(eq(m.conversationId, conversationId))
    .orderBy(desc(sql`coalesce(${m.receivedAt}, ${m.createdAt})`), desc(m.createdAt))
    .limit(THREAD_MESSAGES);
  return rows.reverse().map((r) => ({ id: r.id, direction: r.direction, text: `${r.subject ? `Subject: ${r.subject}\n` : ''}${r.bodyText ?? ''}` }));
}

/** The exact trusted prompt text for a draft (exported so tests can inspect what the model sees). */
export function draftTrustedPrompt(p: {
  offer: unknown;
  facts: PersonFact[];
  template?: { subject: string; body: string } | null;
  reply: boolean;
}): string {
  const facts = p.facts.map((f) => ({ about: f.entity, field: f.field, value: f.value }));
  return [
    `OFFER:\n${JSON.stringify(p.offer, null, 2)}`,
    p.template
      ? `TEMPLATE:\nSubject: ${p.template.subject}\n\n${p.template.body}`
      : p.reply
        ? 'TEMPLATE: none. Write a reply in the thread shown below.'
        : 'TEMPLATE: none.',
    `PERSON (facts you may use; nothing else):\n${facts.length ? JSON.stringify(facts, null, 2) : '(none)'}`,
  ].join('\n\n');
}

/** What one AI run has cost so far (its `usage_ledger` rows). */
async function aiRunCost(tx: Tx, runId: string): Promise<number> {
  const u = schema.usageLedger;
  const res = await tx.execute<{ n: string }>(
    sql`select coalesce(sum(${u.costMicros}), 0)::text as n from ${u} where ${u.kind} = 'ai' and ${u.runId} = ${runId}`,
  );
  return Number(res.rows[0]?.n ?? 0);
}

/**
 * Drafts one message for `personId`, either for a campaign `stepId` or as a reply in
 * `conversationId`, and creates it as a dispatch awaiting approval.
 */
export async function draftMessage(tx: Tx, i: DraftInput): Promise<DraftResult> {
  if (!i.stepId === !i.conversationId) throw new ZtrError('invalid_input', 'give exactly one of stepId or conversationId');
  const now = i.now ?? new Date();
  const offer = await latestOffer(tx);
  if (!offer) throw new ZtrError('conflict', 'complete the offer interview first', { hint: 'offer.interview.next' });

  let conv: typeof schema.conversation.$inferSelect | undefined;
  if (i.conversationId) {
    if (!isUuid(i.conversationId)) throw new ZtrError('not_found', `conversation "${i.conversationId}" not found`);
    [conv] = await tx.select().from(schema.conversation).where(eq(schema.conversation.id, i.conversationId));
    if (!conv) throw new ZtrError('not_found', `conversation "${i.conversationId}" not found`);
    if (conv.personId && !(await personAliases(tx, conv.personId)).includes(i.personId)) {
      throw new ZtrError('invalid_input', 'the conversation belongs to another person', { fields: ['personId'] });
    }
  }
  const step = i.stepId ? await stepTarget(tx, i.personId, i.stepId) : null;
  // The same gate the dispatch will pass runs first, as a read, so a
  // draft that would be blocked never reaches the model and costs nothing.
  if (conv) {
    const t = await replyTarget(tx, conv.id);
    await assertEmailDispatchAllowed(tx, t, now);
  } else {
    const contactPointId = await primaryEmail(tx, i.personId);
    await assertEmailDispatchAllowed(tx, { personId: i.personId, contactPointId, channelAccountId: step!.channelAccountId, purpose: step!.purpose }, now);
  }
  const facts = await personalizationFacts(tx, i.personId, now);
  const thread = conv ? await threadText(tx, conv.id) : [];

  const trusted = draftTrustedPrompt({
    offer: offer.summary,
    facts,
    template: step ? { subject: step.subjectTemplate, body: step.bodyTemplate } : null,
    reply: !!conv,
  });
  const runId = randomUUID();
  const out = await runAi(tx, {
    task: conv ? 'draft.reply' : 'draft.step',
    system: loadPrompt('draft'),
    trusted,
    untrusted: thread.map((t) => ({ label: t.direction === 'in' ? 'their_message' : 'our_message', text: t.text })),
    schema: DraftSchema,
    runId,
    // The model bills whatever happens to this transaction: its usage row commits on its own, so
    // the AI budgets count a draft whose call later fails or is rolled back.
    ...(i.usageDb ? { commitUsage: { db: i.usageDb, workspaceId: i.principal.workspaceId } } : {}),
  });

  const groundedIn = [
    `offer:${offer.id}`,
    ...(step ? [`step:${step.stepId}`] : []),
    ...facts.map((f) => `assertion:${f.id}`),
    ...thread.map((t) => `message:${t.id}`),
  ];
  const lint = lintCopy(out.text, { requireUnsubscribeHint: !conv && step?.purpose === 'marketing' }).issues;

  const ai = aiRunPrincipal(i.principal.workspaceId, runId);
  const enqueue = i.enqueue ? { enqueue: i.enqueue } : {};
  let created: { dispatchId: string; state: string };
  let subject = out.subject;
  if (conv) {
    const r = await draftReply(tx, { conversationId: conv.id, text: out.text }, ai, { now, ...enqueue });
    created = r;
    const [d] = await tx.select({ rendered: schema.dispatch.rendered }).from(schema.dispatch).where(eq(schema.dispatch.id, r.dispatchId));
    subject = (d?.rendered as { subject?: string } | null)?.subject ?? subject;
  } else {
    created = await createDispatch(
      tx,
      {
        operationId: `ai:${runId}`,
        personId: i.personId,
        contactPointId: await primaryEmail(tx, i.personId),
        channelAccountId: step!.channelAccountId,
        ...(step!.enrollmentId ? { enrollmentId: step!.enrollmentId } : {}),
        purpose: step!.purpose,
        rendered: { subject: out.subject, text: out.text },
      },
      ai,
      { now, ...enqueue },
    );
  }

  // Keep "why it was drafted" and the copy check with the approval the reviewer opens
  // (`approvals.get` preview); the binding hash covers the dispatch, not the preview.
  const [drafted] = await tx
    .select({ approvalId: schema.dispatch.approvalId })
    .from(schema.dispatch)
    .where(eq(schema.dispatch.id, created.dispatchId));
  if (drafted?.approvalId) {
    // The ticket shows what drafting cost (already spent, at most one AI step) on top
    // of what sending costs, so the person approves both at once.
    const [ticket] = await tx.select({ preview: schema.approval.preview }).from(schema.approval).where(eq(schema.approval.id, drafted.approvalId));
    const send = (ticket?.preview as { cost?: { maxMicros?: unknown } | null } | null)?.cost;
    const sendMax = typeof send?.maxMicros === 'number' ? send.maxMicros : 0;
    const aiMax = (await aiStepMax(tx)) ?? 0;
    const spentMicros = await aiRunCost(tx, runId);
    const cost = {
      maxMicros: aiMax + sendMax,
      currency: 'USD' as const,
      basis: `the AI draft (at most ${usdAtMost(aiMax)} for one AI step; already spent: spentMicros) plus sending it (${usdAtMost(sendMax)})`,
    };
    const extra = JSON.stringify({ groundedIn, lint, cost, spentMicros });
    await tx
      .update(schema.approval)
      .set({ preview: sql`coalesce(${schema.approval.preview}, '{}'::jsonb) || ${extra}::jsonb` })
      .where(eq(schema.approval.id, drafted.approvalId));
  }

  await emitEvent(tx, i.principal.workspaceId, {
    type: 'ai.draft.created',
    actor: ai.id,
    entityType: 'dispatch',
    entityId: created.dispatchId,
    payload: {
      dispatchId: created.dispatchId,
      personId: i.personId,
      requestedBy: i.principal.id,
      runId,
      groundedIn,
      lint: lint.map((l) => l.code),
    },
  });
  return { subject, text: out.text, groundedIn, lint, dispatchId: created.dispatchId, state: created.state, runId };
}
