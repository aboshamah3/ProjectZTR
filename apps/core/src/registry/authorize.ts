import { ZtrError, type ActionDef, type Principal } from '@ztr/sdk';
import { isSequenceHostAction, toolIdOfPrincipal } from './approval.js';
import { handlerMayRun } from './handler-allowlist.js';
import { jobMayRun } from './job-allowlist.js';
import { assertPairedKeyMayRun } from './paired-key.js';

/**
 * Throws `forbidden` unless `principal` may run `def`:
 * - every permission in `def.permissions` must be held;
 * - an `admin` effect needs role `owner`/`admin`, and from any principal that is not a person in
 *   the web app or CLI (an API key or OAuth client on any transport, or a user over MCP) also the
 *   operator scope;
 * - `ai_run` principals may run nothing;
 * - the three sequencer host actions (`SEQUENCE_HOST_ACTIONS`) refuse agents (`api_key`,
 *   `oauth_client`) outright; a tool system principal skips the permission list here, and
 *   `decideApproval` then lets it through only for a campaign its tool owns;
 * - a tool's subscriber principal skips the permission list only for the core actions its
 *   tool's entry in `TOOL_HANDLER_ACTIONS` names (read/bookkeeping only);
 * - a tool job's principal running under a grant skips it only for the core actions
 *   `TOOL_JOB_GRANTS` names for that job's queue (`assertJobScope` then keeps it to the run);
 * - the terminal's key runs only what `registry/paired-key.ts` lists.
 */
export function authorize(def: ActionDef<any, any>, principal: Principal): void {
  assertPairedKeyMayRun(def, principal);
  if (isSequenceHostAction(def)) {
    if (principal.kind === 'api_key' || principal.kind === 'oauth_client') {
      throw new ZtrError('forbidden', `"${def.id}" is a sequencer host operation; agents may not call it`);
    }
    if (toolIdOfPrincipal(principal) !== null) return;
  }
  if (handlerMayRun(def, principal)) return;
  if (jobMayRun(def, principal)) return;
  const missing = def.permissions.filter((p) => !principal.permissions.has(p));
  if (missing.length > 0) {
    throw new ZtrError('forbidden', `missing permission for "${def.id}"`, { missing });
  }
  if (def.effects.includes('admin')) {
    if (principal.role !== 'owner' && principal.role !== 'admin') {
      throw new ZtrError('forbidden', `"${def.id}" needs role owner or admin`);
    }
    if ((principal.kind !== 'user' || principal.via === 'mcp') && !principal.operator) {
      throw new ZtrError('forbidden', `"${def.id}" needs the operator scope from a key or agent`);
    }
  }
  if (principal.kind === 'ai_run') {
    throw new ZtrError('forbidden', 'ai_run principals may not run actions');
  }
}
