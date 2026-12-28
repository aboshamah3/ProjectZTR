'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { getCoreRowModel, useReactTable, type ColumnDef, type ExpandedState, type RowSelectionState } from '@tanstack/react-table';
import { STAGES, type Stage } from '@ztr/sdk';
import { ChevronDown, ChevronLeft, ChevronRight, Download, EllipsisVertical, Plus, Search, Upload, X } from 'pulsoicon-react';
import { toast } from 'sonner';
import { HubFrame } from '@/components/hub/hub-frame';
import { STAGE_LABELS, StageBadge } from '@/components/hub/stage-chip';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge, BadgeButton } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardFooter, CardHeader, CardTable } from '@/components/ui/card';
import { DataGrid } from '@/components/ui/data-grid';
import { DataGridTable, DataGridTableRowSelect, DataGridTableRowSelectAll } from '@/components/ui/data-grid-table';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { timeAgo } from '@/lib/helpers';
import { cn } from '@/lib/utils';
import { api } from '@/lib/ztr/api';
import { actionKey, useAction } from '@/lib/ztr/query';
import { useSession } from '@/providers/auth-provider';
import { isPermissionError, PERMISSION_TEXT } from '@/lib/ztr/errors';
import { can } from '@/lib/ztr/permissions';
import { ContactDetails, type ContactView } from './contact-details';
import { EraseDialog, HistoryDialog, SuppressDialog } from './contact-dialogs';
import { ContactFormDialog } from './contact-form-dialog';
import {
  activityAt,
  activityLabel,
  EMAIL_STATUS_LABEL,
  exportInput,
  exportLabel,
  filterInput,
  filtersFromParams,
  PAGE_SIZE,
  REFRESH_MS,
  rowName,
  type ContactFilters,
  type ContactRow,
} from './contacts-model';
import { errorMessage, useDebounced } from './format';
import { ImportDialog } from './import-dialog';
import { SourceRunChip, useSourceRunParam } from './source-run-chip';

const SEARCH_DEBOUNCE_MS = 300;
const ANY = '__any';
const ERASE_ROLES = new Set(['owner', 'admin']);

type PeopleExportOutput = { csv: string; filename: string; rows: number; truncated: boolean; maxRows: number };
type Modal = { kind: 'add' | 'import' } | { kind: 'edit' | 'suppress' | 'erase' | 'history'; person: ContactView } | null;

/** Saves `text` as a UTF-8 file (with a byte-order mark, so spreadsheets read non-Latin names right). */
function download(text: string, filename: string) {
  const blob = new Blob(['\uFEFF', text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Below Tailwind's `md` (768 px) a person opens in a full-screen sheet, not inside the table. */
const PHONE_QUERY = '(max-width: 767px)';
/** Below Tailwind's `sm` (640 px) Import and Export move into a menu, so the title keeps one line. */
const NARROW_QUERY = '(max-width: 639px)';

/** Whether the screen matches `query`, following changes. False while the server renders. */
function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const mql = window.matchMedia(query);
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  );
}

/** `?person=<id>`: the row a link opens. */
const personParam = (search: { get(n: string): string | null } | null): string | null => search?.get('person')?.trim() || null;

/**
 * Contacts: one people table. Search by name, company or email; Stage and List filters; pages of
 * 50; checkboxes; one row open at a time (its details load when it opens). Import CSV, Export CSV
 * (the selection, else every match across pages) and Add contact sit beside the title. The URL
 * names the open row (`/contacts?person=<id>`), so a link opens it, also for someone not on the
 * first page. Refreshes every REFRESH_MS, so contacts an assistant adds over MCP appear.
 */
export function ContactsTable() {
  const search = useSearchParams();
  const pathname = usePathname() ?? '/contacts';
  const router = useRouter();
  const { role, roleLoading } = useSession();
  const sourceRun = useSourceRunParam();

  // `?q=` prefills the search (the old `/people?q=` links land here).
  const [text, setText] = useState(() => search?.get('q') ?? '');
  const q = useDebounced(text.trim(), SEARCH_DEBOUNCE_MS);
  const [filters, setFilters] = useState<ContactFilters>(() => filtersFromParams(search));
  const filter = useMemo(() => filterInput(q, filters, sourceRun), [q, filters, sourceRun]);
  const filterKey = JSON.stringify(filter);

  // Cursor of each visited page (page 1 has none), for the current filter only.
  const [pages, setPages] = useState<{ key: string; cursors: (string | undefined)[] }>({ key: filterKey, cursors: [undefined] });
  const cursors = pages.key === filterKey ? pages.cursors : [undefined];
  const pageIndex = cursors.length - 1;
  const cursor = cursors[pageIndex];

  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const [openId, setOpenId] = useState<string | null>(() => personParam(search));
  const [modal, setModal] = useState<Modal>(null);
  const [exporting, setExporting] = useState(false);
  const scrolled = useRef<string | null>(null);
  // On a phone the person opens over the page: a row opened inside the table made the table measure
  // the details too, so its columns jumped and it scrolled sideways.
  const phone = useMediaQuery(PHONE_QUERY);
  const narrow = useMediaQuery(NARROW_QUERY);

  // A search or filter change starts again on page 1 with nothing selected.
  const lastFilter = useRef(filterKey);
  useEffect(() => {
    if (lastFilter.current === filterKey) return;
    lastFilter.current = filterKey;
    setRowSelection({});
  }, [filterKey]);

  // Back/forward, or a link to another person while the page stays mounted.
  const linked = personParam(search);
  useEffect(() => {
    setOpenId(linked);
  }, [linked]);

  const listInput = { ...filter, limit: PAGE_SIZE, ...(cursor !== undefined ? { cursor } : {}) };
  const list = useQuery({
    queryKey: actionKey('people.list', listInput),
    queryFn: () => api.run('people.list', listInput),
    refetchInterval: REFRESH_MS,
    placeholderData: keepPreviousData,
  });
  const lists = useAction('lists.list', {});

  // The linked person when they are not on this page: fetched by id and shown first.
  const pageRows = useMemo<ContactRow[]>(() => list.data?.people ?? [], [list.data]);
  const missing = openId !== null && list.data !== undefined && !pageRows.some((r) => r.id === openId) ? openId : null;
  const pinned = useQuery({
    queryKey: actionKey('people.list', { personIds: [missing], limit: 1 }),
    queryFn: () => api.run('people.list', { personIds: [missing!], limit: 1 }),
    enabled: missing !== null && /^[0-9a-f-]{36}$/i.test(missing),
    refetchInterval: REFRESH_MS,
  });
  const rows = useMemo<ContactRow[]>(() => {
    const extra = missing !== null ? (pinned.data?.people ?? []).filter((r) => r.id === missing) : [];
    return [...extra, ...pageRows];
  }, [missing, pinned.data, pageRows]);

  const setUrlPerson = useCallback(
    (id: string | null) => {
      const next = new URLSearchParams(search?.toString() ?? '');
      if (id) next.set('person', id);
      else next.delete('person');
      const qs = next.toString();
      // Replace, not push: opening rows does not fill the Back history.
      window.history.replaceState(null, '', qs ? `${pathname}?${qs}` : pathname);
    },
    [search, pathname],
  );

  const toggle = useCallback(
    (id: string | null) => {
      setOpenId(id);
      setUrlPerson(id);
    },
    [setUrlPerson],
  );

  // A linked row scrolls into view once.
  useEffect(() => {
    if (!openId || scrolled.current === openId || !rows.some((r) => r.id === openId)) return;
    scrolled.current = openId;
    requestAnimationFrame(() => document.getElementById(`contact-${openId}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  }, [openId, rows]);

  const canErase = role !== null && ERASE_ROLES.has(role);
  // Import and Export need permissions a member does not hold; the server refuses them anyway.
  const canImport = can(role, 'import:run');
  const canExport = can(role, 'export:run');
  const live = useRef({ toggle, canErase, setModal, openId, phone });
  live.current = { toggle, canErase, setModal, openId, phone };

  const details = (personId: string) => (
    <ContactDetails
      personId={personId}
      canErase={canErase}
      onEdit={(p) => setModal({ kind: 'edit', person: p })}
      onSuppress={(p) => setModal({ kind: 'suppress', person: p })}
      onErase={(p) => setModal({ kind: 'erase', person: p })}
      onHistory={(p) => setModal({ kind: 'history', person: p })}
    />
  );

  const columns = useMemo<ColumnDef<ContactRow>[]>(
    () => [
      {
        id: 'select',
        header: () => <DataGridTableRowSelectAll />,
        cell: ({ row }) => <DataGridTableRowSelect row={row} />,
        meta: { skeleton: <Skeleton className="size-4" />, cellClassName: 'w-10' },
        size: 40,
      },
      {
        id: 'name',
        header: 'Name',
        cell: ({ row }) => {
          const r = row.original;
          return (
            <div className="flex min-w-0 flex-col" id={`contact-${r.id}`}>
              {/* Phones: up to two lines, so a name is read whole; wider screens keep one. */}
              <span dir="auto" className="line-clamp-2 font-medium text-mono wrap-anywhere sm:line-clamp-1" title={rowName(r)}>
                {rowName(r)}
              </span>
              {/* Phones: the company under the name (its column is hidden). */}
              {r.company ? (
                <span dir="auto" className="line-clamp-1 text-xs text-muted-foreground sm:hidden">
                  {r.company}
                </span>
              ) : null}
            </div>
          );
        },
        meta: {
          expandedContent: (r: ContactRow) => (
            // `w-0 min-w-full`: the details fill the row but never widen the table, so opening a
            // person does not change any column's width (a long email or history line did).
            <div id={`contact-panel-${r.id}`} role="region" aria-label={`Details of ${rowName(r)}`} className="w-0 min-w-full bg-muted/30">
              <ContactDetails
                personId={r.id}
                canErase={live.current.canErase}
                onEdit={(p) => live.current.setModal({ kind: 'edit', person: p })}
                onSuppress={(p) => live.current.setModal({ kind: 'suppress', person: p })}
                onErase={(p) => live.current.setModal({ kind: 'erase', person: p })}
                onHistory={(p) => live.current.setModal({ kind: 'history', person: p })}
              />
            </div>
          ),
          skeleton: <Skeleton className="h-5 w-40" />,
          // The grid's fixed layout gives every header its `size` as a width and spreads spare width
          // over all columns, so the stage column grew while names were cut. `w-auto!` makes this
          // the one auto-width column: it takes whatever the sized columns leave.
          headerClassName: 'w-auto!',
          cellClassName: 'min-w-0 max-w-64 lg:max-w-80',
        },
        size: 120,
      },
      {
        id: 'company',
        header: 'Company',
        cell: ({ row }) =>
          row.original.company ? (
            <span dir="auto" className="line-clamp-2 [overflow-wrap:anywhere]" title={row.original.company}>
              {row.original.company}
            </span>
          ) : (
            <span className="text-muted-foreground">No company</span>
          ),
        meta: { skeleton: <Skeleton className="h-5 w-28" />, headerClassName: 'hidden sm:table-cell xl:w-64!', cellClassName: 'hidden sm:table-cell max-w-56 xl:max-w-64' },
      },
      {
        id: 'stage',
        header: 'Stage',
        cell: ({ row }) => <StageBadge stage={row.original.stage} />,
        meta: { skeleton: <Skeleton className="h-5 w-20" />, cellClassName: 'w-32' },
        size: 112,
      },
      {
        id: 'activity',
        header: 'Last activity',
        cell: ({ row }) => {
          const at = activityAt(row.original);
          return (
            <div className="flex flex-col">
              <span>{activityLabel(row.original)}</span>
              {/* Below xl, the time joins the activity (the When column is hidden). */}
              {at ? (
                <time dateTime={at} className="text-xs text-muted-foreground xl:hidden">
                  {timeAgo(at)}
                </time>
              ) : null}
            </div>
          );
        },
        meta: { skeleton: <Skeleton className="h-5 w-24" />, headerClassName: 'hidden md:table-cell', cellClassName: 'hidden md:table-cell' },
      },
      {
        id: 'when',
        header: 'When',
        cell: ({ row }) => {
          const at = activityAt(row.original);
          return at ? (
            <time dateTime={at} title={new Date(at).toLocaleString()} className="text-muted-foreground">
              {timeAgo(at)}
            </time>
          ) : (
            <span className="text-muted-foreground">Unknown</span>
          );
        },
        meta: { skeleton: <Skeleton className="h-5 w-20" />, headerClassName: 'hidden xl:table-cell', cellClassName: 'hidden xl:table-cell w-36' },
      },
      {
        id: 'toggle',
        header: () => <span className="sr-only">Details</span>,
        cell: ({ row }) => {
          const r = row.original;
          const { phone: onPhone, openId: current } = live.current;
          const open = onPhone ? current === r.id : row.getIsExpanded();
          return (
            <div className="flex justify-end">
              <Button
                type="button"
                mode="icon"
                variant="ghost"
                size="sm"
                aria-expanded={open}
                aria-haspopup={onPhone ? 'dialog' : undefined}
                aria-controls={open ? `contact-panel-${r.id}` : undefined}
                aria-label={`${open ? 'Hide' : 'Show'} details of ${rowName(r)}`}
                data-testid={`contact-toggle-${r.id}`}
                onClick={() => live.current.toggle(open ? null : r.id)}
              >
                <ChevronDown className={cn('size-4 transition-transform', open && 'rotate-180')} animated={false} aria-hidden />
              </Button>
            </div>
          );
        },
        meta: { skeleton: <Skeleton className="size-6" />, cellClassName: 'w-12 text-end' },
        size: 48,
      },
    ],
    [],
  );

  // On a phone nothing opens inside the table: the person opens in the sheet below.
  const expanded = useMemo<ExpandedState>(() => (openId && !phone ? { [openId]: true } : {}), [openId, phone]);
  const openRow = openId ? rows.find((r) => r.id === openId) : undefined;
  const table = useReactTable({
    columns,
    data: rows,
    getRowId: (r) => r.id,
    state: { rowSelection, expanded },
    enableRowSelection: true,
    onRowSelectionChange: setRowSelection,
    getRowCanExpand: () => true,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    manualFiltering: true,
  });

  const selectedIds = Object.keys(rowSelection).filter((k) => rowSelection[k]);
  const exportText = exporting ? 'Exporting…' : exportLabel(selectedIds.length);
  const nextCursor = list.data?.nextCursor ?? null;
  const anyFilter = filters.stage !== undefined || filters.listId !== undefined || filters.emailStatus !== undefined;

  async function onExport() {
    setExporting(true);
    try {
      const out = (await api.runDynamic('people.export', exportInput(selectedIds, filter))) as PeopleExportOutput;
      download(out.csv, out.filename);
      if (out.truncated) {
        toast.warning(`Exported the first ${out.maxRows.toLocaleString()} contacts. Narrow the search or filters to export the rest.`);
      } else {
        toast.success(out.rows === 1 ? 'Exported 1 contact' : `Exported ${out.rows.toLocaleString()} contacts`);
      }
    } catch (e) {
      toast.error(errorMessage(e, 'Could not export the contacts'));
    } finally {
      setExporting(false);
    }
  }

  const setFilter = <K extends keyof ContactFilters>(k: K, v: ContactFilters[K] | undefined) =>
    setFilters((prev) => {
      const next = { ...prev };
      if (v === undefined) delete next[k];
      else next[k] = v;
      return next;
    });

  const clearEmailStatus = () => {
    setFilter('emailStatus', undefined);
    const next = new URLSearchParams(search?.toString() ?? '');
    next.delete('emailStatus');
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  const emptyMessage =
    q !== '' || anyFilter
      ? 'No contacts match this search and these filters.'
      : sourceRun
        ? 'No one from this search is in Contacts.'
        : 'No contacts yet. Add one or import a CSV file.';

  return (
    <HubFrame
      title="Contacts"
      primaryAction={
        narrow ? (
          <>
            <Button className="h-11" onClick={() => setModal({ kind: 'add' })}>
              <Plus /> Add contact
            </Button>
            {roleLoading ? (
              <Skeleton className="size-11" data-testid="role-loading" />
            ) : canImport || canExport ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" mode="icon" className="size-11" aria-label="More">
                    <EllipsisVertical animated={false} aria-hidden />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {canImport ? (
                    <DropdownMenuItem className="min-h-11" onSelect={() => setModal({ kind: 'import' })}>
                      <Upload animated={false} aria-hidden /> Import CSV
                    </DropdownMenuItem>
                  ) : null}
                  {canExport ? (
                    <DropdownMenuItem className="min-h-11" disabled={exporting || list.isPending} onSelect={() => void onExport()}>
                      <Download animated={false} aria-hidden /> {exportText}
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </>
        ) : (
          <>
            {roleLoading ? (
              <>
                <Skeleton className="h-8.5 w-28" data-testid="role-loading" />
                <Skeleton className="h-8.5 w-28" />
              </>
            ) : null}
            {canImport ? (
              <Button variant="outline" onClick={() => setModal({ kind: 'import' })}>
                <Upload /> Import CSV
              </Button>
            ) : null}
            {canExport ? (
              <Button
                variant="outline"
                disabled={exporting || list.isPending}
                onClick={() => void onExport()}
                title={selectedIds.length > 0 ? undefined : 'Every contact that matches the search and filters, on every page'}
                data-testid="export-csv"
              >
                <Download /> {exportText}
              </Button>
            ) : null}
            <Button onClick={() => setModal({ kind: 'add' })}>
              <Plus /> Add contact
            </Button>
          </>
        )
      }
    >
      <DataGrid
        table={table}
        recordCount={rows.length}
        isLoading={list.isPending || roleLoading}
        loadingMode="skeleton"
        emptyMessage={emptyMessage}
        tableLayout={{ headerBackground: true, rowBorder: true }}
        tableClassNames={{ edgeCell: 'px-5' }}
      >
        <Card>
          <CardHeader className="flex-wrap gap-3 py-5">
            <div className="relative w-full md:w-80">
              <Search className="absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" animated={false} aria-hidden />
              <Input
                aria-label="Search contacts"
                placeholder="Search by name, company or email"
                value={text}
                dir="auto"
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
            <div className="flex w-full flex-wrap items-center gap-3 md:w-auto">
              <Select value={filters.stage ?? ANY} onValueChange={(v) => setFilter('stage', v === ANY ? undefined : (v as Stage))}>
                <SelectTrigger className="w-full sm:w-44" aria-label="Stage">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ANY}>All stages</SelectItem>
                  {STAGES.map((s) => (
                    <SelectItem key={s} value={s}>
                      {STAGE_LABELS[s]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={filters.listId ?? ANY} onValueChange={(v) => setFilter('listId', v === ANY ? undefined : v)}>
                <SelectTrigger className="w-full sm:w-48" aria-label="List">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ANY}>All lists</SelectItem>
                  {(lists.data?.lists ?? []).map((l) => (
                    <SelectItem key={l.id} value={l.id}>
                      {l.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {filters.emailStatus ? (
                <Badge variant="primary" appearance="light" size="md" data-testid="email-status-chip">
                  Email: {EMAIL_STATUS_LABEL[filters.emailStatus]}
                  <BadgeButton asChild>
                    <button type="button" aria-label="Remove the email filter" onClick={clearEmailStatus}>
                      <X animated={false} />
                    </button>
                  </BadgeButton>
                </Badge>
              ) : null}
              <SourceRunChip />
            </div>
          </CardHeader>

          {/* A failed refresh keeps the contacts already shown; the next one comes by itself. */}
          {list.isError && (list.data === undefined || isPermissionError(list.error)) ? (
            <div className="px-5 pb-5">
              <Alert variant="destructive" appearance="light">
                <AlertTitle>{isPermissionError(list.error) ? PERMISSION_TEXT : "Couldn't load your contacts."}</AlertTitle>
                <AlertDescription>
                  <Button size="sm" variant="outline" onClick={() => void list.refetch()}>
                    Try again
                  </Button>
                </AlertDescription>
              </Alert>
            </div>
          ) : (
            <CardTable>
              {/* Only the table scrolls sideways on a narrow screen, never the page. */}
              <div className="overflow-x-auto">
                <DataGridTable />
              </div>
            </CardTable>
          )}

          <CardFooter className="flex-wrap justify-end gap-2">
            <span className="me-auto text-sm text-muted-foreground" aria-live="polite">
              {selectedIds.length > 0 ? (
                <>
                  {selectedIds.length} selected ·{' '}
                  <button type="button" className="text-primary-accent hover:underline" onClick={() => setRowSelection({})}>
                    Clear selection
                  </button>
                </>
              ) : (
                `Page ${pageIndex + 1}`
              )}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={pageIndex === 0 || list.isFetching}
              onClick={() => setPages({ key: filterKey, cursors: cursors.slice(0, -1) })}
            >
              <ChevronLeft /> Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={nextCursor === null || list.isFetching}
              onClick={() => nextCursor !== null && setPages({ key: filterKey, cursors: [...cursors, nextCursor] })}
            >
              Next <ChevronRight />
            </Button>
          </CardFooter>
        </Card>
      </DataGrid>

      {phone ? (
        <Sheet open={openId !== null} onOpenChange={(o) => (o ? null : toggle(null))}>
          <SheetContent
            side="right"
            className="inset-0 h-dvh w-full max-w-none gap-0 p-0 sm:max-w-none"
            data-testid="contact-sheet"
          >
            <SheetHeader className="shrink-0 border-b px-5 py-4 pe-12 text-start">
              <SheetTitle dir="auto" className="line-clamp-2 wrap-anywhere">
                {openRow ? rowName(openRow) : 'Contact'}
              </SheetTitle>
              <SheetDescription className={openRow?.company ? undefined : 'sr-only'} dir="auto">
                {openRow?.company || 'Contact details'}
              </SheetDescription>
            </SheetHeader>
            {openId ? (
              <div id={`contact-panel-${openId}`} className="min-h-0 flex-1 overflow-y-auto">
                {details(openId)}
              </div>
            ) : null}
          </SheetContent>
        </Sheet>
      ) : null}

      <ImportDialog open={modal?.kind === 'import'} onOpenChange={(o) => (o ? null : setModal(null))} />
      <ContactFormDialog
        open={modal?.kind === 'add' || modal?.kind === 'edit'}
        onOpenChange={(o) => (o ? null : setModal(null))}
        person={modal?.kind === 'edit' ? modal.person : null}
        onSaved={(id) => toggle(id)}
      />
      {modal?.kind === 'suppress' && <SuppressDialog open onOpenChange={(o) => (o ? null : setModal(null))} person={modal.person} />}
      {modal?.kind === 'erase' && (
        <EraseDialog open onOpenChange={(o) => (o ? null : setModal(null))} person={modal.person} onErased={() => toggle(null)} />
      )}
      {modal?.kind === 'history' && <HistoryDialog open onOpenChange={(o) => (o ? null : setModal(null))} person={modal.person} />}
    </HubFrame>
  );
}
