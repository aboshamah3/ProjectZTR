'use client';

import { useMemo, useRef } from 'react';
import Link from 'next/link';
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import { Button } from '@/components/ui/button';
import { Card, CardFooter, CardTable } from '@/components/ui/card';
import { DataGrid } from '@/components/ui/data-grid';
import { DataGridTable } from '@/components/ui/data-grid-table';
import { cn } from '@/lib/utils';
import { DealRowMenu } from './deal-actions';
import { dealHeading, dealValue, distinguishingTitle, timeInStage } from './deal-card';
import { contactHref, shownDeals, useDealPages, useDealWritesContext, type Deal, type DealFilter, type Stage } from './deals-data';
import { StageMenu } from './stage-menu';

/**
 * The List view: the same deals, values and stages as the board, newest first, in the project's
 * DataGrid. A row's name opens the deal's modal; the contact opens in Contacts. For an owner or
 * admin the stage badge is a one-click menu that moves the deal, and a three-dots menu opens, edits,
 * wins, loses or deletes it; a member sees plain text.
 */
export function DealsList({
  stages,
  filter,
  total,
  onDetails,
  now = Date.now(),
}: {
  stages: Stage[];
  filter: DealFilter;
  /** Every matching deal (database count); undefined while it loads. */
  total: number | undefined;
  onDetails: (deal: Deal) => void;
  now?: number;
}) {
  const pages = useDealPages(filter);
  const writes = useDealWritesContext();
  const deals = useMemo(() => shownDeals(undefined, pages.deals, writes), [pages.deals, writes]);
  const stageById = useMemo(() => new Map(stages.map((s) => [s.id, s])), [stages]);
  const companyCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const d of deals) if (d.organizationId) m.set(d.organizationId, (m.get(d.organizationId) ?? 0) + 1);
    return m;
  }, [deals]);

  // Columns stay the same object for the page's life (a new cell renderer would remount every cell
  // and the focused row button would lose focus); what changes is read through this ref.
  const live = useRef({ stages, stageById, companyCounts, onDetails, now, writes });
  live.current = { stages, stageById, companyCounts, onDetails, now, writes };
  const columns = useMemo<ColumnDef<Deal>[]>(
    () => [
      {
        id: 'deal',
        header: 'Deal',
        cell: ({ row }) => {
          const d = row.original;
          const title = distinguishingTitle(d, d.organizationId ? (live.current.companyCounts.get(d.organizationId) ?? 1) : 0);
          return (
            <div className="flex min-w-0 flex-col">
              <button
                type="button"
                className="line-clamp-2 text-start font-medium text-mono wrap-anywhere hover:text-primary-accent focus-visible:outline-none focus-visible:underline md:line-clamp-1"
                dir="auto"
                onClick={() => live.current.onDetails(d)}
                aria-haspopup="dialog"
              >
                {dealHeading(d)}
              </button>
              {title ? (
                <span className="truncate text-xs text-secondary-foreground" dir="auto">
                  {title}
                </span>
              ) : null}
              <span className="truncate text-xs text-muted-foreground lg:hidden" dir="auto">
                <ContactName deal={d} />
              </span>
              {/* Phones: the value under the name (its column is hidden). */}
              <span
                className={cn('truncate text-xs sm:hidden', d.valueCents == null ? 'text-muted-foreground' : 'font-medium text-mono')}
                data-testid="deal-list-value-inline"
              >
                {dealValue(d)}
              </span>
            </div>
          );
        },
        // The one auto-width column: the grid's fixed layout gives every other header its `size`
        // (default 150) and this one takes the rest, so the title is not cut while Stage has room.
        meta: { headerClassName: 'w-auto!', cellClassName: 'min-w-0 sm:min-w-44 max-w-72 max-sm:pe-1' },
      },
      {
        id: 'contact',
        header: 'Contact',
        cell: ({ row }) => (
          <span className="block truncate" dir="auto">
            <ContactName deal={row.original} />
          </span>
        ),
        // Below lg the contact stands under the deal's name: with a column of its own there, no name fitted.
        meta: { headerClassName: 'hidden lg:table-cell', cellClassName: 'hidden lg:table-cell max-w-56' },
      },
      {
        id: 'stage',
        header: 'Stage',
        cell: ({ row }) => {
          const d = row.original;
          const { stages: all, writes: w } = live.current;
          return <StageMenu stages={all} stageId={d.stageId} canEdit={w.canEdit} dealName={dealHeading(d)} onChange={(to) => w.move(d, to)} />;
        },
        // Wide enough for the longest default stage ("Meeting booked") and its chevron on one line; no
        // wider than that on a phone, where the deal's name needs the room.
        meta: { headerClassName: 'max-sm:w-38! max-sm:px-2', cellClassName: 'w-44 whitespace-nowrap max-sm:px-2' },
        size: 176,
      },
      {
        id: 'value',
        header: 'Value',
        cell: ({ row }) => (
          <span className={cn('whitespace-nowrap', row.original.valueCents == null ? 'text-muted-foreground' : 'font-medium text-mono')}>
            {dealValue(row.original)}
          </span>
        ),
        meta: { headerClassName: 'hidden text-end sm:table-cell max-lg:w-32!', cellClassName: 'hidden w-36 text-end sm:table-cell' },
      },
      {
        id: 'time',
        header: 'In stage',
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-secondary-foreground">{timeInStage(row.original.updatedAt, live.current.now).long}</span>
        ),
        meta: { headerClassName: 'hidden sm:table-cell max-lg:w-28!', cellClassName: 'hidden sm:table-cell w-32' },
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">Actions</span>,
        cell: ({ row }) => {
          const d = row.original;
          const { stages: all, onDetails: open } = live.current;
          return <DealRowMenu deal={d} name={dealHeading(d)} stages={all} onOpen={() => open(d)} />;
        },
        meta: { cellClassName: 'w-12 text-end' },
        size: 48,
      },
    ],
    [],
  );

  const table = useReactTable({
    columns,
    data: deals,
    getRowId: (d) => d.id,
    getCoreRowModel: getCoreRowModel(),
  });

  if (pages.isError && deals.length === 0) {
    return (
      <div className="flex items-center gap-3 text-sm" role="alert" data-testid="deals-list">
        <span className="text-destructive">Couldn&apos;t load the deals.</span>
        <Button variant="outline" size="sm" onClick={() => void pages.refetch()}>
          Try again
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3" data-testid="deals-list">
      <DataGrid
        table={table}
        recordCount={total !== undefined ? Math.max(0, total - writes.deleted.size) : deals.length}
        isLoading={pages.isPending}
        loadingMode="skeleton"
        emptyMessage={filter.q ? 'No deals match this search.' : 'No deals yet. Your assistant creates one when a conversation can become a sale.'}
        tableLayout={{ headerBackground: true, rowBorder: true }}
        tableClassNames={{ edgeCell: 'px-5' }}
      >
        <Card>
          <CardTable>
            {/* Only the table scrolls sideways on a narrow screen, never the page. */}
            <div className="overflow-x-auto">
              <DataGridTable />
            </div>
          </CardTable>
          {deals.length > 0 ? (
            <CardFooter className="flex flex-wrap items-center justify-between gap-3 text-sm text-secondary-foreground">
              <span data-testid="list-shown">
                Showing {deals.length}
                {total !== undefined ? ` of ${Math.max(deals.length, total - writes.deleted.size)}` : ''} {total === 1 ? 'deal' : 'deals'}
              </span>
              {pages.hasNextPage ? (
                <Button variant="outline" size="sm" disabled={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
                  {pages.isFetchingNextPage ? 'Loading…' : 'Show more'}
                </Button>
              ) : null}
            </CardFooter>
          ) : null}
        </Card>
      </DataGrid>
    </div>
  );
}

/** The contact as a link to their details in Contacts, or "No contact". */
function ContactName({ deal }: { deal: Deal }) {
  if (!deal.personId) return <span className="text-muted-foreground">No contact</span>;
  return (
    <Link
      href={contactHref(deal.personId)}
      className="text-secondary-foreground hover:text-primary hover:underline focus-visible:underline focus-visible:outline-none"
      data-testid="deal-contact-link"
    >
      {deal.personName ?? 'Unnamed contact'}
    </Link>
  );
}
