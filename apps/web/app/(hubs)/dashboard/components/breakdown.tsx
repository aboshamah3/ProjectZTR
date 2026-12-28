'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardToolbar } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { formatCount, PAGE_MAX, useBreakdownPage, type BreakdownPage, type DashboardData, type RangeId } from './dashboard-data';

type By = 'campaign' | 'source';

/** The read's attribution rule, without the field name it mentions for API callers. */
const ruleText = (rule: string) => rule.replace(/\s*\(sharedWithOtherRows\)/g, '').trim();

function Num({ v }: { v: number | null }) {
  if (v === null)
    return (
      <span>
        <span aria-hidden>–</span>
        <span className="sr-only">Not available</span>
      </span>
    );
  return <>{formatCount(v)}</>;
}

function Rows({ page }: { page: BreakdownPage }) {
  return (
    <>
      {page.rows.map((r) => (
        <TableRow key={r.group ?? '__unassigned'} data-testid="breakdown-row">
          <TableCell className="max-w-64 min-w-0 font-medium text-mono">
            <span className="block truncate" dir="auto" title={r.label}>
              {r.group === null ? 'Unassigned' : r.label}
              {r.sharedWithOtherRows ? (
                <span className="text-muted-foreground" title="Some results here also count for another row">
                  {' '}
                  *
                </span>
              ) : null}
            </span>
          </TableCell>
          <TableCell className="text-end">{formatCount(r.contacted)}</TableCell>
          <TableCell className="text-end">{formatCount(r.replied)}</TableCell>
          <TableCell className="text-end">
            <Num v={r.meetings} />
          </TableCell>
          <TableCell className="text-end">
            <Num v={r.won} />
          </TableCell>
        </TableRow>
      ))}
    </>
  );
}

/**
 * Results per campaign or per source for the selected range: the top 5 rows from the Dashboard
 * read, then every row a page at a time. "Unassigned" is the row the read leaves without a
 * campaign or source.
 */
export function Breakdown({ data, range }: { data: DashboardData; range: RangeId }) {
  const [by, setBy] = useState<By>('campaign');
  const [all, setAll] = useState(false);
  const [offset, setOffset] = useState(0);
  const top = data.breakdown[by];
  const more = useBreakdownPage(range, by, offset, all);
  const page = all ? (more.data?.breakdown[by] ?? null) : top;
  const total = top?.totalRows ?? 0;

  const switchTo = (v: By) => {
    setBy(v);
    setAll(false);
    setOffset(0);
  };

  return (
    <Card data-testid="breakdown">
      <CardHeader className="flex-wrap gap-2 py-3">
        <CardTitle>Results by {by}</CardTitle>
        <CardToolbar>
          <ToggleGroup type="single" variant="outline" size="sm" value={by} onValueChange={(v) => (v === 'campaign' || v === 'source' ? switchTo(v) : undefined)} aria-label="Group results by">
            <ToggleGroupItem value="campaign">Campaign</ToggleGroupItem>
            <ToggleGroupItem value="source">Source</ToggleGroupItem>
          </ToggleGroup>
        </CardToolbar>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3 p-0">
        {!page && all && more.isPending ? <Skeleton className="m-5 h-32" /> : null}
        {all && more.isError && !more.data ? (
          <div className="flex items-center gap-3 px-5 pt-4 text-sm" role="alert">
            <span className="text-destructive">Couldn&apos;t load every row.</span>
            <Button size="sm" variant="outline" onClick={() => void more.refetch()}>
              Try again
            </Button>
          </div>
        ) : null}
        {page && page.rows.length === 0 ? (
          <p className="px-5 py-8 text-center text-sm text-muted-foreground" data-testid="breakdown-empty">
            Nothing to break down in this period yet.
          </p>
        ) : null}
        {page && page.rows.length > 0 ? (
          <div className="relative min-w-0 overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{by === 'campaign' ? 'Campaign' : 'Source'}</TableHead>
                  <TableHead className="text-end">People contacted</TableHead>
                  <TableHead className="text-end">Replies</TableHead>
                  <TableHead className="text-end">Meetings</TableHead>
                  <TableHead className="text-end">Wins</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <Rows page={page} />
              </TableBody>
            </Table>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-4">
          {top ? (
            <p className="max-w-3xl text-xs text-muted-foreground" data-testid="breakdown-rule">
              {ruleText(top.rule)}
              {top.anyShared ? ' Rows marked * share some results with another row, so the rows add up to more than the totals.' : ''}
            </p>
          ) : null}
          <div className="flex items-center gap-2">
            {all && page && (page.offset > 0 || page.offset + page.rows.length < page.totalRows) ? (
              <>
                <Button size="sm" variant="outline" disabled={page.offset === 0 || more.isFetching} onClick={() => setOffset(Math.max(0, offset - PAGE_MAX))}>
                  Previous
                </Button>
                <span className="text-xs text-muted-foreground">
                  {page.offset + 1}–{page.offset + page.rows.length} of {page.totalRows}
                </span>
                <Button size="sm" variant="outline" disabled={page.offset + page.rows.length >= page.totalRows || more.isFetching} onClick={() => setOffset(offset + PAGE_MAX)}>
                  Next
                </Button>
              </>
            ) : null}
            {total > 5 ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setAll(!all);
                  setOffset(0);
                }}
              >
                {all ? 'Show top 5' : `Show all ${formatCount(total)}`}
              </Button>
            ) : null}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
