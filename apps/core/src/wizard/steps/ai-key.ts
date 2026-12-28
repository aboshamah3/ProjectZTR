// Step 2 `ai_key`: the AI provider key. The wizard never accepts the key itself: the view tells an
// agent to call `secrets_request_link` (the human types the key into a one-time page), and the
// step stays `waiting` until `ai.status` reports it configured. It can be skipped; the interview
// then uses the fixed form.
import { ZtrError } from '@ztr/sdk';
import { AI_CREDENTIAL, aiCredentialRow } from '../../ai/service.js';
import { isSkipped, type WizardCtx, type WizardStep } from '../engine.js';

interface AiStatus {
  configured: boolean;
  provider: string | null;
  model: string | null;
  status: string | null;
}

/** A saved key the provider did not reject (`unchecked` passes: the check could not reach it). */
const usable = (s: AiStatus): boolean => s.configured && s.status !== 'invalid';

/** Same answer as the `ai.status` action, read directly so polling the wizard adds no events. */
export async function aiStatus(ctx: WizardCtx): Promise<AiStatus> {
  const row = await aiCredentialRow(ctx.action.tx);
  return { configured: !!row?.meta, provider: row?.meta?.provider ?? null, model: row?.meta?.model ?? null, status: row?.status ?? null };
}

/** The `secrets_request_link` arguments an agent passes as-is. */
export const AI_LINK_REQUEST = {
  credentialName: AI_CREDENTIAL,
  kind: 'ai',
  label: 'AI provider key',
  fields: [
    { name: 'provider', label: 'Provider', secret: false },
    { name: 'model', label: 'Model', secret: false },
    { name: 'api_key', label: 'API key', secret: true },
  ],
} as const;

export const aiKeyStep: WizardStep = {
  id: 'ai_key',
  canSkip: true,
  async isComplete(ctx) {
    return usable(await aiStatus(ctx)) || (await isSkipped(ctx, 'ai_key'));
  },
  async view(ctx) {
    const s = await aiStatus(ctx);
    const skipped = await isSkipped(ctx, 'ai_key');
    return {
      title: 'Connect an AI provider',
      instructions: usable(s)
        ? `An AI key is configured (${s.provider ?? 'unknown provider'}).`
        : (s.configured ? 'The saved key was rejected by the provider. Enter a working key. ' : '') +
          'Pick your AI provider and enter its API key. It powers the offer interview and drafting, is stored ' +
          'encrypted and is never shown again. Skip this step to continue with a fixed interview form.\n' +
          'Agents: when the person gives you the key, save it with ai_configure { provider, apiKey } (ai_providers lists the providers). ' +
          'To have them type it themselves instead, call secrets_request_link with summary.linkRequest and give them the URL. ' +
          'Then call wizard_next again until this step is complete.',
      status: usable(s) ? 'complete' : 'waiting',
      summary: {
        configured: s.configured,
        provider: s.provider,
        model: s.model,
        checkStatus: s.status,
        skipped,
        linkRequest: AI_LINK_REQUEST,
      },
    };
  },
  async submit() {
    // Nothing is entered here; in particular never the key (it would pass through action input).
    throw new ZtrError('invalid_input', 'the ai_key step takes no input: request a secret link or skip the step', {
      hint: 'call ai_configure with { provider, apiKey }, or secrets_request_link with the view\'s summary.linkRequest, or wizard.next with { step: "ai_key", skip: true }',
    });
  },
};
