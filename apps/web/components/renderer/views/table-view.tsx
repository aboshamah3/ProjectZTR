'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import { toast } from 'sonner';
import { ContentLoader } from '@/components/common/content-loader';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DataGrid, DataGridContainer } from '@/components/ui/data-grid';
import { DataGridTable } from '@/components/ui/data-grid-table';
import { api } from '@/lib/ztr/api';
import {
  errorCode,
  newIdempotencyKey,
  resolveArgs,
  rowsOf,
  useActionDescriptions,
  usePanelSource,
  type PanelContext,
  type Row,
  type TableView as TableViewSpec,
} from '../context';
import { FormattedValue, PanelError } from '../format';

export type RowAction = NonNullable<TableViewSpec['rowActions']>[number];

/**
 * One row action. Runs directly only when the action's effects are exactly `read`; anything
 * else (or an action the client cannot describe) asks first, showing title and effects.
 */
export function RowActionButton({ action, row, context }: { action: RowAction; row: Row; context: PanelContext }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const { data: descriptions } = useActionDescriptions();
  const description = descriptions?.find((d) => d.id === action.action);
  const effects = description?.effects ?? [];
  const readOnly = effects.length > 0 && effects.every((e) => e === 'read');

  const run = useMutation({
    mutationFn: () =>
      api.runDynamic(action.action, resolveArgs(action.args, context, row), {
        idempotencyKey: newIdempotencyKey(),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['action'] }),
    onError: (e) => toast.error(`${description?.title ?? action.label} failed (${errorCode(e)})`),
  });

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={run.isPending}
        onClick={() => (readOnly ? run.mutate() : setOpen(true))}
      >
        {action.label}
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{description?.title ?? action.action}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="flex flex-wrap items-center gap-1.5">
                <span>Effects:</span>
                {effects.length > 0 ? (
                  effects.map((e) => (
                    <Badge key={e} variant={e === 'read' ? 'secondary' : 'warning'} appearance="light">
                      {e}
                    </Badge>
                  ))
                ) : (
                  <Badge variant="warning" appearance="light">
                    unknown
                  </Badge>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => run.mutate()}>Confirm</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** `TableView`: rows from `source.action`, cells as text in their column format, row actions. */
export function TableView({ view, context }: { view: TableViewSpec; context: PanelContext }) {
  const query = usePanelSource(view.source, context);
  const rows = useMemo(() => rowsOf(query.data), [query.data]);

  const columns = useMemo<ColumnDef<Row>[]>(() => {
    const cols: ColumnDef<Row>[] = view.columns.map((c, i) => ({
      id: `c${i}`,
      header: c.label,
      accessorFn: (r) => (Object.prototype.hasOwnProperty.call(r, c.key) ? r[c.key] : undefined),
      cell: ({ getValue }) => <FormattedValue value={getValue()} format={c.format} />,
    }));
    const rowActions = view.rowActions ?? [];
    if (rowActions.length > 0) {
      cols.push({
        id: 'row-actions',
        header: '',
        cell: ({ row }) => (
          <div className="flex justify-end gap-1.5">
            {rowActions.map((a, i) => (
              <RowActionButton key={i} action={a} row={row.original} context={context} />
            ))}
          </div>
        ),
      });
    }
    return cols;
  }, [view.columns, view.rowActions, context]);

  const table = useReactTable({
    data: rows,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (r, i) => (typeof r.id === 'string' || typeof r.id === 'number' ? `${String(r.id)}:${i}` : String(i)),
  });

  if (query.isPending) return <ContentLoader className="py-6" />;
  if (query.isError) return <PanelError error={query.error} />;

  return (
    // Columns as wide as what they hold: equal ones let a long address run over the next column.
    <DataGrid table={table} recordCount={rows.length} emptyMessage="Nothing here yet" tableLayout={{ width: 'auto' }}>
      <DataGridContainer className="overflow-x-auto">
        <DataGridTable />
      </DataGridContainer>
    </DataGrid>
  );
}
