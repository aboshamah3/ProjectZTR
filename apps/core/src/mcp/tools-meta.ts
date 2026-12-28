// Meta tools: discover actions (`search_actions`, `describe_action`) and run read-only ones
// (`run_read_action`). Everything else goes through `propose_action`.
import { z } from 'zod';
import { ZtrError, type ActionDef, type Effect, type Principal } from '@ztr/sdk';
import { schema, withWorkspace } from '@ztr/db';
import type { McpServer } from '@modelcontextprotocol/server';
import type { AppDeps } from '../app.js';
import { authorize } from '../registry/authorize.js';
import { executeAction } from '../registry/execute.js';
import { executeDepsOf } from '../http/actions-routes.js';
import { asActionTool, asTool, withoutMarks } from './format.js';
import { inputFor } from './input.js';
import { shortFor } from './short.js';
import { READS, READS_OUTSIDE } from './tool-hints.js';

const EFFECTS = ['read', 'write', 'outbound', 'spend', 'discloses_pii', 'admin'] as const;
/** Effects `run_read_action` accepts; anything else must be proposed. */
const READ_EFFECTS: ReadonlySet<Effect> = new Set<Effect>(['read', 'discloses_pii']);
const SEARCH_LIMIT = 30;
/**
 * Actions the meta tools never show, whoever calls: deciding a ticket is a person's act (in the web
 * app, or the `approve` tool), never something an assistant finds and proposes.
 */
const META_EXCLUDED: ReadonlySet<string> = new Set(['approvals.decide']);
const CURSOR_PREFIX = 'after:';

/** Opaque page cursor: the id of the last action on the previous page. */
function encodeCursor(lastId: string): string {
  return Buffer.from(`${CURSOR_PREFIX}${lastId}`, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): string {
  const raw = /^[A-Za-z0-9_-]+$/.test(cursor) ? Buffer.from(cursor, 'base64url').toString('utf8') : '';
  if (!raw.startsWith(CURSOR_PREFIX) || raw.length === CURSOR_PREFIX.length) {
    throw new ZtrError('invalid_input', 'cursor is not one search_actions returned');
  }
  return raw.slice(CURSOR_PREFIX.length);
}

export interface ListedAction {
  id: string;
  title: string;
  effects: Effect[];
  active: boolean;
  inactiveReason?: string;
}

function mayRun(def: ActionDef<any, any>, principal: Principal): boolean {
  try {
    authorize(def, principal);
    return true;
  } catch {
    return false;
  }
}

/** An action the caller may see: registered, not `mcp: 'hidden'`, and runnable by them. */
function visible(deps: AppDeps, id: string, principal: Principal): ActionDef<any, any> {
  const def = deps.registry.get(id);
  if (!def || def.mcp === 'hidden' || META_EXCLUDED.has(id) || !mayRun(def, principal)) {
    throw new ZtrError('not_found', `action "${id}" not found`);
  }
  return def;
}

type ToolState = { state: string; reason: string | null };

/** `tool_install` rows of the caller's workspace, by tool id. */
async function toolStates(deps: AppDeps, workspaceId: string): Promise<Map<string, ToolState>> {
  const t = schema.toolInstall;
  const rows = await withWorkspace(deps.db, workspaceId, (tx) =>
    tx.select({ toolId: t.toolId, state: t.state, reason: t.reason }).from(t),
  );
  return new Map(rows.map((r) => [r.toolId, { state: r.state, reason: r.reason }]));
}

function inactiveReason(toolId: string, st: ToolState | undefined): string | null {
  if (st?.state === 'active') return null;
  if (!st) return `tool "${toolId}" is not installed`;
  return `tool "${toolId}" is ${st.state}${st.reason ? `: ${st.reason}` : ''}`;
}

function matches(def: ActionDef<any, any>, query: string | undefined): boolean {
  if (!query) return true;
  // Every word, in any order: "import csv" finds import.csv.start.
  const text = [def.id, def.title, def.description].join('\n').toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

export async function searchActions(
  deps: AppDeps,
  principal: Principal,
  args: { query?: string | undefined; effect?: Effect | undefined; module?: string | undefined; cursor?: string | undefined },
): Promise<{ actions: ListedAction[]; nextCursor: string | null }> {
  const after = args.cursor === undefined ? undefined : decodeCursor(args.cursor);
  const all = deps.registry
    .list()
    .filter((d) => d.mcp !== 'hidden' && !META_EXCLUDED.has(d.id))
    .filter((d) => args.module === undefined || d.toolId === args.module)
    .filter((d) => args.effect === undefined || d.effects.includes(args.effect))
    .filter((d) => matches(d, args.query))
    .filter((d) => after === undefined || d.id > after)
    .filter((d) => mayRun(d, principal))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const defs = all.slice(0, SEARCH_LIMIT);
  const nextCursor = all.length > SEARCH_LIMIT ? encodeCursor(defs[defs.length - 1]!.id) : null;
  const states = defs.some((d) => d.toolId !== undefined) ? await toolStates(deps, principal.workspaceId) : new Map();
  const actions = defs.map((d): ListedAction => {
    const row: ListedAction = { id: d.id, title: d.title, effects: [...d.effects], active: true };
    if (d.toolId !== undefined) {
      const reason = inactiveReason(d.toolId, states.get(d.toolId));
      if (reason !== null) {
        row.active = false;
        row.inactiveReason = reason;
      }
    }
    return row;
  });
  return { actions, nextCursor };
}

/** Registers the meta tools for `principal` on `server`. */
export function registerMetaTools(server: McpServer, deps: AppDeps, principal: Principal): void {
  server.registerTool(
    'search_actions',
    {
      title: 'Search actions',
      description:
        'Find actions you can run or propose. Filters: query (every word stands in the id, title or description), one effect, one tool. ' +
        `Returns up to ${SEARCH_LIMIT} actions per page, sorted by id; when there are more, pass nextCursor back as cursor (same filters) for the next page. ` +
        'Actions of tools that are not active are listed with active=false and the reason.',
      inputSchema: z.object({
        query: z.string().max(200).optional(),
        effect: z.enum(EFFECTS).optional(),
        module: z.string().max(100).optional(),
        cursor: z.string().max(400).optional(),
      }),
      annotations: READS,
    },
    async (args) => {
      let actions: ListedAction[] = [];
      const run = async () => {
        const found = await searchActions(deps, principal, args);
        actions = found.actions;
        return found;
      };
      // What follows the colon is the tool's state reason, which can repeat a provider's error.
      return asTool(run, 'output', undefined, undefined, () =>
        actions.flatMap((a, i) => (a.inactiveReason?.includes(': ') ? [`actions[${i}].inactiveReason`] : [])),
      );
    },
  );

  server.registerTool(
    'describe_action',
    {
      title: 'Describe an action',
      description: 'Full description of one action, with its input and output JSON Schemas, effects and permissions.',
      inputSchema: z.object({ id: z.string().min(1).max(200) }),
      annotations: READS,
    },
    async ({ id }) =>
      asTool(async () => {
        visible(deps, id, principal);
        return deps.registry.describe(id);
      }, 'schema'),
  );

  server.registerTool(
    'run_read_action',
    {
      title: 'Run a read action',
      description:
        'Runs an action whose effects are only read and discloses_pii. Anything that writes, sends, spends or administers must go through propose_action.',
      inputSchema: z.object({ id: z.string().min(1).max(200), input: z.record(z.string(), z.unknown()).optional() }),
      annotations: READS_OUTSIDE,
    },
    async ({ id, input }) =>
      asActionTool(id, async () => {
        const def = visible(deps, id, principal);
        const refused = def.effects.filter((e) => !READ_EFFECTS.has(e));
        if (refused.length > 0) {
          throw new ZtrError('forbidden', `"${id}" is not a read action; use propose_action`, { effects: def.effects });
        }
        return shortFor(id, await executeAction(executeDepsOf(deps), id, inputFor(def, withoutMarks(input ?? {})), principal));
      }),
  );
}
