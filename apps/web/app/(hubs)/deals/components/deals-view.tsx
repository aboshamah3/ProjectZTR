'use client';

import { useCallback, useMemo, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { LayoutGrid, List, Search, X } from 'pulsoicon-react';
import { HubFrame } from '@/components/hub/hub-frame';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Board, BoardSkeleton } from './board';
import { dealHeading } from './deal-card';
import { DealModal } from './deal-modal';
import { DealsList } from './deals-list';
import { DealWritesContext, useDealsView, useDealWrites, useDebounced, useStageCounts, useStages, type Deal, type DealsView as View } from './deals-data';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Deals: one toolbar (title, search, Board / List), the board or the list, and a deal's modal
 * (`/deals?deal=<id>`). An owner or admin drags cards between stages, changes a stage from the
 * list's badge, and edits, closes or deletes a deal from the list's menu or the modal; every change
 * shows at once and is undone with a toast if the server refuses it. A member reads only. Creating
 * deals happens through the connected assistant (MCP); its changes appear here on the next refresh.
 * `/deals?person=<id>` (a person's stage chip) shows only that person's deals.
 */
export function DealsPage({ now }: { now?: number } = {}) {
  const search = useSearchParams();
  const router = useRouter();
  const pathname = usePathname() ?? '/deals';
  const rawPerson = search?.get('person') ?? null;
  const personId = rawPerson && UUID_RE.test(rawPerson) ? rawPerson : undefined;
  const openDealId = search?.get('deal') || null;

  const [text, setText] = useState('');
  const q = useDebounced(text.trim()).slice(0, 200);
  const filter = useMemo(() => ({ q: q || undefined, personId }), [q, personId]);
  const [view, setView] = useDealsView();
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const writes = useDealWrites();
  const stages = useStages();
  const counts = useStageCounts(filter);
  const total = counts.data ? Array.from(counts.counts.values()).reduce((a, b) => a + b, 0) : undefined;

  // What each column has loaded: a deal's title shows when several loaded deals share its company.
  const [loaded, setLoaded] = useState<Record<string, Deal[]>>({});
  const onDealsLoaded = useCallback((stageId: string, deals: Deal[]) => setLoaded((m) => (m[stageId] === deals ? m : { ...m, [stageId]: deals })), []);
  const allLoaded = useMemo(() => Object.values(loaded).flat(), [loaded]);
  const companyCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const d of allLoaded) if (d.organizationId) m.set(d.organizationId, (m.get(d.organizationId) ?? 0) + 1);
    return m;
  }, [allLoaded]);

  const setParam = useCallback(
    (key: string, value: string | null) => {
      const next = new URLSearchParams(search?.toString() ?? '');
      if (value) next.set(key, value);
      else next.delete(key);
      const qs = next.toString();
      // Replace without scrolling: the board, its columns and the search stay where they are.
      router.replace(`${pathname}${qs ? `?${qs}` : ''}`, { scroll: false });
    },
    [search, router, pathname],
  );
  const [openedTitle, setOpenedTitle] = useState<string | undefined>(undefined);
  const openDeal = useCallback(
    (d: Deal) => {
      setOpenedTitle(dealHeading(d));
      setParam('deal', d.id);
    },
    [setParam],
  );

  const toolbar = (
    <div className="flex w-full flex-wrap items-center gap-2.5 sm:w-auto">
      <div className="relative min-w-0 flex-1 sm:w-64 sm:flex-none">
        <Search className="absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" animated={false} aria-hidden />
        <Input
          type="search"
          aria-label="Search deals"
          placeholder="Search deals"
          value={text}
          maxLength={200}
          onChange={(e) => setText(e.target.value)}
          className="w-full ps-9"
        />
        {text ? (
          <Button
            mode="icon"
            variant="dim"
            aria-label="Clear search"
            className="absolute end-1.5 top-1/2 h-6 w-6 -translate-y-1/2"
            onClick={() => setText('')}
          >
            <X animated={false} />
          </Button>
        ) : null}
      </div>
      <ToggleGroup
        type="single"
        variant="outline"
        value={view}
        onValueChange={(v) => (v === 'board' || v === 'list' ? setView(v as View) : undefined)}
        aria-label="View"
      >
        <ToggleGroupItem value="board" aria-label="Board">
          <LayoutGrid className="size-4" animated={false} aria-hidden />
          <span className="hidden sm:inline">Board</span>
        </ToggleGroupItem>
        <ToggleGroupItem value="list" aria-label="List">
          <List className="size-4" animated={false} aria-hidden />
          <span className="hidden sm:inline">List</span>
        </ToggleGroupItem>
      </ToggleGroup>
    </div>
  );

  let body: React.ReactNode;
  if (stages.isError && !stages.data) {
    body = (
      <div className="flex items-center gap-3 text-sm" role="alert">
        <span className="text-destructive">Couldn&apos;t load the pipeline.</span>
        <Button variant="outline" size="sm" onClick={() => void stages.refetch()}>
          Try again
        </Button>
      </div>
    );
  } else if (!stages.data) {
    body = <BoardSkeleton />;
  } else if (view === 'list') {
    body = <DealsList stages={stages.stages} filter={filter} total={total} onDetails={openDeal} now={now} />;
  } else {
    body = (
      <Board
        stages={stages.stages}
        filter={filter}
        counts={counts.data ? counts.counts : undefined}
        companyCounts={companyCounts}
        onDealsLoaded={onDealsLoaded}
        expandedId={expandedId}
        onExpand={setExpandedId}
        onDetails={openDeal}
        now={now}
      />
    );
  }

  return (
    <DealWritesContext.Provider value={writes}>
    <HubFrame title="Deals" primaryAction={toolbar}>
      <div className="flex min-w-0 flex-col gap-4">
        {personId ? (
          <div className="flex flex-wrap items-center gap-2 text-sm text-secondary-foreground" data-testid="person-filter">
            Showing one contact&apos;s deals.
            <Button variant="ghost" size="sm" onClick={() => setParam('person', null)}>
              Show all deals
            </Button>
          </div>
        ) : null}
        {counts.isError && !counts.data ? (
          <div className="flex items-center gap-3 text-sm" role="alert">
            <span className="text-destructive">Couldn&apos;t count the deals per stage.</span>
            <Button variant="outline" size="sm" onClick={() => void counts.refetch()}>
              Try again
            </Button>
          </div>
        ) : null}
        {body}
      </div>
      <DealModal dealId={openDealId} title={openedTitle} onClose={() => setParam('deal', null)} now={now} />
    </HubFrame>
    </DealWritesContext.Provider>
  );
}
