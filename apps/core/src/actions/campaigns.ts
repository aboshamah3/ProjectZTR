import { and, asc, desc, eq, notExists, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { canonicalJson } from '../registry/idempotency.js';
import { DELIVERY_VALUES, GOAL_EVENT_VALUES, StepInput, activateCampaign, assertSequencerCompatible, isToolStep, loadCampaign, readSteps, setCampaignDelivery, validateSteps, writeSteps } from '../campaigns/campaigns.js';
import { enroll, transition, LIVE_STATES } from '../campaigns/enrollment.js';
import { enrollRefusals, throwRefusal } from '../campaigns/safety.js';
import { StepTypeView, listStepTypes, validateToolSteps } from '../campaigns/step-types.js';
import { toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';

export const CampaignStepTypesInput = z.object({}).strict();
export const CampaignStepTypesOutput = z.object({ types: z.array(StepTypeView) });

const Purpose = z.enum(['marketing', 'service', 'requested_reply']);

export const CampaignView = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(['draft', 'active', 'paused', 'archived']),
  /** Live version; 0 until first activation. */
  version: z.number(),
  /** Steps of the live version, or of the draft when `hasDraft`. */
  purpose: z.string().nullable(),
  goalEvent: z.string().nullable(),
  reentry: z.enum(['never', 'after_exit']),
  expiresAfterDays: z.number().nullable(),
  /** `native`: core sends; `sequencer`: the steps are handed to the sequence.run@1 provider. */
  delivery: z.enum(DELIVERY_VALUES),
  hasDraft: z.boolean(),
  steps: z.array(StepInput),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const CampaignFields = {
  name: z.string().min(1).max(200),
  purpose: Purpose.nullable(),
  goalEvent: z.enum(GOAL_EVENT_VALUES).nullable(),
  reentry: z.enum(['never', 'after_exit']),
  expiresAfterDays: z.number().int().min(1).max(3650).nullable(),
  steps: z.array(StepInput).max(30),
  delivery: z.enum(DELIVERY_VALUES),
};
export const CampaignCreateInput = z.object({
  name: CampaignFields.name,
  purpose: CampaignFields.purpose.optional(),
  goalEvent: CampaignFields.goalEvent.optional(),
  reentry: CampaignFields.reentry.default('never'),
  expiresAfterDays: CampaignFields.expiresAfterDays.optional(),
  steps: CampaignFields.steps.default([]),
  delivery: CampaignFields.delivery.default('native'),
});
export const CampaignUpdateInput = z.object({
  campaignId: z.uuid(),
  name: CampaignFields.name.optional(),
  purpose: CampaignFields.purpose.optional(),
  goalEvent: CampaignFields.goalEvent.optional(),
  reentry: CampaignFields.reentry.optional(),
  expiresAfterDays: CampaignFields.expiresAfterDays.optional(),
  steps: CampaignFields.steps.optional(),
  delivery: CampaignFields.delivery.optional(),
  /** Required to change the steps of a campaign that has been activated. */
  newVersion: z.boolean().optional(),
});
export const CampaignIdInput = z.object({ campaignId: z.uuid() });
export const CampaignStepsForPickerOutput = z.object({
  steps: z.array(z.object({ position: z.number().int(), label: z.string() })),
});
export const CampaignListInput = z.object({ status: z.enum(['draft', 'active', 'paused', 'archived']).optional() });
export const CampaignListOutput = z.object({ campaigns: z.array(CampaignView.omit({ steps: true })) });
export const CampaignActivateOutput = z.object({ campaignId: z.string(), version: z.number(), closedAutoSendLimits: z.array(z.string()) });
export const CampaignPauseInput = z.object({ campaignId: z.uuid(), resume: z.boolean().default(false) });
export const CampaignPauseOutput = z.object({ campaignId: z.string(), status: z.enum(['draft', 'active', 'paused', 'archived']) });
export const CampaignEnrollInput = z.object({
  campaignId: z.uuid(),
  personIds: z.array(z.uuid()).min(1).max(1000),
  channelAccountId: z.uuid(),
});
export const CampaignEnrollOutput = z.object({
  enrolled: z.number(),
  enrollmentIds: z.array(z.string()),
  skipped: z.array(z.object({ personId: z.string(), reasons: z.array(z.string()) })),
});
export const CampaignUnenrollInput = z.object({ enrollmentId: z.uuid(), reason: z.string().max(500).optional() });
export const CampaignUnenrollOutput = z.object({ enrollmentId: z.string(), state: z.string() });
const EnrollmentView = z.object({
  id: z.string(),
  personId: z.string(),
  campaignId: z.string(),
  campaignVersion: z.number(),
  channelAccountId: z.string().nullable(),
  state: z.string(),
  stepPosition: z.number(),
  nextRunAt: z.date().nullable(),
  deadlineAt: z.date().nullable(),
  pausedReason: z.string().nullable(),
  createdAt: z.date(),
});
export const EnrollmentListInput = z.object({
  campaignId: z.uuid().optional(),
  personId: z.uuid().optional(),
  state: z.string().optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export const EnrollmentListOutput = z.object({ enrollments: z.array(EnrollmentView) });

async function view(tx: Tx, id: string): Promise<z.output<typeof CampaignView>> {
  const j = await loadCampaign(tx, id);
  const draft = await readSteps(tx, j.id, j.version + 1);
  const hasDraft = draft.length > 0;
  return {
    id: j.id,
    name: j.name,
    status: j.status,
    version: j.version,
    purpose: j.purpose,
    goalEvent: j.goalEvent,
    reentry: j.reentry,
    expiresAfterDays: j.expiresAfterDays,
    delivery: j.delivery,
    hasDraft,
    steps: hasDraft ? draft : await readSteps(tx, j.id, j.version),
    createdAt: j.createdAt,
    updatedAt: j.updatedAt,
  };
}

/** The draft that `input` would only make once more: the same in everything, never activated and never launched. */
async function sameDraft(tx: Tx, input: z.output<typeof CampaignCreateInput>): Promise<string | null> {
  const c = schema.campaign;
  const l = schema.campaignLaunch;
  const wanted = canonicalJson([input.purpose ?? null, input.goalEvent ?? null, input.reentry, input.expiresAfterDays ?? null, input.delivery, input.steps]);
  const drafts = await tx
    .select()
    .from(c)
    .where(and(eq(c.name, input.name), eq(c.status, 'draft'), eq(c.version, 0), notExists(tx.select({ one: sql`1` }).from(l).where(eq(l.campaignId, c.id)))))
    .orderBy(asc(c.createdAt), asc(c.id));
  for (const d of drafts) {
    if (canonicalJson([d.purpose, d.goalEvent, d.reentry, d.expiresAfterDays, d.delivery, await readSteps(tx, d.id, 1)]) === wanted) return d.id;
  }
  return null;
}

/** Longest part of a subject a picker label shows. */
const PICKER_SUBJECT_MAX = 40;

/** "Step 2: Email, “Quick question”", the subject cut at 40 characters. */
function emailStepLabel(position: number, subject: string | undefined): string {
  const s = (subject ?? '').trim();
  if (s === '') return `Step ${position}: Email`;
  const cut = s.length > PICKER_SUBJECT_MAX ? `${s.slice(0, PICKER_SUBJECT_MAX)}…` : s;
  return `Step ${position}: Email, “${cut}”`;
}

/** `campaigns.*` and `enrollments.list` core actions. */
export function campaignActions(deps: { modules?: ToolRuntime } = {}): ActionDef<any, any>[] {
  const rt = (): ToolRuntime => deps.modules ?? toolRuntimeFromEnv();
  const create = defineAction({
    id: 'campaigns.create',
    version: 1,
    title: 'Create campaign',
    description:
      'Creates a draft campaign with email and wait steps, plus the step kinds installed tools add (campaigns.step_types lists them; a tool step is { kind, config } and its config must match the schema listed there, and its tool must be installed). Templates may use only {{first_name}}, {{company}} and {{sender_name}}; anything else is rejected. goalEvent (reply.received or deal.won) ends enrollments when it happens for the person. Made again with exactly the same input while the first draft is untouched, it answers with that draft.',
    input: CampaignCreateInput,
    output: CampaignView,
    effects: ['write'],
    permissions: ['journeys:write'],
    idempotent: false,
    async handler(ctx, input) {
      validateSteps(input.steps);
      if (input.steps.some(isToolStep)) await validateToolSteps(ctx.tx, rt(), input.steps);
      if (input.delivery === 'sequencer' && input.steps.length > 0) assertSequencerCompatible(input.steps);
      // A client that sends the call again must not leave two campaigns with the same text. Two at once wait here.
      await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`campaign-create:${ctx.workspaceId}:${input.name}`}, 0))`);
      const same = await sameDraft(ctx.tx, input);
      if (same) return view(ctx.tx, same);
      const [row] = await ctx.tx
        .insert(schema.campaign)
        .values({
          workspaceId: ctx.workspaceId,
          name: input.name,
          status: 'draft',
          version: 0,
          purpose: input.purpose ?? null,
          goalEvent: input.goalEvent ?? null,
          reentry: input.reentry,
          expiresAfterDays: input.expiresAfterDays ?? null,
          delivery: input.delivery,
        })
        .returning({ id: schema.campaign.id });
      await writeSteps(ctx.tx, ctx.workspaceId, row!.id, 1, input.steps);
      await ctx.emit('campaign.created', { campaignId: row!.id });
      return view(ctx.tx, row!.id);
    },
  });

  const update = defineAction({
    id: 'campaigns.update',
    version: 1,
    title: 'Update campaign',
    description:
      'Edits a campaign. Steps of a campaign that has been activated can only change with newVersion: true, which drafts the next version; activate it with campaigns.activate (this closes auto-send limits bound to older versions).',
    input: CampaignUpdateInput,
    output: CampaignView,
    effects: ['write'],
    permissions: ['journeys:write'],
    idempotent: true,
    async handler(ctx, input) {
      const j = await loadCampaign(ctx.tx, input.campaignId);
      if (j.status === 'archived') throw new ZtrError('conflict', 'campaign is archived');
      if (input.steps !== undefined) {
        if (j.version > 0 && !input.newVersion) {
          throw new ZtrError('conflict', 'this campaign has been activated; editing steps requires a new version (newVersion: true)', { version: j.version });
        }
        validateSteps(input.steps);
        if (input.steps.some(isToolStep)) await validateToolSteps(ctx.tx, rt(), input.steps);
        if ((input.delivery ?? j.delivery) === 'sequencer') assertSequencerCompatible(input.steps);
        await writeSteps(ctx.tx, ctx.workspaceId, j.id, j.version + 1, input.steps);
      }
      if (input.delivery !== undefined) await setCampaignDelivery(ctx.tx, j.id, input.delivery);
      const set: Partial<typeof schema.campaign.$inferInsert> = {};
      if (input.name !== undefined) set.name = input.name;
      if (input.purpose !== undefined) set.purpose = input.purpose;
      if (input.goalEvent !== undefined) set.goalEvent = input.goalEvent;
      if (input.reentry !== undefined) set.reentry = input.reentry;
      if (input.expiresAfterDays !== undefined) set.expiresAfterDays = input.expiresAfterDays;
      if (Object.keys(set).length > 0) await ctx.tx.update(schema.campaign).set(set).where(eq(schema.campaign.id, j.id));
      await ctx.emit('campaign.updated', { campaignId: j.id, newVersion: input.steps !== undefined && j.version > 0 });
      return view(ctx.tx, j.id);
    },
  });

  const get = defineAction({
    id: 'campaigns.get',
    version: 1,
    title: 'Get campaign',
    description: 'Returns a campaign with its steps (the draft steps when a new version is being drafted).',
    input: CampaignIdInput,
    output: CampaignView,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    handler: (ctx, input) => view(ctx.tx, input.campaignId),
  });

  const stepsForPicker = defineAction({
    id: 'campaigns.steps_for_picker',
    version: 1,
    title: 'List a campaign’s email steps',
    description:
      'The email steps of a campaign (the draft steps when a new version is being drafted, as campaigns.get), each with its position (from 1, counting every step) and a label such as "Step 3: Email, “Quick question”", for a step picker.',
    input: CampaignIdInput,
    output: CampaignStepsForPickerOutput,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    async handler(ctx, input) {
      const { steps } = await view(ctx.tx, input.campaignId);
      return {
        steps: steps.flatMap((s, i) => (s.kind === 'email' ? [{ position: i + 1, label: emailStepLabel(i + 1, s.subject) }] : [])),
      };
    },
  });

  const list = defineAction({
    id: 'campaigns.list',
    version: 1,
    title: 'List campaigns',
    description: 'Lists campaigns, newest first.',
    input: CampaignListInput,
    output: CampaignListOutput,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await ctx.tx
        .select({ id: schema.campaign.id })
        .from(schema.campaign)
        .where(input.status ? eq(schema.campaign.status, input.status) : undefined)
        .orderBy(desc(schema.campaign.createdAt), desc(schema.campaign.id));
      const campaigns = [];
      for (const r of rows) {
        const { steps: _steps, ...rest } = await view(ctx.tx, r.id);
        campaigns.push(rest);
      }
      return { campaigns };
    },
  });

  const stepTypes = defineAction({
    id: 'campaigns.step_types',
    version: 1,
    title: 'List campaign step types',
    description:
      'The step kinds a campaign can use: email and wait always (toolId null), then each step an installed tool adds (WhatsApp template, Telegram message, AI call, LinkedIn task), with the tool id, its state (a step of a needs_key tool is listed but runs only once the tool is connected), the channel rule to show next to the step, and the JSON Schema of its config. Tools a person paused are left out.',
    input: CampaignStepTypesInput,
    output: CampaignStepTypesOutput,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    async handler(ctx) {
      return { types: await listStepTypes(ctx.tx, rt()) };
    },
  });

  const activate = defineAction({
    id: 'campaigns.activate',
    version: 1,
    title: 'Activate campaign',
    description:
      'Makes the drafted steps live: bumps the campaign version and closes auto-send limits bound to older versions. Enrollments already running keep their version.',
    input: CampaignIdInput,
    output: CampaignActivateOutput,
    effects: ['write'],
    permissions: ['journeys:write'],
    idempotent: false,
    async handler(ctx, input) {
      const r = await activateCampaign(ctx.tx, input.campaignId, ctx.principal.id);
      return { campaignId: input.campaignId, version: r.version, closedAutoSendLimits: r.closedAutoSendLimits };
    },
  });

  const pause = defineAction({
    id: 'campaigns.pause',
    version: 1,
    title: 'Pause or resume campaign',
    description: 'Pauses an active campaign (no new enrollments) or, with resume: true, resumes a paused one at its live version.',
    input: CampaignPauseInput,
    output: CampaignPauseOutput,
    effects: ['write'],
    permissions: ['journeys:write'],
    idempotent: true,
    async handler(ctx, input) {
      const j = await loadCampaign(ctx.tx, input.campaignId);
      let status = j.status;
      if (input.resume) {
        if (j.status === 'paused' && j.version > 0) status = 'active';
        else if (j.status !== 'active') throw new ZtrError('conflict', `campaign is ${j.status}; nothing to resume`);
      } else if (j.status === 'active') status = 'paused';
      else if (j.status !== 'paused') throw new ZtrError('conflict', `campaign is ${j.status}; only an active campaign can be paused`);
      if (status !== j.status) {
        await ctx.tx.update(schema.campaign).set({ status }).where(eq(schema.campaign.id, j.id));
        await ctx.emit(status === 'paused' ? 'campaign.paused' : 'campaign.resumed', { campaignId: j.id });
      }
      return { campaignId: j.id, status };
    },
  });

  const enrollAction = defineAction({
    id: 'campaigns.enroll',
    version: 1,
    title: 'Enroll people in campaign',
    description:
      'Enrolls people into the live version of an active campaign, sending from the given channel account. Each person passes the policy gate at enroll; blocked people come back in skipped with their reasons. When a connected mailbox would send the email, the whole call is refused (`conflict`, with `reason`, `unblock` and `plain`) and nobody is enrolled while this server has no public address of its own (`address_not_public`).',
    input: CampaignEnrollInput,
    output: CampaignEnrollOutput,
    effects: ['write'],
    permissions: ['journeys:write'],
    idempotent: false,
    async handler(ctx, input) {
      // What is wrong with the call itself is said first, so the refusal undoes the enrollments: in a
      // savepoint, because a caller may go on in its own transaction after the error.
      return ctx.tx.transaction(async (tx) => {
        const r = await enroll(tx, input, ctx.principal, { now: ctx.now() });
        throwRefusal(await enrollRefusals(tx, input.campaignId));
        return r;
      });
    },
  });

  const unenroll = defineAction({
    id: 'campaigns.unenroll',
    version: 1,
    title: 'Unenroll person',
    description: 'Ends a live enrollment (state failed with the given reason); nothing further is sent for it.',
    input: CampaignUnenrollInput,
    output: CampaignUnenrollOutput,
    effects: ['write'],
    permissions: ['journeys:write'],
    idempotent: true,
    async handler(ctx, input) {
      const [e] = await ctx.tx.select().from(schema.enrollment).where(eq(schema.enrollment.id, input.enrollmentId)).limit(1);
      if (!e) throw new ZtrError('not_found', `enrollment "${input.enrollmentId}" not found`);
      if (!(LIVE_STATES as readonly string[]).includes(e.state)) return { enrollmentId: e.id, state: e.state };
      const ok = await transition(ctx.tx, e.id, { state: e.state, version: e.version }, {
        state: 'failed',
        nextRunAt: null,
        pausedReason: input.reason ?? 'unenrolled',
      });
      if (!ok) throw new ZtrError('conflict', 'enrollment changed concurrently; retry');
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'enrollment.exited',
        actor: ctx.principal.id,
        entityType: 'enrollment',
        entityId: e.id,
        payload: { enrollmentId: e.id, personId: e.personId, state: 'failed', reason: input.reason ?? 'unenrolled' },
      });
      return { enrollmentId: e.id, state: 'failed' };
    },
  });

  const enrollmentsList = defineAction({
    id: 'enrollments.list',
    version: 1,
    title: 'List enrollments',
    description: 'Lists enrollments, newest first, optionally by campaign, person or state.',
    input: EnrollmentListInput,
    output: EnrollmentListOutput,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    async handler(ctx, input) {
      const t = schema.enrollment;
      const conds = [
        input.campaignId ? eq(t.campaignId, input.campaignId) : undefined,
        input.personId ? eq(t.personId, input.personId) : undefined,
        input.state && (schema.ENROLLMENT_STATES as readonly string[]).includes(input.state) ? eq(t.state, input.state as (typeof schema.ENROLLMENT_STATES)[number]) : undefined,
      ].filter((c) => c !== undefined);
      if (input.state && !(schema.ENROLLMENT_STATES as readonly string[]).includes(input.state)) {
        throw new ZtrError('invalid_input', `unknown enrollment state "${input.state}"`);
      }
      const rows = await ctx.tx
        .select({
          id: t.id, personId: t.personId, campaignId: t.campaignId, campaignVersion: t.campaignVersion,
          channelAccountId: t.channelAccountId, state: t.state, stepPosition: t.stepPosition, nextRunAt: t.nextRunAt,
          deadlineAt: t.deadlineAt, pausedReason: t.pausedReason, createdAt: t.createdAt,
        })
        .from(t)
        .where(and(...conds))
        .orderBy(desc(t.createdAt), desc(t.id))
        .limit(input.limit);
      return { enrollments: rows };
    },
  });

  return [create, update, get, stepsForPicker, list, stepTypes, activate, pause, enrollAction, unenroll, enrollmentsList];
}
