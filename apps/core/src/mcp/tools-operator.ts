// Operator setup tools from before the workflow tools: callable only by
// operator principals (an owner key with operator, or the owner's sign-in), never listed in
// `tools/list`. `setup` and `manage_tools` (tools-workflow.ts) replace them; each stays a thin
// wrapper over the action of the same name, with the action's own JSON Schema as input schema
// and its output (redacted) as the result.
import { fromJsonSchema, type JsonSchemaValidator, type jsonSchemaValidator, type McpServer, type RegisteredTool } from '@modelcontextprotocol/server';
import type { Principal } from '@ztr/sdk';
import type { AppDeps } from '../app.js';
import { authorize } from '../registry/authorize.js';
import { executeAction } from '../registry/execute.js';
import { executeDepsOf } from '../http/actions-routes.js';
import { asActionTool, withoutMarks } from './format.js';
import { hintsOf } from './tool-hints.js';

/** Tool name → action id → the workflow call that replaces it. Callable, never listed. */
export const OPERATOR_TOOLS: ReadonlyArray<readonly [string, string, string]> = [
  ['system_describe', 'system.describe', 'setup { operation: "status" }'],
  ['tools_list', 'tools.list', 'manage_tools { operation: "list" }'],
  ['tools_install', 'tools.install', 'manage_tools { operation: "install" }'],
  ['tools_configure', 'tools.configure', 'manage_tools { operation: "connect" } or { operation: "set_default" }'],
  ['tools_status', 'tools.status', 'manage_tools { operation: "status" }'],
  ['tools_connect', 'tools.connect', 'manage_tools { operation: "connect" }'],
  ['tools_disconnect', 'tools.disconnect', 'manage_tools { operation: "disconnect" }'],
  ['tools_set_default', 'tools.set_default', 'manage_tools { operation: "set_default" }'],
  ['connections_list', 'connections.list', 'setup { operation: "connections" }'],
  ['ai_providers', 'ai.providers', 'setup { operation: "ai_providers" }'],
  ['ai_configure', 'ai.configure', 'setup { operation: "ai_configure" }'],
  ['secrets_request_link', 'secrets.request_link', 'manage_tools { operation: "key_link" }'],
  ['wizard_next', 'wizard.next', 'setup { operation: "status" } (the interview: setup { operation: "interview" })'],
];

const unlisted = new WeakMap<McpServer, RegisteredTool[]>();

/**
 * Lets `server` hold tools that are callable but left out of `tools/list`. Call it on a fresh
 * server before any tool is registered: it wraps the `tools/list` handler the server installs
 * with the first tool, so that the list is computed with the unlisted tools switched off.
 */
export function allowUnlistedTools(server: McpServer): void {
  const hidden: RegisteredTool[] = [];
  unlisted.set(server, hidden);
  const low = server.server;
  const set = low.setRequestHandler.bind(low) as (method: string, ...rest: unknown[]) => void;
  (low as { setRequestHandler: (method: string, ...rest: unknown[]) => void }).setRequestHandler = (method, ...rest) => {
    const handler = rest[0];
    if (method !== 'tools/list' || typeof handler !== 'function') return set(method, ...rest);
    return set(method, async (...args: unknown[]) => {
      for (const t of hidden) t.enabled = false;
      try {
        return await (handler as (...a: unknown[]) => unknown)(...args);
      } finally {
        for (const t of hidden) t.enabled = true;
      }
    });
  };
}

/** Keeps `tool` callable and out of `tools/list`. */
export function unlist(server: McpServer, tool: RegisteredTool): void {
  const hidden = unlisted.get(server);
  if (!hidden) throw new Error('allowUnlistedTools was not called on this server');
  hidden.push(tool);
}

/** Hands arguments through untouched: the action's zod schema is the single validator. */
const passThrough: jsonSchemaValidator = {
  getValidator<T>(): JsonSchemaValidator<T> {
    return (input: unknown) => ({ valid: true, data: input as T, errorMessage: undefined });
  },
};

export function registerOperatorTools(server: McpServer, deps: AppDeps, principal: Principal): void {
  if (!principal.operator) return;
  const hidden = unlisted.get(server);
  if (!hidden) return;
  for (const [name, id, use] of OPERATOR_TOOLS) {
    const def = deps.registry.get(id);
    if (!def) continue;
    try {
      authorize(def, principal);
    } catch {
      continue;
    }
    hidden.push(
      server.registerTool(
        name,
        {
          title: def.title,
          description: `Deprecated: use ${use}; ${name} still works but is no longer listed. ${def.description}`,
          inputSchema: fromJsonSchema<Record<string, unknown>>(deps.registry.describe(id).inputSchema, passThrough),
          annotations: hintsOf(def),
        },
        async (args) => asActionTool(id, () => executeAction(executeDepsOf(deps), id, withoutMarks(args ?? {}), principal)),
      ),
    );
  }
}
