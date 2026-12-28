'use client';

import { useInfiniteQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import type { Choice, FieldOptions, OptionsPage } from '@ztr/sdk';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resolveArgs, useActionDescriptions } from '@/components/renderer/context';
import { api } from './api';

/** Which connected provider a `provider` source asks; `connectionRev` changes when the connection does. */
export interface OptionsScope {
  toolId?: string;
  providerId?: string;
  connectionRev?: string | number;
}

export type OptionsState =
  | { status: 'idle'; missingContext?: string[] } // a dependency is not chosen yet, or the page lacks a context value the args need
  | { status: 'loading' }
  | { status: 'ready'; items: Choice[]; hasMore: boolean }
  | { status: 'empty'; search: string } // '' means the vendor has none at all
  | {
      status: 'error';
      code: 'needs_key' | 'auth_expired' | 'forbidden' | 'unavailable' | 'other';
      message: string;
      /** core's `details.reason`, e.g. `risk_ack_required` on a forbidden. */
      reason?: string;
    };

type ErrorState = Extract<OptionsState, { status: 'error' }>;

/** Cached choices stay fresh this long. */
const STALE_MS = 5 * 60 * 1000;
/** Typing waits this long before it asks again. */
const DEBOUNCE_MS = 250;
const NEEDS_PROVIDER = 'This field needs a connected provider.';
/** An action source whose action is not a read (or that the catalogue does not list) is never run. */
const NOT_AVAILABLE = 'This list is not available.';
const KNOWN_CODES: ReadonlySet<string> = new Set(['needs_key', 'auth_expired', 'forbidden', 'unavailable']);

/** JSON with object keys sorted at every level, so equal inputs give equal text whatever their key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/**
 * The query key of one options list. `args` are an action source's args with `$context.<name>` resolved, so the
 * same source on another page (another campaign) is another list. The search comes last so a search change can
 * keep the earlier page on screen.
 */
export function optionsKey(
  source: FieldOptions,
  scope: OptionsScope,
  search: string,
  deps: Record<string, string | number>,
  args: Record<string, unknown> = {},
): unknown[] {
  return ['options', canonical(source), canonical(scope), canonical(deps), canonical(args), search];
}

const CONTEXT_REF = /^\$context\./;

/** An action source's args with `$context.<name>` resolved, and the context names the page did not give (a malformed reference counts as not given). */
function actionArgs(
  source: FieldOptions,
  context: Record<string, unknown>,
): { args: Record<string, unknown>; missing: string[] } {
  if (source.kind !== 'action' || source.args === undefined) return { args: {}, missing: [] };
  const args = resolveArgs(source.args, context);
  const missing: string[] = [];
  for (const [k, raw] of Object.entries(source.args)) {
    const v = args[k];
    if (typeof raw === 'string' && CONTEXT_REF.test(raw) && (v === undefined || v === null || v === '' || v === raw)) {
      missing.push(raw.slice('$context.'.length));
    }
  }
  return { args, missing };
}

/** The dependency values that are set; undefined, null and '' all count as not chosen. */
export function chosenDeps(deps: Record<string, string | number | null | undefined>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(deps)) if (v !== undefined && v !== null && v !== '') out[k] = v;
  return out;
}

function toErrorState(err: unknown): ErrorState {
  const e = err as { code?: unknown; details?: unknown } | null;
  const code = e?.code;
  const reason = (e?.details as { reason?: unknown } | null | undefined)?.reason;
  const message = err instanceof Error ? err.message : 'Could not load the choices.';
  return {
    status: 'error',
    code: typeof code === 'string' && KNOWN_CODES.has(code) ? (code as ErrorState['code']) : 'other',
    message,
    ...(typeof reason === 'string' && reason !== '' ? { reason } : {}),
  };
}

function matches(choice: Choice, search: string): boolean {
  const q = search.trim().toLowerCase();
  return q === '' || choice.label.toLowerCase().includes(q) || String(choice.value).toLowerCase().includes(q);
}

/** Reads one row of an action's output as a choice, or null when it has no usable value or label. */
function rowToChoice(row: unknown, source: Extract<FieldOptions, { kind: 'action' }>): Choice | null {
  if (row === null || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const value = r[source.valueKey];
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const label = r[source.labelKey];
  const description = source.descriptionKey ? r[source.descriptionKey] : undefined;
  return {
    value,
    label: typeof label === 'string' && label !== '' ? label : String(value),
    ...(typeof description === 'string' && description !== '' ? { description } : {}),
  };
}

/** Whether the search is sent to the server (a provider, or an action with `searchArg`), not applied to loaded rows. */
export function serverSearches(source: FieldOptions): boolean {
  return source.kind === 'provider' || (source.kind === 'action' && source.searchArg !== undefined);
}

/** The search after the person stopped typing for 250 ms; clearing it applies at once. */
function useDebounced(search: string): string {
  const [debounced, setDebounced] = useState(search);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(search), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [search]);
  return search === '' ? '' : debounced;
}

/**
 * The choices of one field, from a static list, a read action or the connected provider (`tools.options`).
 * `deps` holds the dependency values keyed by dependency name (the keys of `dependsOn`). `context` is the
 * page's context: an action source's `$context.<name>` args are read from it, and the list waits while one is missing.
 */
export function useOptions(
  source: FieldOptions,
  scope: OptionsScope,
  search: string,
  deps: Record<string, string | number | null | undefined>,
  context: Record<string, unknown> = {},
): { state: OptionsState; loadMore(): void; refresh(): void } {
  const qc = useQueryClient();
  // Only a provider, or an action that takes the search, filters on the server; anything else is filtered here.
  const remote = serverSearches(source);
  const debounced = useDebounced(remote ? search : '');
  const chosen = chosenDeps(deps);
  const waiting =
    source.kind === 'provider' && Object.keys(source.dependsOn ?? {}).some((name) => chosen[name] === undefined);
  const noProvider = source.kind === 'provider' && (!scope.toolId || !scope.providerId);
  // A `$context.<name>` arg the page did not give: never send the literal reference, wait instead.
  const { args, missing } = actionArgs(source, context);
  const missingText = missing.join(',');
  // An action source runs only when the action catalogue says the action only reads: a manifest naming one
  // that writes, sends or spends would otherwise run it just by showing the form (a person's session needs
  // no approval for those). Until the catalogue answers, nothing is called.
  const isAction = source.kind === 'action';
  const catalogue = useActionDescriptions(isAction);
  const effects = isAction ? catalogue.data?.find((d) => d.id === source.action)?.effects : undefined;
  const readOnly = !isAction || (effects !== undefined && effects.length > 0 && effects.every((e) => e === 'read'));
  const catalogueState: 'loading' | 'refused' | 'ok' = !isAction
    ? 'ok'
    : readOnly
      ? 'ok'
      : catalogue.isError || catalogue.data !== undefined
        ? 'refused'
        : 'loading';
  const enabled = source.kind !== 'static' && !waiting && !noProvider && missing.length === 0 && readOnly;

  const key = optionsKey(source, scope, debounced, chosen, args);
  const keyText = canonical(key);

  const query = useInfiniteQuery<OptionsPage, unknown, InfiniteData<OptionsPage>, unknown[], string | undefined>({
    queryKey: key,
    enabled,
    staleTime: STALE_MS,
    retry: false,
    initialPageParam: undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // While the search changes, keep the earlier list on screen; a new source, scope or dependency starts empty.
    placeholderData: (prev, prevQuery) =>
      debounced !== '' && prevQuery && canonical(prevQuery.queryKey.slice(0, 5)) === canonical(key.slice(0, 5))
        ? prev
        : undefined,
    queryFn: async ({ pageParam }) => {
      if (source.kind === 'action') {
        const input = { ...args, ...(source.searchArg ? { [source.searchArg]: debounced } : {}) };
        const out = (await api.runDynamic(source.action, input)) as Record<string, unknown> | null;
        const rows = out?.[source.itemsKey];
        const items = Array.isArray(rows) ? rows.map((r) => rowToChoice(r, source)).filter((c): c is Choice => c !== null) : [];
        return { items, nextCursor: null };
      }
      if (source.kind !== 'provider') return { items: [], nextCursor: null };
      // The cursor goes back exactly as the provider gave it: core's own look like `ztr:50`, a vendor's can be anything.
      const input = {
        id: scope.toolId,
        providerId: scope.providerId,
        resource: source.resource,
        ...(debounced !== '' ? { search: debounced } : {}),
        ...(pageParam !== undefined ? { cursor: pageParam } : {}),
        ...(Object.keys(chosen).length > 0 ? { dependencies: chosen } : {}),
      };
      const page = (await api.runDynamic('tools.options', input)) as Partial<OptionsPage> | null;
      return { items: Array.isArray(page?.items) ? page.items : [], nextCursor: page?.nextCursor ?? null };
    },
  });

  // A newer search (or any other key change) cancels the request still running for the older one.
  // Not on unmount: a remount (Strict Mode, or the same field shown again) reuses that request.
  const lastKey = useRef<unknown[] | null>(null);
  useEffect(() => {
    const prev = lastKey.current;
    lastKey.current = key;
    if (prev && canonical(prev) !== keyText) void qc.cancelQueries({ queryKey: prev, exact: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by its canonical text
  }, [qc, keyText]);

  const state = useMemo<OptionsState>(() => {
    if (source.kind === 'static') {
      const items = source.items.filter((c) => matches(c, search));
      return items.length > 0 ? { status: 'ready', items, hasMore: false } : { status: 'empty', search: search.trim() };
    }
    if (noProvider) return { status: 'error', code: 'other', message: NEEDS_PROVIDER };
    if (missingText !== '') return { status: 'idle', missingContext: missingText.split(',') };
    if (waiting) return { status: 'idle' };
    if (catalogueState === 'refused') return { status: 'error', code: 'other', message: NOT_AVAILABLE };
    if (catalogueState === 'loading') return { status: 'loading' };
    if (query.isError) return toErrorState(query.error);
    if (!query.data) return { status: 'loading' };
    const items = query.data.pages.flatMap((p) => p.items);
    if (!remote) {
      const local = items.filter((c) => matches(c, search));
      return local.length > 0 ? { status: 'ready', items: local, hasMore: false } : { status: 'empty', search: search.trim() };
    }
    if (items.length === 0 && !query.hasNextPage) return { status: 'empty', search: debounced };
    return { status: 'ready', items, hasMore: query.hasNextPage };
  }, [source, search, remote, noProvider, missingText, waiting, catalogueState, query.isError, query.error, query.data, query.hasNextPage, debounced]);

  const { hasNextPage, isFetchingNextPage, isPlaceholderData, fetchNextPage, refetch } = query;
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage && !isPlaceholderData) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isPlaceholderData, fetchNextPage]);
  const refresh = useCallback(() => {
    if (enabled) void refetch();
  }, [enabled, refetch]);

  return { state, loadMore, refresh };
}
