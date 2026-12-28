export type ToolState = 'available' | 'installed' | 'needs_key' | 'active' | 'paused';

export interface ToolStateInput {
  installed: boolean;
  mode: 'code' | 'api' | 'sidecar' | null;
  authRequired: boolean;
  hasCredential: boolean;
  lastCheck: 'ok' | 'failed' | 'never';
  pausedByUser: boolean;
  /** Message from the last failed check; shown as the reason when paused by failure. */
  lastMessage?: string;
}

/** Branches are evaluated in this order. */
export function computeState(i: ToolStateInput): { state: ToolState; reason: string } {
  if (!i.installed) return { state: 'available', reason: 'not installed' };
  if (i.mode === null) return { state: 'installed', reason: 'choose code or API' };
  if (i.authRequired && !i.hasCredential) return { state: 'needs_key', reason: 'API key required' };
  if (i.pausedByUser) return { state: 'paused', reason: 'paused by user' };
  if (i.lastCheck === 'failed') {
    return { state: 'paused', reason: i.lastMessage ?? 'last health check failed' };
  }
  if (i.lastCheck === 'never') return { state: 'installed', reason: 'run check' };
  return { state: 'active', reason: 'ok' };
}

/**
 * The one thing a person can do to get a tool (or a connection) working where it is shown. Core
 * computes it for `connections.list`; the web app computes the same answer with `remedyFor` from a
 * tool's state. A mailbox's `reconnect` names the mailbox in `mailboxId` (`toolId` is its id too).
 */
export type Remedy =
  | { kind: 'enable'; toolId: string }
  | { kind: 'connect'; toolId: string; credentialName: string; provider: string }
  | { kind: 'recheck' | 'resume'; toolId: string }
  | { kind: 'reconnect'; toolId: string; mailboxId?: string }
  | { kind: 'upgrade'; toolId: string }
  | { kind: 'none' };

/** `reason` of a tool paused by a person (`computeState`). */
export const PAUSED_BY_USER = 'paused by user';
/** Core's reasons for an install whose files cannot load in this core (`tools.upgrade` fixes it). */
/** Nothing writes this one any more: read for tools paused before v0.1.0. Goes with the first release after it. */
const INCOMPATIBLE_PREFIX = 'tool_incompatible';
const NEEDS_UPGRADE = 'needs an upgrade for this version of ProjectZTR';
/** Core's reason for a tool whose update a stopped server left open (core's `lifecycle.ts`). */
const UPDATE_STOPPED = 'The update stopped halfway. Press Update again.';

/** True for the reasons core gives a paused tool whose installed files need an upgrade. */
export function isIncompatible(reason: string): boolean {
  return reason.startsWith(INCOMPATIBLE_PREFIX) || [NEEDS_UPGRADE, UPDATE_STOPPED, 'tool files are missing'].includes(reason);
}

/** The credential core expects for a tool's provider: `tool.<id>.<providerId>`. */
export function toolCredentialName(toolId: string, providerId: string): string {
  return `tool.${toolId}.${providerId}`;
}

/** What `remedyFor` reads of a tool's status (`tools.status`), when it is loaded. */
export interface RemedyStatus {
  providerId: string | null;
  recommendedProviderId: string | null;
  providers: readonly { id: string; name: string }[];
  lastError?: string | null;
}

/** `reason` of a tool paused after an upgrade that asks for new permissions (core's `lifecycle.ts`). */
const REAPPROVAL_REQUIRED = 're-approval required';

function connectRemedy(toolId: string, status?: RemedyStatus | null): Remedy {
  const providerId = status?.providerId ?? status?.recommendedProviderId ?? status?.providers[0]?.id ?? null;
  const p = status?.providers.find((x) => x.id === providerId);
  return {
    kind: 'connect',
    toolId,
    credentialName: providerId ? toolCredentialName(toolId, providerId) : '',
    provider: p?.name ?? providerId ?? toolId,
  };
}

/**
 * The remedy for a tool, from its `state` and `reason` (and, when loaded, its `tools.status`).
 * Core sends no `lastCheck`/`pausedByUser`/`incompatible` flags; they are read from `reason`
 * (`paused by user`, `tool_incompatible: …`). A mailbox passes its own `status` as `state`:
 * `needs_reauth` → reconnect.
 */
export function remedyFor(m: { id: string; state: string; reason: string }, status?: RemedyStatus | null): Remedy {
  const toolId = m.id;
  switch (m.state) {
    case 'active':
      return { kind: 'none' };
    case 'available':
      return { kind: 'enable', toolId };
    case 'needs_reauth':
      return { kind: 'reconnect', toolId };
    case 'installed':
    case 'needs_key':
      return connectRemedy(toolId, status);
    case 'paused':
      if (m.reason === PAUSED_BY_USER) return { kind: 'resume', toolId };
      if (isIncompatible(m.reason)) return { kind: 'upgrade', toolId };
      // An upgrade that asks for new permissions: a check or resume does not clear it, connecting does.
      if (m.reason === REAPPROVAL_REQUIRED) return connectRemedy(toolId, status);
      // A failed health check (the reason is the check's message) and any other pause a check can clear.
      return { kind: 'recheck', toolId };
    default:
      return { kind: 'none' };
  }
}

/**
 * An internal path of this app: starts with one `/` (never `//host`, a scheme or a backslash)
 * and has no whitespace. Used for `?returnTo=` and for every link a suggestion or remedy carries.
 */
export function isSafePath(path: unknown): path is string {
  return typeof path === 'string' && /^\/(?!\/)[^\s\\]*$/.test(path);
}
