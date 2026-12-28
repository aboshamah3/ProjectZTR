// Closing view `done`: what is active, what still needs a key (`needsCredential`), and the first outcome
// to measure. It is never "complete" as a step, so the engine shows it once every step is done.
import { ZtrError, isUnusedMember } from '@ztr/sdk';
import { STARTER_SETS } from '../starter-sets.js';
import type { WizardStep } from '../engine.js';
import { wizardProfile } from './recommend.js';
import { wizardChecklist } from './prepare.js';
import { listToolsOrNull } from './install.js';

interface Listed {
  id: string;
  state: string;
  reason: string;
}

export const doneStep: WizardStep = {
  id: 'done',
  canSkip: false,
  async isComplete() {
    return false;
  },
  async view(ctx) {
    const profile = await wizardProfile(ctx);
    const listed = await listToolsOrNull<Listed>(ctx);
    const installed = (listed?.modules ?? []).filter((m) => m.state !== 'available');
    const firstOutcome = STARTER_SETS[profile].firstOutcome;
    return {
      title: 'Setup complete',
      instructions:
        `Setup is complete. The first outcome to measure: ${firstOutcome}. ` +
        'The checklist lists what is left (the Dashboard shows it too). Call wizard.next with { step } to review or change a step.',
      status: 'complete',
      summary: {
        profile,
        firstOutcome,
        active: installed.filter((m) => m.state === 'active').map((m) => m.id),
        // Not `needsKey`: MCP output scrubbing blanks strings under key-named fields.
        needsCredential: installed.filter((m) => m.state === 'needs_key' && !isUnusedMember(m, installed)).map((m) => m.id),
        other: installed.filter((m) => m.state !== 'active' && m.state !== 'needs_key').map((m) => ({ id: m.id, state: m.state, reason: m.reason })),
        checklist: await wizardChecklist(ctx.action.tx),
      },
    };
  },
  async submit() {
    throw new ZtrError('invalid_input', 'the wizard is complete; name the step to change', { fields: ['step'] });
  },
};
