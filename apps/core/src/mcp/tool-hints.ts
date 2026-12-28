// The four hints of an MCP tool, set on every tool: a client that finds one missing assumes the worst
// (a tool that writes, destroys and reaches the outside world), or guesses. Hints, not a guard: what a
// call may do is decided by `executeAction`. By the MCP specification `destructiveHint` means "may change
// or remove what is there, not only add", and `openWorldHint` "deals with services or people outside".
import type { ActionDef } from '@ztr/sdk';

export interface ToolHints {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
  [key: string]: unknown;
}

const hints = (readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean): ToolHints => ({
  readOnlyHint,
  destructiveHint,
  idempotentHint,
  openWorldHint,
});

/** Reads what this workspace has stored. */
export const READS = hints(true, false, true, false);
/** Reads, and may ask a connected service for it. */
export const READS_OUTSIDE = hints(true, false, true, true);
/** Changes what this workspace has stored; may replace or delete it. */
export const CHANGES = hints(false, true, false, false);
/** The same, and sends, pays or talks to a service. */
export const CHANGES_OUTSIDE = hints(false, true, false, true);
/** Decides a ticket, once: the same answer again changes nothing. The approved action may do anything. */
export const DECIDES = hints(false, true, true, true);

const READ_EFFECTS: ReadonlySet<string> = new Set(['read', 'discloses_pii']);
/** Writes that only add. */
const ADDS: ReadonlySet<string> = new Set(['tools.install', 'secrets.request_link']);
/** Writes that stay inside the workspace, whatever their effects say (`admin` does not tell). */
const STAYS_INSIDE: ReadonlySet<string> = new Set(['secrets.request_link', 'tools.disconnect', 'tools.set_default']);

export const readsOnly = (def: ActionDef<any, any>): boolean => def.effects.every((e) => READ_EFFECTS.has(e));

/** The hints of a tool that runs one action. */
export function hintsOf(def: ActionDef<any, any>): ToolHints {
  if (readsOnly(def)) return def.toolId !== undefined && !def.storedDataOnly ? READS_OUTSIDE : READS;
  const outside = !STAYS_INSIDE.has(def.id) && (def.toolId !== undefined || def.effects.some((e) => e === 'outbound' || e === 'spend' || e === 'admin'));
  return hints(false, !ADDS.has(def.id), def.idempotent, outside);
}
