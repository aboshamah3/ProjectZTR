import type { ActionMap } from '@ztr/client';
import { PAUSED_BY_USER, isIncompatible } from '@ztr/sdk';

/** A tool's state as core reports it (`tools.list`, `tools.status`, `ui.manifest` v2 `tools`). */
export type ToolUiState = 'available' | 'installed' | 'needs_key' | 'active' | 'paused';

/** `tools.status` output. */
export type ToolStatus = ActionMap['tools.status']['output'];

// `Remedy`, `remedyFor` and their helpers live in `@ztr/sdk` (states.ts) so core's
// `connections.list` and the web app compute the same answer; import `Remedy` from there.

/** `reason` of a tool waiting for the workspace AI key (core `deriveState`). */
export const AI_KEY_REQUIRED = 'AI key required';

/** `reason` of a tool whose update may do more than before: only connecting it again allows that, resuming or a check does not. */
export const REAPPROVAL_REQUIRED = 're-approval required';

/** What a tool waiting for new permissions asks for, to put after "new permissions": ": send messages, spend money"; '' when core names none. */
export const permissionList = (names: readonly string[] | null | undefined): string => (names?.length ? `: ${names.join(', ')}` : '');

/** One tool's `state` and `reason` from a `ui.manifest` result (v2 `tools`); null when it is not listed. */
export function toolStateOf(manifest: unknown, toolId: string): { state: ToolUiState; reason: string; name: string } | null {
  const m = manifest as { tools?: unknown; modules?: unknown } | null | undefined;
  const tools = m?.tools ?? m?.modules;
  if (!Array.isArray(tools)) return null;
  for (const t of tools) {
    if (typeof t !== 'object' || t === null) continue;
    const { id, state, reason, name } = t as { id?: unknown; state?: unknown; reason?: unknown; name?: unknown };
    if (id === toolId && typeof state === 'string') {
      return {
        state: state as ToolUiState,
        reason: typeof reason === 'string' ? reason : '',
        name: typeof name === 'string' && name !== '' ? name : toolId,
      };
    }
  }
  return null;
}

/** What the helpers below read of one connection (`connections[]` of `tools.list` / `tools.status`). */
export interface ConnectionLike {
  providerId: string;
  state: string;
  message: string | null;
  default?: boolean;
}

/** A tool as the connection helpers read it. */
export interface ToolConnections {
  id: string;
  state: string;
  reason: string;
  providers?: readonly { id: string; name: string }[];
  connections?: readonly ConnectionLike[] | undefined;
}

/**
 * A tool's state read from its connections: `active` while any connection works (one failed and one
 * active connection is an active tool), unless it is paused as a whole (by a person, or because its
 * files need an update). Without connections it is the state core sent.
 */
export function effectiveState<S extends string>(t: { state: S; reason: string; connections?: readonly ConnectionLike[] | undefined }): S | 'active' {
  if (t.state === 'paused' && (t.reason === PAUSED_BY_USER || isIncompatible(t.reason))) return t.state;
  if (t.state === 'available') return t.state;
  return (t.connections ?? []).some((c) => c.state === 'active') ? 'active' : t.state;
}

/** A connection that does not work while the tool still works through another one: a soft note, not a problem. */
export interface ConnectionNote {
  toolId: string;
  providerId: string;
  providerName: string;
  state: string;
  /** Core's message for it (a failed check's words, "API key required", ...). */
  message: string | null;
  /** The provider the tool uses meanwhile. */
  workingName: string;
}

/**
 * The soft notes of a tool: every connection that is failed or waits for a key while another
 * connection is active. A paused connection (off on purpose) is not noted. Empty when nothing works,
 * because then the tool itself is the problem.
 */
export function connectionNotes(t: ToolConnections): ConnectionNote[] {
  const conns = t.connections ?? [];
  const working = conns.find((c) => c.state === 'active' && c.default) ?? conns.find((c) => c.state === 'active');
  if (!working || effectiveState(t) !== 'active') return [];
  const nameOf = (id: string) => t.providers?.find((p) => p.id === id)?.name ?? id;
  return conns
    .filter((c) => c.state === 'failed' || c.state === 'needs_key')
    .map((c) => ({
      toolId: t.id,
      providerId: c.providerId,
      providerName: nameOf(c.providerId),
      state: c.state,
      message: c.message,
      workingName: nameOf(working.providerId),
    }));
}

// Key fields of a provider's `credentialSchema`: `credentialFields` in `./credential-fields`.

/** What a provider's risk means, in the words the chooser and the provider cards show. */
export const RISK_TEXT: Record<'low' | 'medium' | 'high', string> = {
  low: 'Low risk.',
  medium: 'Medium risk: read the provider’s terms before you use it.',
  high: 'High risk: the platform may restrict or ban the account it runs on. You accept that risk by choosing it.',
};

/** True when a `tools.install` result says core skipped a `risk: high` recommendation (core `applyRecommendedProvider`). */
export function skippedHighRisk(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && /marked risk high/.test(reason);
}
