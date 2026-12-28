// ---- Tool handler allow-list (owner decision) -------------------------------------------
// Tool event subscribers (including `webhook.received`, i.e. signed provider webhooks) run as
// the tool's system principal, which holds no permissions. This list names, per tool, the
// exact core actions that principal may call from a subscriber through `ctx.run`, without the
// permission list and without an approval ticket. It is the same narrow shape as the sequencer
// host exemption: explicit tool ids, explicit action ids, no generic or
// manifest-declared mechanism. Everything not listed stays forbidden.
//
// Only read and bookkeeping actions belong here. Never anything that sends, dispatches or
// spends, approvals, policy or auto-send limit changes, credentials or secrets, tool install or
// configuration, or user, role or token management. `handlerMayRun` re-checks the listed action's
// declared effects, permissions and id family at run time, so an entry added here by mistake for
// such an action is refused. That guard only covers listed actions: what a listed read unlocks
// downstream (see the AI spend note below) has to be checked separately.
//
// The only tool subscribers that call core actions are
// - booking `webhook.received` (flow.ts applyBooking: end live campaigns, move to Meeting booked);
// - payments `webhook.received` (flow.ts applyPayment/markWon: move the deal to won);
// - scoring `person.created`, `person.updated`, `enquiry.received`, `scoring.unscored` and
//   `signal.recorded` (scorePerson: read the person).
//
// AI spend from a subscriber (owner rule "spend always needs a human-approved auto-send limit"):
// the allow-list alone does NOT keep it closed. `ai.status` and `usage.check_budget` are
// permission-less reads that any tool principal may run, so once `people.get` passed, scoring's
// subscribers could reach the model. Two guards close it: scoring's subscribers score by rules only
// (the AI rubric runs only through the human-called `scoring.score_person`), and core refuses, for
// any handler principal, the two things every AI call needs: the workspace AI key (`ai.default`
// through `ctx.secrets.get`, `assertHandlerSecret`) and the spend check (`usage.check_budget`,
// `assertHandlerMaySpend`). There is no approved-auto-send-limit path for AI spend from an event today,
// so the refusal is unconditional.
import { ZtrError, type ActionDef, type Principal } from '@ztr/sdk';

export type HandlerAllowList = Readonly<Record<string, ReadonlySet<string>>>;

/** tool id → the core action ids its subscriber principal may call. */
export const TOOL_HANDLER_ACTIONS: HandlerAllowList = Object.freeze({
  booking: new Set([
    'enrollments.list',
    'campaigns.unenroll',
    'pipeline.get',
    'deals.list',
    'deals.create',
    'deals.move',
  ]),
  payments: new Set(['pipeline.get', 'deals.list', 'deals.create', 'deals.move']),
  scoring: new Set(['people.get']),
});

/** The only effects a listed action may have. */
export const HANDLER_ALLOWED_EFFECTS: ReadonlySet<string> = new Set(['read', 'write']);

/** The only permissions a listed action may require (no messages, approvals, tools, policy, credentials, system). */
export const HANDLER_GRANTABLE_PERMISSIONS: ReadonlySet<string> = new Set([
  'people:read',
  'journeys:read',
  'journeys:write',
  'pipeline:read',
  'pipeline:write',
]);

/** Action id families that may never be on the list, whatever their declared effects. */
export const HANDLER_FORBIDDEN_ID =
  /^(approvals?|policy|auto_send_limits?|credentials?|secrets?|modules?|users?|members?|roles?|tokens?|api_keys?|oauth|auth|workspace|settings|dispatch|sequence|usage|risk|ai|inbox|messages?|mailboxes|senders|suppression|permission|privacy|system|wizard)\.|(^|[._])(send|approve|decide|launch|dispatch|delegate|spend|charge)([._]|$)/;

/** Why a definition can never be on a handler allow-list, or null when it may be. */
export function handlerListViolation(def: Pick<ActionDef<any, any>, 'id' | 'effects' | 'permissions' | 'toolId'>): string | null {
  if (def.toolId !== undefined) return `"${def.id}" is a tool action, not a core action`;
  if (def.effects.length === 0) return `"${def.id}" declares no effects`;
  const badEffect = def.effects.find((e) => !HANDLER_ALLOWED_EFFECTS.has(e));
  if (badEffect) return `"${def.id}" has effect "${badEffect}"`;
  const badPerm = def.permissions.find((p) => !HANDLER_GRANTABLE_PERMISSIONS.has(p));
  if (badPerm) return `"${def.id}" needs permission "${badPerm}"`;
  if (HANDLER_FORBIDDEN_ID.test(def.id)) return `"${def.id}" is in a family that sends, spends or manages`;
  return null;
}

// The principal objects the loader built for subscriber contexts, with the tool they belong
// to. Only the loader registers them; the tool id is fixed at registration, so a principal
// whose `id` was changed afterwards (or a look-alike object) never matches.
const handlerPrincipals = new WeakMap<Principal, string>();

/** Called by the tool loader only, for the principal of a subscriber context of `toolId`. */
export function registerHandlerPrincipal(principal: Principal, toolId: string): void {
  if (principal.kind !== 'system' || principal.via !== 'job' || principal.operator || principal.id !== `tool:${toolId}`) {
    throw new ZtrError('invalid_input', 'only tool system principals can be handler principals');
  }
  handlerPrincipals.set(principal, toolId);
}

/** The tool a handler principal belongs to, or null (not a handler principal, or tampered). */
function handlerToolOf(principal: Principal): string | null {
  const toolId = handlerPrincipals.get(principal);
  if (toolId === undefined) return null;
  if (principal.kind !== 'system' || principal.via !== 'job' || principal.operator) return null;
  if (principal.id !== `tool:${toolId}`) return null;
  return toolId;
}

/**
 * True when `principal` is a subscriber principal of a tool whose list names `def` (a core
 * action) and `def` passes the content guard. Used by `authorize` (skips the permission list)
 * and `decideApproval` (no ticket). `list` is for tests.
 */
export function handlerMayRun(def: ActionDef<any, any>, principal: Principal, list: HandlerAllowList = TOOL_HANDLER_ACTIONS): boolean {
  const toolId = handlerToolOf(principal);
  if (toolId === null) return false;
  if (!Object.prototype.hasOwnProperty.call(list, toolId)) return false;
  if (!list[toolId]!.has(def.id)) return false;
  return handlerListViolation(def) === null;
}

/** True when `principal` is a registered subscriber principal of some tool (not tampered). */
export function isHandlerPrincipal(principal: Principal): boolean {
  return handlerToolOf(principal) !== null;
}

/** The workspace AI key: every tool-side model call needs it (`ai.default`, see ai/service.ts). */
export const HANDLER_REFUSED_SECRETS: ReadonlySet<string> = new Set(['ai.default']);

/**
 * Throws `forbidden` when a subscriber principal asks for the workspace AI key. Without it no
 * tool can call the workspace model, so an event can never start AI spend. Called from both
 * `ctx.secrets.get` implementations (subscriber contexts and actions nested under them).
 */
export function assertHandlerSecret(principal: Principal, name: string): void {
  if (HANDLER_REFUSED_SECRETS.has(name) && isHandlerPrincipal(principal)) {
    throw new ZtrError('forbidden', 'tool event subscribers cannot use the AI key: AI spend runs only from a human-called action', {
      reason: 'subscriber_ai_spend',
    });
  }
}

/** Throws `forbidden` when a subscriber principal asks the spend breakers to approve spending. */
export function assertHandlerMaySpend(principal: Principal): void {
  if (isHandlerPrincipal(principal)) {
    throw new ZtrError('forbidden', 'tool event subscribers cannot spend: spend runs only from a human-called action', {
      reason: 'subscriber_spend',
    });
  }
}
