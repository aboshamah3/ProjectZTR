// Step 1 `owner`: the workspace time zone (the web app detects it from the browser and only
// asks to confirm). No location question: owners are responsible for the law where they send. Writes
// `workspace_settings` through `policy.settings.update` with motion `b2b_prospecting`.
// Complete once the settings row has a motion.
import { z } from 'zod';
import { toJsonSchema } from '@ztr/sdk';
import { loadPolicySettings } from '../../gate/gate.js';
import { isValidTimeZone } from '../../gate/quiet-hours.js';
import { parseStepInput, type WizardStep } from '../engine.js';

export const OwnerInput = z
  .object({
    timezone: z.string().min(1).max(100).refine(isValidTimeZone, 'unknown IANA time zone'),
    // Accepted for older clients; businesses is the only buyer type.
    whoBuys: z.literal('businesses').optional(),
  })
  .strict();

const INPUT_SCHEMA = toJsonSchema(OwnerInput, 'input');

export const ownerStep: WizardStep = {
  id: 'owner',
  canSkip: false,
  async isComplete(ctx) {
    const s = await loadPolicySettings(ctx.action.tx);
    return s.motion !== null;
  },
  async view(ctx) {
    const s = await loadPolicySettings(ctx.action.tx);
    const done = s.motion !== null;
    return {
      title: 'Your time zone',
      instructions: 'We use your time zone for schedules, and to choose the hours in which messages go out. You can change it later in settings.',
      inputSchema: INPUT_SCHEMA,
      status: done ? 'complete' : 'needs_input',
      summary: { timezone: s.timezone, motion: s.motion },
    };
  },
  async submit(ctx, input) {
    const v = parseStepInput('owner', OwnerInput, input);
    await ctx.action.run('policy.settings.update', { timezone: v.timezone, motion: 'b2b_prospecting' });
  },
};
