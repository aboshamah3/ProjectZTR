'use client';

import { useCallback, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { HubFrame } from '@/components/hub/hub-frame';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { ActivityFeed } from './activity-feed';
import { Breakdown } from './breakdown';
import { formatCount, isRange, RANGES, REVIEW_FIRST, useDashboard, useDecisions, type RangeId } from './dashboard-data';
import { FirstVisit } from './first-visit';
import { Results, ResultsSkeleton } from './results';
import { ReviewQueue } from './review-queue';
import { OutcomesTrend, PeopleTrend } from './trend-charts';

/**
 * The Dashboard: results for a date range first (four numbers, two trend charts, a breakdown), then
 * what needs a decision now and the latest activity (both independent of the range). A chip in the
 * toolbar counts the waiting decisions and jumps to them, so one is not missed below the charts.
 * Each part loads, fails and retries on its own. A workspace with no data yet sees a small setup
 * block instead of results. `?range=30d` keeps the range across reloads; `?approval=<id>` opens
 * that pending decision.
 */
export function DashboardPage({ now }: { now?: number } = {}) {
  const search = useSearchParams();
  const router = useRouter();
  const pathname = usePathname() ?? '/dashboard';
  const fromUrl = search?.get('range');
  const [range, setRangeState] = useState<RangeId>(isRange(fromUrl) ? fromUrl : '7d');
  const q = useDashboard(range);
  const data = q.data;
  // The range on screen (the previous one stays while a new one loads).
  const shownRange = data?.range.preset;
  const updating = q.isPlaceholderData || (q.isFetching && shownRange !== range);

  const setRange = useCallback(
    (r: RangeId) => {
      setRangeState(r);
      const next = new URLSearchParams(search?.toString() ?? '');
      if (r === '7d') next.delete('range');
      else next.set('range', r);
      const qs = next.toString();
      router.replace(`${pathname}${qs ? `?${qs}` : ''}`, { scroll: false });
    },
    [search, router, pathname],
  );

  // The same read as the queue's first page (one shared query), only for its total.
  const waiting = useDecisions(REVIEW_FIRST, 0).data?.total ?? 0;
  const reviewChip =
    waiting > 0 ? (
      <Badge asChild variant="warning" appearance="outline" size="lg">
        <a
          href="#approvals"
          onClick={(e) => {
            e.preventDefault();
            document.getElementById('approvals')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}
          data-testid="review-chip"
          className="cursor-pointer gap-1.5 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {formatCount(waiting)} need{waiting === 1 ? 's' : ''} your review
        </a>
      </Badge>
    ) : null;

  const toolbar = (
    <div className="flex flex-wrap items-center gap-2.5">
      {reviewChip}
      <span aria-live="polite" className="text-xs text-muted-foreground max-sm:sr-only" data-testid="range-updating">
        {updating ? 'Updating…' : ''}
      </span>
      <ToggleGroup type="single" variant="outline" value={range} onValueChange={(v) => (isRange(v) ? setRange(v) : undefined)} aria-label="Date range">
        {RANGES.map((r) => (
          <ToggleGroupItem key={r.id} value={r.id} aria-label={`Last ${r.label}`}>
            {/* Short on phones, so the four fit beside the title. */}
            <span className="sm:hidden">{r.id}</span>
            <span className="max-sm:hidden">{r.label}</span>
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </div>
  );

  const firstVisit = data && !data.firstVisit.hasActivity ? data.firstVisit : null;

  let results: React.ReactNode;
  if (q.isError && !data) {
    results = (
      <div className="flex items-center gap-3 rounded-xl border border-border p-5 text-sm" role="alert">
        <span className="text-destructive">Couldn&apos;t load your results.</span>
        <Button size="sm" variant="outline" onClick={() => void q.refetch()}>
          Try again
        </Button>
      </div>
    );
  } else if (!data) {
    results = <ResultsSkeleton />;
  } else if (firstVisit) {
    results = <FirstVisit firstVisit={firstVisit} />;
  } else {
    results = <Results totals={data.totals} />;
  }

  return (
    <HubFrame title="Dashboard" primaryAction={firstVisit ? reviewChip : toolbar}>
      <div className="flex min-w-0 flex-col gap-5" aria-busy={updating || undefined}>
        {results}
        {data && !firstVisit ? (
          <>
            <div className="grid min-w-0 grid-cols-1 gap-5 xl:grid-cols-12">
              <div className="min-w-0 xl:col-span-7">
                <PeopleTrend data={data} />
              </div>
              <div className="min-w-0 xl:col-span-5">
                <OutcomesTrend data={data} />
              </div>
            </div>
            <Breakdown data={data} range={shownRange && shownRange !== 'custom' ? shownRange : range} />
          </>
        ) : null}
        {!data && q.isPending ? <Skeleton className="h-72 w-full" data-testid="trends-loading" /> : null}
        <div className="grid min-w-0 grid-cols-1 gap-5 xl:grid-cols-12">
          <div className="min-w-0 xl:col-span-7">
            <ReviewQueue now={now} />
          </div>
          <div className="min-w-0 xl:col-span-5">
            <ActivityFeed now={now} />
          </div>
        </div>
      </div>
    </HubFrame>
  );
}
