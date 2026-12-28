// Who may hand a secret to core as an action argument. A person in the web app always may. An
// assistant over MCP (or a key over REST/CLI acting for one) may while the workspace's
// `secretEntry` is `direct`, the default: the value goes straight to the broker, is registered
// for redaction before anything else runs, and is never stored in an approval, an event, an
// idempotency record or a log. A person can switch the workspace to `secure_link` (Settings,
// Safety and approvals); then MCP callers are refused and use `secrets.request_link` instead.
import { ZtrError, type ActionCtx } from '@ztr/sdk';
import { loadPolicySettings } from '../gate/gate.js';
import { rememberSecret } from './redact.js';

/** Call first in every handler that takes a secret: registers it for redaction, then applies the rule above. */
export async function acceptSecret(ctx: ActionCtx, value: string | object | undefined): Promise<void> {
  if (value === undefined) return;
  rememberSecret(value);
  if (ctx.principal.via !== 'mcp') return;
  const settings = await loadPolicySettings(ctx.tx);
  if (settings.secretEntry === 'secure_link') {
    throw new ZtrError('forbidden', 'this workspace does not let assistants save keys: a person enters them', {
      hint: 'use secrets.request_link',
    });
  }
}
