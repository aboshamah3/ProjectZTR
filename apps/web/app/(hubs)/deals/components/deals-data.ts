'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { ActionMap } from '@ztr/client';
import { useIsMobile } from '@/hooks/use-mobile';
import { getData, setData } from '@/lib/storage';
import { api } from '@/lib/ztr/api';
import { plainError } from '@/lib/ztr/errors';
import { actionKey } from '@/lib/ztr/query';
import { useSession } from '@/providers/auth-provider';

export type Deal = ActionMap['deals.list']['output']['deals'][number];
export type Stage = ActionMap['pipeline.get']['output']['stages'][number];

/**
 * Deals change over MCP while the page stays open: every deals read refetches this often. TanStack
 * Query pauses an interval while the tab is hidden (`refetchIntervalInBackground` is off) and keeps
 * the rendered data while it refetches, so scroll position, an expanded card and the open modal stay.
 */
export const REFRESH_MS = 20_000;
/** Cards per stage (and rows of the list) per request; more load on "Show more". */
const PAGE_SIZE = 25;

/** What narrows the deals shown: the search box and a person (`/deals?person=<id>` from a stage chip). */
export interface DealFilter {
  q?: string | undefined;
  personId?: string | undefined;
}

function filterInput(f: DealFilter): { q?: string; personId?: string } {
  const q = f.q?.trim();
  return { ...(q ? { q } : {}), ...(f.personId ? { personId: f.personId } : {}) };
}

/** The ordered stages (New, Contacted, Replied, Meeting booked, Won, Lost by default). */
export function useStages() {
  const q = useQuery({
    queryKey: actionKey('pipeline.get', {}),
    queryFn: () => api.run('pipeline.get', {}),
    refetchInterval: REFRESH_MS,
  });
  const stages = useMemo(() => [...(q.data?.stages ?? [])].sort((a, b) => a.position - b.position), [q.data]);
  return { ...q, stages };
}

/**
 * How many deals each stage holds, counted by the database over every matching deal (also the won
 * and lost stages), so a column's count never depends on how many cards have loaded.
 */
export function useStageCounts(f: DealFilter) {
  const input = { ...filterInput(f), includeClosed: true };
  const q = useQuery({
    queryKey: actionKey('deals.stage_summary', input),
    queryFn: () => api.run('deals.stage_summary', input),
    refetchInterval: REFRESH_MS,
    placeholderData: keepPreviousData,
  });
  const counts = useMemo(() => new Map((q.data?.stages ?? []).map((s) => [s.stageId, s.count])), [q.data]);
  return { ...q, counts };
}

/** Deals newest first, a page at a time: one stage's (`stageId`) or every stage's (the list). */
export function useDealPages(f: DealFilter & { stageId?: string | undefined }) {
  const input = { ...filterInput(f), ...(f.stageId ? { stageId: f.stageId } : {}), limit: PAGE_SIZE };
  const q = useInfiniteQuery({
    // Its own key under ['action', 'deals.list']: a write's invalidation still reaches it, and a
    // plain `deals.list` read with the same input does not share its (paged) cache entry.
    queryKey: [...actionKey('deals.list', input), 'pages'],
    queryFn: ({ pageParam }) => api.run('deals.list', { ...input, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    refetchInterval: REFRESH_MS,
    placeholderData: keepPreviousData,
  });
  const deals = useMemo(() => {
    const seen = new Set<string>();
    return (q.data?.pages ?? []).flatMap((p) => p.deals).filter((d) => !seen.has(d.id) && seen.add(d.id));
  }, [q.data]);
  return { ...q, deals };
}

export type DealsView = 'board' | 'list';

/**
 * Board or List. A person's choice is kept in local storage, separately for phones and larger
 * screens; without one, phones (the app's mobile breakpoint) get the List and others the Board.
 */
export function useDealsView(): [DealsView, (v: DealsView) => void] {
  const isMobile = useIsMobile();
  const key = `ztr_deals_view_${isMobile ? 'phone' : 'desktop'}`;
  const [stored, setStored] = useState<DealsView | null>(null);
  useEffect(() => {
    const v = getData(key);
    setStored(v === 'board' || v === 'list' ? v : null);
  }, [key]);
  const set = useCallback(
    (v: DealsView) => {
      setStored(v);
      setData(key, v);
    },
    [key],
  );
  return [stored ?? (isMobile ? 'list' : 'board'), set];
}

/** Text that only shows the input once it has stopped changing for `ms`. */
export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** A person opens in Contacts (`/contacts?person=<id>` opens their details there). */
export const contactHref = (personId: string) => `/contacts?person=${encodeURIComponent(personId)}`;

/** Roles that change deals in the web app; a member sees Deals read-only (the assistant still can). */
const EDIT_ROLES = new Set(['owner', 'admin']);
const canEditDeals = (role: string | null | undefined) => role != null && EDIT_ROLES.has(role);

const newKey = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** A move shown before the server's lists catch up: the deal as loaded, its stage on the server and the new one. */
interface PendingMove {
  deal: Deal;
  from: string;
  to: string;
  seq: number;
}

export interface DealWrites {
  /** False for a member (and while the role loads): no grip, no stage menu, no row menu. */
  canEdit: boolean;
  /** Moves not yet confirmed by a refetch, by deal id. */
  moves: ReadonlyMap<string, PendingMove>;
  /** Deals deleted but still in the loaded pages, by id, with the stage they were in. */
  deleted: ReadonlyMap<string, string>;
  /** Moves the deal at once on screen, then through `deals.move`; on failure it goes back with a toast. */
  move: (deal: Deal, toStageId: string) => void;
  /** Edits title and value through `deals.update`; rejects with the error (also shown as a toast). */
  update: (dealId: string, patch: { title?: string; valueCents?: number; currency?: string }) => Promise<void>;
  /** Deletes through `deals.delete`; the deal leaves the board and list at once. */
  remove: (deal: Pick<Deal, 'id' | 'stageId'>) => Promise<void>;
}

const NOOP: DealWrites = {
  canEdit: false,
  moves: new Map(),
  deleted: new Map(),
  move: () => undefined,
  update: async () => undefined,
  remove: async () => undefined,
};

export const DealWritesContext = createContext<DealWrites>(NOOP);
export const useDealWritesContext = () => useContext(DealWritesContext);

/**
 * The page's deal writes, shared by the board, the list and the modal through `DealWritesContext`.
 * Optimistic: a move or delete shows at once and stays until the refetch that follows the write
 * has the server's lists and counts; a failure puts the deal back and says why in a toast.
 */
export function useDealWrites(): DealWrites {
  const { role } = useSession();
  const qc = useQueryClient();
  const [moves, setMoves] = useState<ReadonlyMap<string, PendingMove>>(new Map());
  const [deleted, setDeleted] = useState<ReadonlyMap<string, string>>(new Map());
  const seq = useRef(0);
  const movesRef = useRef(moves);
  movesRef.current = moves;
  const refresh = useCallback(() => qc.invalidateQueries({ queryKey: ['action'] }), [qc]);

  const move = useCallback(
    (deal: Deal, to: string) => {
      const prior = movesRef.current.get(deal.id);
      const current = prior?.to ?? deal.stageId;
      if (current === to) return;
      const from = prior?.from ?? deal.stageId;
      const mine = ++seq.current;
      const drop = () =>
        setMoves((m) => {
          if (m.get(deal.id)?.seq !== mine) return m;
          const next = new Map(m);
          next.delete(deal.id);
          return next;
        });
      setMoves((m) => new Map(m).set(deal.id, { deal: { ...deal, stageId: from }, from, to, seq: mine }));
      api.run('deals.move', { dealId: deal.id, stageId: to }, { idempotencyKey: newKey() }).then(
        async () => {
          await refresh();
          drop();
        },
        (e: unknown) => {
          drop();
          toast.error(plainError(e, "Couldn't move the deal. It is back where it was."));
        },
      );
    },
    [refresh],
  );

  const update = useCallback<DealWrites['update']>(
    async (dealId, patch) => {
      try {
        await api.run('deals.update', { dealId, ...patch }, { idempotencyKey: newKey() });
      } catch (e) {
        toast.error(plainError(e, "Couldn't save the deal."));
        throw e;
      }
      toast.success('Deal saved.');
      await refresh();
    },
    [refresh],
  );

  const remove = useCallback<DealWrites['remove']>(
    async (deal) => {
      const stage = movesRef.current.get(deal.id)?.from ?? deal.stageId;
      setDeleted((m) => new Map(m).set(deal.id, stage));
      const undo = () =>
        setDeleted((m) => {
          const next = new Map(m);
          next.delete(deal.id);
          return next;
        });
      try {
        await api.run('deals.delete', { dealId: deal.id }, { idempotencyKey: newKey() });
      } catch (e) {
        undo();
        toast.error(plainError(e, "Couldn't delete the deal."));
        throw e;
      }
      toast.success('Deal deleted.');
      await refresh();
      undo();
    },
    [refresh],
  );

  return useMemo(() => ({ canEdit: canEditDeals(role), moves, deleted, move, update, remove }), [role, moves, deleted, move, update, remove]);
}

/** A stage's deals as shown: the loaded ones minus those moved out or deleted, plus those moved in. */
export function shownDeals(stageId: string | undefined, loaded: Deal[], w: Pick<DealWrites, 'moves' | 'deleted'>): Deal[] {
  const ids = new Set(loaded.map((d) => d.id));
  const out: Deal[] = [];
  if (stageId) {
    for (const m of Array.from(w.moves.values())) if (m.to === stageId && !ids.has(m.deal.id) && !w.deleted.has(m.deal.id)) out.push({ ...m.deal, stageId });
  }
  for (const d of loaded) {
    if (w.deleted.has(d.id)) continue;
    const m = w.moves.get(d.id);
    if (!m) out.push(d);
    else if (!stageId || m.to === stageId) out.push({ ...d, stageId: m.to });
  }
  return out;
}

/** A stage's database count corrected for the pending moves and deletes. */
export function shownCount(stageId: string, count: number, w: Pick<DealWrites, 'moves' | 'deleted'>): number {
  let n = count;
  for (const m of Array.from(w.moves.values())) {
    if (w.deleted.has(m.deal.id)) continue;
    if (m.to === stageId) n += 1;
    if (m.from === stageId) n -= 1;
  }
  for (const stage of Array.from(w.deleted.values())) if (stage === stageId) n -= 1;
  return Math.max(0, n);
}
