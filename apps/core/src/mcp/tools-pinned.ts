// Pinned tools: every action with `mcp: 'pinned'` that the caller may run is also exposed as a
// tool of its own, named `id.replace(/\./g, '_')`, whose input schema is the action's own JSON
// Schema (exactly what `describe_action` reports). Input is validated by `executeAction`, so a bad
// argument returns the standard `invalid_input` error body. `today_get` gave its place in the list to
// `guide` (an owner sees at most 20 tools): `report { operation: "today" }` runs the same action.
import { fromJsonSchema, type JsonSchemaValidator, type jsonSchemaValidator, type McpServer } from '@modelcontextprotocol/server';
import type { ActionDef, Principal } from '@ztr/sdk';
import type { AppDeps } from '../app.js';
import { authorize } from '../registry/authorize.js';
import { executeAction } from '../registry/execute.js';
import { executeDepsOf } from '../http/actions-routes.js';
import { asActionTool, withoutMarks } from './format.js';
import { inputFor } from './input.js';
import { hintsOf } from './tool-hints.js';
import { unlist } from './tools-operator.js';
import { PINNED_BY_WORKFLOW } from './tools-workflow.js';

/** Pinned actions whose tool is callable but not listed. */
const UNLISTED_PINNED: ReadonlySet<string> = new Set(['today.get']);

/** Hands arguments through untouched: the action's zod schema is the single validator. */
const passThrough: jsonSchemaValidator = {
  getValidator<T>(): JsonSchemaValidator<T> {
    return (input: unknown) => ({ valid: true, data: input as T, errorMessage: undefined });
  },
};

export function pinnedToolName(actionId: string): string {
  return actionId.replace(/\./g, '_');
}

function mayRun(def: ActionDef<any, any>, principal: Principal): boolean {
  try {
    authorize(def, principal);
    return true;
  } catch {
    return false;
  }
}

/** The pinned actions `principal` may run, sorted by id (those a workflow tool names, such as `next`, excluded). */
export function pinnedActions(deps: AppDeps, principal: Principal): ActionDef<any, any>[] {
  return deps.registry
    .list()
    .filter((d) => d.mcp === 'pinned' && !PINNED_BY_WORKFLOW.has(d.id) && mayRun(d, principal))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Registers one tool per pinned action the caller may run. */
export function registerPinnedTools(server: McpServer, deps: AppDeps, principal: Principal): void {
  for (const def of pinnedActions(deps, principal)) {
    const tool = server.registerTool(
      pinnedToolName(def.id),
      {
        title: def.title,
        description: def.description,
        inputSchema: fromJsonSchema<Record<string, unknown>>(deps.registry.describe(def.id).inputSchema, passThrough),
        annotations: hintsOf(def),
      },
      async (args) => asActionTool(def.id, () => executeAction(executeDepsOf(deps), def.id, inputFor(def, withoutMarks(args ?? {})), principal)),
    );
    if (UNLISTED_PINNED.has(def.id)) unlist(server, tool);
  }
}
