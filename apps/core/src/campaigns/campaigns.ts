// Campaign definitions: versioned steps, activation and auto-send limit closing.
//
// `campaign.version` is the live (last activated) version; it is 0 until the first activation.
// Steps are authored at the next version (`version + 1`) and become live when `activate` bumps
// `version`. Enrollments keep the version they joined, so older step sets are never deleted.
import { and, asc, eq, inArray, lt } from 'drizzle-orm';
import { z } from 'zod';
import { TOOL_STEP_KINDS, ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { compileCampaign } from '../sequence/compile.js';
import { validateStepTemplates } from './render.js';

const EmailStepInput = z.object({
  kind: z.literal('email'),
  subject: z.string().max(500).optional(),
  body: z.string().max(20000).optional(),
});
const WaitStepInput = z.object({
  kind: z.literal('wait'),
  waitHours: z.number().int().min(1).max(24 * 90).optional(),
});
/** A step a channel tool declares (`outreach.steps[]`); `config` is checked against that tool's schema when saved (`step-types.ts`). */
const ToolStepInput = z.object({
  kind: z.enum(TOOL_STEP_KINDS),
  config: z.record(z.string(), z.unknown()).default({}),
});

/** One campaign step, a union on `kind`: `email` (subject, body), `wait` (waitHours), or a tool step (`config`). */
export const StepInput = z
  .discriminatedUnion('kind', [EmailStepInput, WaitStepInput, ToolStepInput])
  .superRefine((s, ctx) => {
    if (s.kind === 'wait' && s.waitHours === undefined) ctx.addIssue({ code: 'custom', message: 'wait steps need waitHours', path: ['waitHours'] });
    if (s.kind === 'email' && (!s.subject?.trim() || !s.body?.trim())) {
      ctx.addIssue({ code: 'custom', message: 'email steps need subject and body', path: ['subject'] });
    }
  });
export type StepInput = z.infer<typeof StepInput>;
export type ToolStepInput = Extract<StepInput, { config: unknown }>;

/** True for a step a channel tool runs (not `email` or `wait`). */
export function isToolStep(s: StepInput): s is ToolStepInput {
  return (TOOL_STEP_KINDS as readonly string[]).includes(s.kind);
}

export const GOAL_EVENT_VALUES = ['reply.received', 'deal.won'] as const;

export type Campaign = typeof schema.campaign.$inferSelect;
export const DELIVERY_VALUES = ['native', 'sequencer'] as const;
export type Delivery = (typeof DELIVERY_VALUES)[number];

export async function loadCampaign(tx: Tx, campaignId: string): Promise<Campaign> {
  const [j] = await tx.select().from(schema.campaign).where(eq(schema.campaign.id, campaignId)).limit(1);
  if (!j) throw new ZtrError('not_found', `campaign "${campaignId}" not found`);
  return j;
}

/** Throws `invalid_input` when any step has an unknown template variable. */
export function validateSteps(steps: StepInput[]): void {
  steps.forEach((s, idx) => {
    try {
      if (s.kind === 'email') validateStepTemplates({ subjectTemplate: s.subject ?? null, bodyTemplate: s.body ?? null });
    } catch (e) {
      if (e instanceof ZtrError) throw new ZtrError('invalid_input', `step ${idx + 1}: ${e.message}`, { step: idx + 1, ...(e.details as object | undefined) });
      throw e;
    }
  });
}

/** Replaces the steps stored at `version`. */
export async function writeSteps(tx: Tx, workspaceId: string, campaignId: string, version: number, steps: StepInput[]): Promise<void> {
  await tx.delete(schema.campaignStep).where(and(eq(schema.campaignStep.campaignId, campaignId), eq(schema.campaignStep.campaignVersion, version)));
  if (steps.length === 0) return;
  await tx.insert(schema.campaignStep).values(
    steps.map((s, position) => ({
      workspaceId,
      campaignId,
      campaignVersion: version,
      position,
      kind: s.kind,
      waitHours: s.kind === 'wait' ? s.waitHours! : null,
      subjectTemplate: s.kind === 'email' ? s.subject! : null,
      bodyTemplate: s.kind === 'email' ? s.body! : null,
      config: isToolStep(s) ? s.config : null,
    })),
  );
}

export async function readSteps(tx: Tx, campaignId: string, version: number): Promise<StepInput[]> {
  const rows = await tx
    .select()
    .from(schema.campaignStep)
    .where(and(eq(schema.campaignStep.campaignId, campaignId), eq(schema.campaignStep.campaignVersion, version)))
    .orderBy(asc(schema.campaignStep.position));
  return rows.map(stepFromRow);
}

/** A stored step as `StepInput`. A tool step reads back whatever the tool's state (paused, removed). */
export function stepFromRow(r: typeof schema.campaignStep.$inferSelect): StepInput {
  if (r.kind === 'email') {
    return { kind: 'email', ...(r.subjectTemplate !== null ? { subject: r.subjectTemplate } : {}), ...(r.bodyTemplate !== null ? { body: r.bodyTemplate } : {}) };
  }
  if (r.kind === 'wait') return { kind: 'wait', ...(r.waitHours !== null ? { waitHours: r.waitHours } : {}) };
  const config = r.config !== null && typeof r.config === 'object' && !Array.isArray(r.config) ? (r.config as Record<string, unknown>) : {};
  return { kind: r.kind, config };
}

const asCompilable = (steps: StepInput[]) =>
  steps.map((s, position) => ({
    position,
    kind: s.kind,
    waitHours: s.kind === 'wait' ? (s.waitHours ?? null) : null,
    subjectTemplate: s.kind === 'email' ? (s.subject ?? null) : null,
    bodyTemplate: s.kind === 'email' ? (s.body ?? null) : null,
  }));

/** Throws `invalid_input` listing the steps a sequencer cannot run (see `compileCampaign`). */
export function assertSequencerCompatible(steps: StepInput[]): void {
  const { unsupported } = compileCampaign({ steps: asCompilable(steps) });
  if (unsupported.length > 0) {
    throw new ZtrError('invalid_input', `this campaign cannot run on a sequencer: ${unsupported.map((u) => u.reason).join(', ')}`, { unsupported });
  }
}

/**
 * Sets how a campaign is delivered. `sequencer` is refused (`invalid_input`) when the live or
 * drafted steps do not compile for a sequencer; a change while the campaign has live
 * enrolments is refused (`conflict`): they would be sent twice or never.
 */
export async function setCampaignDelivery(tx: Tx, campaignId: string, delivery: Delivery): Promise<void> {
  const j = await loadCampaign(tx, campaignId);
  if (j.delivery === delivery) return;
  if (delivery === 'sequencer') {
    const live = j.version > 0 ? await readSteps(tx, j.id, j.version) : [];
    const draft = await readSteps(tx, j.id, j.version + 1);
    // A campaign without steps yet may be marked; activation checks the steps it gets.
    for (const steps of [live, draft]) if (steps.length > 0) assertSequencerCompatible(steps);
  }
  const [liveEnrolment] = await tx
    .select({ id: schema.enrollment.id })
    .from(schema.enrollment)
    .where(and(eq(schema.enrollment.campaignId, j.id), inArray(schema.enrollment.state, ['active', 'paused'])))
    .limit(1);
  if (liveEnrolment) throw new ZtrError('conflict', 'this campaign has live enrolments; end them before changing how it is delivered');
  await tx.update(schema.campaign).set({ delivery }).where(eq(schema.campaign.id, j.id));
}

/**
 * Makes the drafted steps (`version + 1`) live: bumps `version`, activates the campaign and
 * closes every open auto-send limit bound to an older version of it. Returns the closed auto-send limit ids.
 */
export async function activateCampaign(
  tx: Tx,
  campaignId: string,
  actor: string,
): Promise<{ version: number; closedAutoSendLimits: string[] }> {
  const j = await loadCampaign(tx, campaignId);
  if (j.status === 'archived') throw new ZtrError('conflict', 'campaign is archived');
  const next = j.version + 1;
  const draft = await readSteps(tx, j.id, next);
  if (draft.length === 0) {
    throw new ZtrError('conflict', j.status === 'paused' ? 'no new version to activate; use campaigns.pause with resume to restart this one' : 'campaign has no steps to activate');
  }
  if (!draft.some((s) => s.kind === 'email')) throw new ZtrError('invalid_input', 'a campaign needs at least one email step');
  validateSteps(draft);
  // No `delivery` check here: a launch's senders decide who sends (`assertSendersSupport` refuses a
  // sequencing tool that cannot run a step), and the legacy hand-off refuses an unsupported campaign
  // itself (`checkAutoSendLimit` → `campaign_unsupported`).
  await tx.update(schema.campaign).set({ version: next, status: 'active' }).where(eq(schema.campaign.id, j.id));
  const closed = await tx
    .update(schema.autoSendLimit)
    .set({ status: 'closed' })
    .where(and(eq(schema.autoSendLimit.campaignId, j.id), eq(schema.autoSendLimit.status, 'open'), lt(schema.autoSendLimit.campaignVersion, next)))
    .returning({ id: schema.autoSendLimit.id });
  for (const e of closed) {
    await emitEvent(tx, j.workspaceId, {
      type: 'auto_send_limit.closed',
      actor,
      entityType: 'auto_send_limit',
      entityId: e.id,
      payload: { autoSendLimitId: e.id, reason: 'campaign_version_changed' },
    });
  }
  await emitEvent(tx, j.workspaceId, {
    type: 'campaign.activated',
    actor,
    entityType: 'campaign',
    entityId: j.id,
    payload: { campaignId: j.id, version: next },
  });
  return { version: next, closedAutoSendLimits: closed.map((e) => e.id) };
}
