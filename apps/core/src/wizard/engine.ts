// Setup wizard engine. The wizard is a list of steps; each one derives its
// completion from real workspace state (settings, a configured AI key, a final offer), so the web
// UI and an agent can resume it interchangeably. The only wizard-owned state is the JSON in
// `workspace_settings.wizard` (skips, interview answers, the derived business profile);
// `wizard.reset` clears exactly that and never touches data.
import { z } from 'zod';
import { BusinessProfile, ZtrError, type ActionCtx } from '@ztr/sdk';
import { schema } from '@ztr/db';

export const WIZARD_STEP_IDS = ['owner', 'ai_key', 'interview', 'recommend', 'install', 'configure', 'prepare', 'done'] as const;
export const WizardStepId = z.enum(WIZARD_STEP_IDS);
export type WizardStepId = z.infer<typeof WizardStepId>;

/** Fixed names for the step list (a step's own view title changes with its progress). */
const STEP_TITLES: Record<WizardStepId, string> = {
  owner: 'Set your time zone',
  ai_key: 'Connect an AI provider',
  interview: 'Describe your offer and audience',
  recommend: 'Review the recommended tools',
  install: 'Install your tools',
  configure: 'Configure your tools',
  prepare: 'Prepare your first outreach',
  done: 'Setup complete',
};

/** Number of steps the user goes through (`done` is the closing view, not counted). */
export const WIZARD_TOTAL = 7;

export const WizardViewSchema = z.object({
  step: WizardStepId,
  index: z.number().int().min(1).max(WIZARD_TOTAL),
  total: z.literal(WIZARD_TOTAL),
  title: z.string(),
  instructions: z.string(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  options: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        description: z.string().optional(),
        /** `configure` only: true for the tool's recommended provider (listed first). */
        recommended: z.boolean().optional(),
        recommendedReason: z.string().optional(),
        signupUrl: z.string().optional(),
        /** `configure` only: the provider is already connected to the tool (`connection` shows its state). */
        connected: z.boolean().optional(),
        connection: z
          .object({ providerId: z.string(), state: z.string(), message: z.string().nullable(), default: z.boolean() })
          .optional(),
      }),
    )
    .optional(),
  status: z.enum(['needs_input', 'waiting', 'complete']),
  summary: z.record(z.string(), z.unknown()),
  canSkip: z.boolean(),
  /** This step's state: `skipped` once `wizard.skip` hid it, `complete` when its work is done. */
  state: z.enum(['open', 'complete', 'skipped']).optional(),
  /** Every step in order with its state (the web app's setup suggestions read this). */
  steps: z.array(z.object({ step: WizardStepId, title: z.string(), state: z.enum(['open', 'complete', 'skipped']) })).optional(),
});
export type WizardView = z.infer<typeof WizardViewSchema>;

export const Arrival = z.enum(['inbound', 'existing_contacts', 'new_prospecting']);
export const Goal = z.enum(['booked_call', 'signed_proposal', 'reply']);

/** The JSON kept in `workspace_settings.wizard`. Unknown keys are kept for later steps. */
export const WizardState = z
  .object({
    skipped: z.array(WizardStepId).optional(),
    interview: z.object({ arrival: Arrival.optional(), goal: Goal.optional() }).optional(),
    profile: BusinessProfile.optional(),
    offerId: z.string().optional(),
    /** The offer `offer.save` stored: it completes the interview step without the two fixed answers. */
    savedOfferId: z.string().optional(),
    /** Steps of `system.next` the person put aside (`system.next.skip`); its ids, not wizard steps. */
    nextSkipped: z.array(z.string()).optional(),
  })
  .passthrough();
export type WizardState = z.infer<typeof WizardState>;

/** What a step sees: the action context plus read/patch access to the wizard state. */
export interface WizardCtx {
  action: ActionCtx;
  state(): Promise<WizardState>;
  patch(update: Partial<WizardState>): Promise<void>;
}

/** A view without the fields the engine fills in (`step`, `index`, `total`, `canSkip`). */
export type StepView = Omit<WizardView, 'step' | 'index' | 'total' | 'canSkip' | 'state' | 'steps'>;

export interface WizardStep {
  id: WizardStepId;
  canSkip: boolean;
  view(ctx: WizardCtx): Promise<StepView>;
  submit(ctx: WizardCtx, input: unknown): Promise<void>;
  isComplete(ctx: WizardCtx): Promise<boolean>;
}

export function indexOf(id: WizardStepId): number {
  return Math.min(WIZARD_STEP_IDS.indexOf(id) + 1, WIZARD_TOTAL);
}

/** Reads `workspace_settings.wizard` (RLS scopes it to the workspace). Bad JSON reads as empty. */
export async function loadWizardState(ctx: ActionCtx): Promise<WizardState> {
  const [row] = await ctx.tx.select({ wizard: schema.workspaceSettings.wizard }).from(schema.workspaceSettings).limit(1);
  const parsed = WizardState.safeParse(row?.wizard ?? {});
  return parsed.success ? parsed.data : {};
}

async function saveWizardState(ctx: ActionCtx, state: WizardState | null): Promise<void> {
  const t = schema.workspaceSettings;
  await ctx.tx
    .insert(t)
    .values({ workspaceId: ctx.workspaceId, wizard: state })
    .onConflictDoUpdate({ target: t.workspaceId, set: { wizard: state, updatedAt: ctx.now() } });
}

export function wizardCtx(action: ActionCtx): WizardCtx {
  return {
    action,
    state: () => loadWizardState(action),
    async patch(update) {
      const current = await loadWizardState(action);
      await saveWizardState(action, { ...current, ...update });
    },
  };
}

export const isSkipped = async (ctx: WizardCtx, id: WizardStepId) => ((await ctx.state()).skipped ?? []).includes(id);

/** `wizard.reset`: clears only the wizard JSON. */
export async function resetWizard(action: ActionCtx): Promise<void> {
  await action.tx.update(schema.workspaceSettings).set({ wizard: null, updatedAt: action.now() });
}

export interface NextInput {
  step?: WizardStepId | undefined;
  input?: unknown;
  skip?: boolean | undefined;
}

/** The closing view once every registered step is complete. */
function doneView(steps: WizardStep[]): WizardView {
  return {
    step: 'done',
    index: WIZARD_TOTAL,
    total: WIZARD_TOTAL,
    title: 'Setup complete',
    instructions: 'Every setup step is complete. Call wizard.next with { step } to review or change one.',
    status: 'complete',
    summary: { completed: steps.map((s) => s.id) },
    canSkip: false,
  };
}

export class WizardEngine {
  constructor(private readonly steps: WizardStep[]) {}

  private find(id: WizardStepId): WizardStep {
    const step = this.steps.find((s) => s.id === id);
    if (!step) throw new ZtrError('not_found', `wizard step "${id}" is not available`);
    return step;
  }

  /** `skipped` (hidden by wizard.skip), `complete` (derived from workspace state) or `open`. */
  private async stateOf(ctx: WizardCtx, step: WizardStep): Promise<'open' | 'complete' | 'skipped'> {
    if (step.id === 'done') return 'complete';
    if (await isSkipped(ctx, step.id)) return 'skipped';
    return (await step.isComplete(ctx)) ? 'complete' : 'open';
  }

  private async overview(ctx: WizardCtx) {
    const out: NonNullable<WizardView['steps']> = [];
    for (const step of this.steps) {
      if (step.id === 'done') continue;
      out.push({ step: step.id, title: STEP_TITLES[step.id], state: await this.stateOf(ctx, step) });
    }
    return out;
  }

  async viewOf(ctx: WizardCtx, step: WizardStep): Promise<WizardView> {
    const v = await step.view(ctx);
    const state = await this.stateOf(ctx, step);
    return { step: step.id, index: indexOf(step.id), total: WIZARD_TOTAL, canSkip: step.canSkip, ...v, state, steps: await this.overview(ctx) };
  }

  private async openBefore(ctx: WizardCtx, id: WizardStepId): Promise<boolean> {
    for (const step of this.steps) {
      if (step.id === id) break;
      if ((await this.stateOf(ctx, step)) === 'open') return true;
    }
    return false;
  }

  /** The first step that is neither complete nor skipped (in order), or the closing view. */
  async current(ctx: WizardCtx): Promise<WizardView> {
    for (const step of this.steps) {
      if (step.id === 'done') continue;
      if ((await this.stateOf(ctx, step)) === 'open') return this.viewOf(ctx, step);
    }
    const closing = this.steps.find((s) => s.id === 'done');
    if (closing) return this.viewOf(ctx, closing);
    return { ...doneView(this.steps), steps: await this.overview(ctx) };
  }

  /**
   * `wizard.skip`: hides one step (or every step when `step` is omitted) from the suggestions.
   * Any step can be skipped; completion of the work itself is still derived from real state.
   */
  async skip(ctx: WizardCtx, step?: WizardStepId): Promise<WizardView> {
    if (step === 'done') throw new ZtrError('invalid_input', 'the closing view cannot be skipped', { fields: ['step'] });
    if (step !== undefined) this.find(step);
    const ids = step !== undefined ? [step] : this.steps.map((s) => s.id).filter((id) => id !== 'done');
    const skipped = new Set([...((await ctx.state()).skipped ?? []), ...ids]);
    await ctx.patch({ skipped: WIZARD_STEP_IDS.filter((id) => skipped.has(id)) });
    return this.current(ctx);
  }

  /**
   * No input: the named step's view, or the first incomplete step. With `input` (or `skip`): it is
   * submitted to the named step (default: the current one) and the next view is returned. The
   * interview stays on its own step until a finished interview is submitted to again.
   */
  async next(ctx: WizardCtx, args: NextInput): Promise<WizardView> {
    const hasInput = args.input !== undefined;
    if (!hasInput && !args.skip) {
      if (args.step === undefined || args.step === 'done') return this.current(ctx);
      return this.viewOf(ctx, this.find(args.step));
    }
    if (hasInput && args.skip) throw new ZtrError('invalid_input', 'pass either input or skip, not both', { fields: ['input', 'skip'] });

    let step: WizardStep;
    if (args.step !== undefined) step = this.find(args.step);
    else {
      const cur = await this.current(ctx);
      if (cur.step === 'done') throw new ZtrError('invalid_input', 'the wizard is complete; name the step to change', { fields: ['step'] });
      step = this.find(cur.step);
    }

    if (args.skip) {
      if (!step.canSkip) throw new ZtrError('invalid_input', `step "${step.id}" cannot be skipped`, { fields: ['skip'] });
      const skipped = new Set((await ctx.state()).skipped ?? []);
      skipped.add(step.id);
      await ctx.patch({ skipped: WIZARD_STEP_IDS.filter((id) => skipped.has(id)) });
    } else if (step.id === 'interview') {
      // An answer gets the next question or the completion, never a jump back to the time zone or AI key.
      const wasOpen = !(await step.isComplete(ctx));
      await step.submit(ctx, args.input);
      if (wasOpen || (await this.openBefore(ctx, step.id))) return this.viewOf(ctx, step);
    } else {
      await step.submit(ctx, args.input);
    }
    return this.current(ctx);
  }
}

/** Parses step input with `schema`, turning zod issues into `invalid_input`. */
export function parseStepInput<T>(stepId: WizardStepId, schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ZtrError('invalid_input', `invalid input for wizard step "${stepId}"`, { issues: parsed.error.issues });
  }
  return parsed.data;
}
