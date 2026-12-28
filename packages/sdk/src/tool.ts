import type { ActionCtx, ActionDef } from './action.js';
import { ZtrError } from './errors.js';
import type { EventHandler, ProviderImpl } from './capabilities.js';

/** One request for a public tool page (`GET /p/<slug>`, see `toolPageSlug`). */
export interface PageRequest {
  /** The tool's own key from the slug (it looks the page up by it). */
  key: string;
  /** Random per-browser-session id (cookie `ztr_pv`), for counting views; not a person id. */
  viewId: string;
}

/** A rendered public page. Core serves it with a strict CSP: no scripts, no remote scripts. */
export interface PageResponse {
  html: string;
  /** Defaults to 200. */
  status?: number;
}

export interface ToolDef {
  actions: ActionDef<any, any>[];
  providers: Record<string, ProviderImpl>;
  subscribers?: Record<string, EventHandler>;
  exportPerson?(ctx: ActionCtx, personId: string): Promise<unknown>;
  purgePerson?(ctx: ActionCtx, personId: string): Promise<void>;
  /**
   * Persists one page of items of an async job this tool started (core `toolJobPoll`).
   * Called once per page, in the transaction that advances the job's offset.
   */
  onJobItems?(ctx: ActionCtx, job: { id: string; capability: string; offset: number }, items: unknown[]): Promise<void>;
  /**
   * Renders a public page for `GET /p/<slug>` (slug from `toolPageSlug`). Runs only while the
   * tool is active in the slug's workspace; `null` answers 404. The page is public: the key
   * must be unguessable (at least 16 random base64url characters) and the HTML must not include
   * data the visitor may not see.
   */
  renderPage?(ctx: ActionCtx, req: PageRequest): Promise<PageResponse | null>;
}

const PAGE_TOOL_RE = /^[a-z][a-z0-9-]{1,40}$/;
const PAGE_WORKSPACE_RE = /^[A-Za-z0-9_-]{1,100}$/;
const PAGE_KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * The slug of a public tool page: `<toolId>.<workspaceId>.<key>`, served at
 * `<ZTR_BASE_URL>/p/<slug>`. `key` is the tool's own unguessable page key (16-128 base64url chars).
 */
export function toolPageSlug(toolId: string, workspaceId: string, key: string): string {
  if (!PAGE_TOOL_RE.test(toolId) || !PAGE_WORKSPACE_RE.test(workspaceId) || !PAGE_KEY_RE.test(key)) {
    throw new ZtrError('invalid_input', 'invalid page slug parts (key: 16-128 base64url characters)');
  }
  return `${toolId}.${workspaceId}.${key}`;
}

/** Splits a page slug; `null` for anything that `toolPageSlug` would not produce. */
export function parseToolPageSlug(slug: string): { toolId: string; workspaceId: string; key: string } | null {
  if (typeof slug !== 'string' || slug.length > 280) return null;
  const parts = slug.split('.');
  if (parts.length !== 3) return null;
  const [toolId, workspaceId, key] = parts as [string, string, string];
  if (!PAGE_TOOL_RE.test(toolId) || !PAGE_WORKSPACE_RE.test(workspaceId) || !PAGE_KEY_RE.test(key)) return null;
  return { toolId, workspaceId, key };
}

/**
 * Marks a subscriber (or any handler) restrict-only: it only stops, removes, withdraws or
 * suppresses. Core still runs a restrict-only subscriber or background job while the tool is
 * paused, so a stop received meanwhile reaches the provider. Core reads the `restrictOnly`
 * property, not this function's identity.
 */
export function restrictOnly<T extends object>(handler: T): T & { restrictOnly: true } {
  return Object.assign(handler, { restrictOnly: true as const });
}

export function defineTool(m: ToolDef): ToolDef {
  const seen = new Set<string>();
  for (const a of m.actions) {
    if (seen.has(a.id)) throw new ZtrError('invalid_input', `duplicate action id "${a.id}"`);
    seen.add(a.id);
  }
  for (const [id, p] of Object.entries(m.providers)) {
    const max = p.checkCost?.maxMicros;
    if (p.checkCost !== undefined && !(typeof max === 'number' && Number.isFinite(max) && max > 0)) {
      throw new ZtrError('invalid_input', `provider "${id}": checkCost needs maxMicros (a number above 0); leave it out when the check is free`);
    }
    const probe = p.probe;
    if (probe === undefined) continue;
    const cost = probe.cost as unknown;
    const validCost =
      cost === 'free' ||
      (typeof cost === 'object' && cost !== null && typeof (cost as { maxMicros?: unknown }).maxMicros === 'number' && Number.isFinite((cost as { maxMicros: number }).maxMicros) && (cost as { maxMicros: number }).maxMicros >= 0);
    if (!validCost || typeof probe.run !== 'function') {
      throw new ZtrError('invalid_input', `provider "${id}": probe needs run() and cost 'free' or { maxMicros } (a non-negative number)`);
    }
  }
  return m;
}
