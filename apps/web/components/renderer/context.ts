'use client';

import { useQuery } from '@tanstack/react-query';
import type { ActionDescription, Panel } from '@ztr/sdk';
import { api } from '@/lib/ztr/api';
import { actionKey } from '@/lib/ztr/query';

/** The view variants of the panel contract, taken from `@ztr/sdk`'s `Panel`. */
type PanelViewSpec = Panel['view'];
export type TableView = Extract<PanelViewSpec, { type: 'table' }>;
export type DetailView = Extract<PanelViewSpec, { type: 'detail' }>;
export type FormView = Extract<PanelViewSpec, { type: 'form' }>;
export type StatView = Extract<PanelViewSpec, { type: 'stat' }>;
export type StatsView = Extract<PanelViewSpec, { type: 'stats' }>;
export type FunnelView = Extract<PanelViewSpec, { type: 'funnel' }>;
export type TimelineView = Extract<PanelViewSpec, { type: 'timeline' }>;
export type StatusView = Extract<PanelViewSpec, { type: 'status' }>;
export type PanelSource = TableView['source'];
export type PanelSlotName = Panel['slot'];

/** Values a page hands to its panels (`personId`, …); referenced as `$context.<name>`. */
export type PanelContext = Record<string, unknown>;
export type Row = Record<string, unknown>;

const CONTEXT_REF = /^\$context\.([A-Za-z_][A-Za-z0-9_]*)$/;
const ROW_REF = /^\$row\.([A-Za-z_][A-Za-z0-9_]*)$/;

function own(obj: Record<string, unknown> | undefined, key: string): unknown {
  return obj !== undefined && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

/**
 * Resolves `$context.<name>` (and, for row actions, `$row.<key>`) references in panel args.
 * Literals pass through; a reference to a missing value resolves to `undefined` (dropped by JSON).
 */
export function resolveArgs(
  args: Record<string, unknown> | undefined,
  context: PanelContext,
  row?: Row,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (args === undefined || args === null || typeof args !== 'object') return out;
  for (const [key, raw] of Object.entries(args)) {
    if (key === '__proto__') continue;
    if (typeof raw === 'string') {
      const c = CONTEXT_REF.exec(raw);
      if (c) {
        out[key] = own(context, c[1]!);
        continue;
      }
      const r = row !== undefined ? ROW_REF.exec(raw) : null;
      if (r) {
        out[key] = own(row, r[1]!);
        continue;
      }
    }
    out[key] = raw;
  }
  return out;
}

/** Fetches a panel's source through `api.runDynamic(source.action, resolvedArgs)`. */
export function usePanelSource(source: PanelSource, context: PanelContext) {
  const args = resolveArgs(source.args, context);
  return useQuery<unknown, Error>({
    queryKey: actionKey(source.action, args),
    queryFn: () => api.runDynamic(source.action, args),
  });
}

/** `api.actions()` (titles and effects for confirm dialogs, input schemas for forms), cached. */
export function useActionDescriptions(enabled = true) {
  return useQuery<ActionDescription[], Error>({
    queryKey: ['ztr', 'actions'],
    queryFn: () => api.actions(),
    staleTime: 5 * 60_000,
    enabled,
  });
}

/** Error code of a failed action (`ZtrError.code`), or `unknown`. */
export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : 'unknown';
}

/** A fresh idempotency key for one user-initiated write. */
export function newIdempotencyKey(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Rows of a list action's output: an array, `{ items | rows | data: [] }`, or an object with exactly one list (of objects); non-objects dropped. */
export function rowsOf(output: unknown): Row[] {
  let list: unknown = output;
  if (!Array.isArray(list) && list !== null && typeof list === 'object') {
    const o = list as Record<string, unknown>;
    if (Array.isArray(o.items)) list = o.items;
    else if (Array.isArray(o.rows)) list = o.rows;
    else if (Array.isArray(o.data)) list = o.data;
    else {
      // An output with exactly one list (for example `{ links: [...] }`) lists that; with several, the
      // one list of objects (`{ rules: [{...}], triggers: ['...'] }`).
      const all = Object.values(o).filter(Array.isArray);
      const arrays = all.length > 1 ? all.filter((a) => a.some((x) => x !== null && typeof x === 'object')) : all;
      list = arrays.length === 1 ? arrays[0] : [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list.filter((r): r is Row => r !== null && typeof r === 'object' && !Array.isArray(r));
}
