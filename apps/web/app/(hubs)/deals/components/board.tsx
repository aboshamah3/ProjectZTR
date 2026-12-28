'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  pointerWithin,
  rectIntersection,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type Announcements,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
  type KeyboardCoordinateGetter,
} from '@dnd-kit/core';
import { GripVertical } from 'pulsoicon-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { DealCard, dealHeading } from './deal-card';
import { STAGE_TOP_LINE, StageDot, stageTone, type StageTone } from './stage-tone';
import { shownCount, shownDeals, useDealPages, useDealWritesContext, type Deal, type DealFilter, type Stage } from './deals-data';

/**
 * All six stages in one row (190 px minimum per column, 20 px between them). Only this box
 * scrolls sideways when the columns cannot fit; the page body never does.
 */
const BOARD_GRID = 'grid grid-cols-[repeat(6,minmax(190px,1fr))] gap-5';
/** Fit more or fewer stages: the same minimum per column, whatever the number of stages. */
const gridStyle = (n: number) => (n === 6 ? undefined : { gridTemplateColumns: `repeat(${Math.max(n, 1)}, minmax(190px, 1fr))` });

export interface BoardProps {
  stages: Stage[];
  filter: DealFilter;
  /** Per stage, the number of matching deals (database count); absent while it loads. */
  counts: Map<string, number> | undefined;
  /** Deals per company over everything loaded, so a card shows its title when it tells deals apart. */
  companyCounts: Map<string, number>;
  onDealsLoaded: (stageId: string, deals: Deal[]) => void;
  expandedId: string | null;
  onExpand: (id: string | null) => void;
  onDetails: (deal: Deal) => void;
  now?: number;
}

/** A stage's header and its cards, loaded a page at a time. */
function Column({
  stage,
  filter,
  count,
  companyCounts,
  onDealsLoaded,
  expandedId,
  onExpand,
  onDetails,
  now,
  tone,
}: Omit<BoardProps, 'stages' | 'counts'> & { stage: Stage; count: number | undefined; tone: StageTone }) {
  const pages = useDealPages({ ...filter, stageId: stage.id });
  const writes = useDealWritesContext();
  const loaded = pages.deals;
  // Report what this column loaded (for the company counts) after render, not during it.
  useReport(stage.id, loaded, onDealsLoaded);
  const deals = useMemo(() => shownDeals(stage.id, loaded, writes), [stage.id, loaded, writes]);
  const shown = count === undefined ? undefined : shownCount(stage.id, count, writes);
  const { setNodeRef, isOver, active } = useDroppable({ id: stage.id, data: { stage }, disabled: !writes.canEdit });
  const dragging = active !== null;
  const headingId = `stage-${stage.id}`;
  return (
    <section
      ref={setNodeRef}
      className={cn(
        'flex min-w-0 flex-col gap-3 rounded-lg border-t-3 bg-muted/40 p-3 ring-inset transition-[background-color,box-shadow]',
        STAGE_TOP_LINE[tone],
        dragging && 'ring-1 ring-border',
        isOver && 'bg-primary/5 ring-2 ring-primary/60',
      )}
      aria-labelledby={headingId}
      data-testid="board-column"
      data-over={isOver || undefined}
    >
      <header className="flex min-w-0 items-center justify-between gap-2" data-testid="column-header">
        <h2 id={headingId} className="flex min-w-0 items-center gap-2 text-sm font-semibold text-mono" data-tone={tone}>
          <StageDot tone={tone} />
          <span className="truncate">{stage.name}</span>
        </h2>
        {shown === undefined ? (
          <Skeleton className="h-5 w-6" data-testid="column-count-loading" />
        ) : (
          <Badge variant="secondary" size="sm" data-testid="column-count" aria-label={`${shown} ${shown === 1 ? 'deal' : 'deals'}`}>
            {shown}
          </Badge>
        )}
      </header>
      {pages.isPending ? (
        <div className="flex flex-col gap-3" data-testid="column-loading">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : pages.isError && loaded.length === 0 ? (
        <div className="flex flex-col items-start gap-2 text-sm" role="alert">
          <span className="text-destructive">Couldn&apos;t load these deals.</span>
          <Button variant="outline" size="sm" onClick={() => void pages.refetch()}>
            Try again
          </Button>
        </div>
      ) : deals.length === 0 ? (
        <p className={cn('px-1 py-4 text-center text-xs text-muted-foreground', dragging && 'rounded-md border border-dashed border-border')}>
          {isOver ? 'Drop here' : 'No deals'}
        </p>
      ) : (
        <ul className="flex min-w-0 flex-col gap-3" aria-label={`${stage.name} deals`}>
          {deals.map((d) => (
            <DraggableDeal key={d.id} deal={d} canDrag={writes.canEdit}>
              {(handle) => (
                <DealCard
                  deal={d}
                  sameCompanyDeals={d.organizationId ? (companyCounts.get(d.organizationId) ?? 1) : 0}
                  stageName={stage.name}
                  expanded={expandedId === d.id}
                  onExpandedChange={(open) => onExpand(open ? d.id : null)}
                  onDetails={() => onDetails(d)}
                  dragHandle={handle}
                  now={now}
                />
              )}
            </DraggableDeal>
          ))}
        </ul>
      )}
      {pages.hasNextPage ? (
        <Button variant="ghost" size="sm" disabled={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
          {pages.isFetchingNextPage ? 'Loading…' : 'Show more'}
        </Button>
      ) : null}
    </section>
  );
}

function useReport(stageId: string, deals: Deal[], onDealsLoaded: (stageId: string, deals: Deal[]) => void) {
  useEffect(() => onDealsLoaded(stageId, deals), [stageId, deals, onDealsLoaded]);
}

/**
 * One card in its column. For a person who may edit deals it carries a grip (the drag handle, also
 * the keyboard handle: Space picks it up, arrows pick a column, Space drops, Escape cancels); the
 * card stays in place, dimmed, while a lifted copy follows the pointer.
 */
function DraggableDeal({ deal, canDrag, children }: { deal: Deal; canDrag: boolean; children: (handle: React.ReactNode) => React.ReactNode }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({ id: deal.id, data: { deal }, disabled: !canDrag });
  const handle = canDrag ? (
    <button
      type="button"
      ref={setActivatorNodeRef}
      {...attributes}
      {...listeners}
      aria-label={`Move ${dealHeading(deal)}`}
      aria-roledescription="draggable deal"
      data-testid="deal-drag-handle"
      className="-ms-1 mt-0.5 flex h-6 w-4 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30 active:cursor-grabbing"
    >
      <GripVertical className="size-4" animated={false} aria-hidden />
    </button>
  ) : null;
  return (
    <li ref={setNodeRef} className={cn('min-w-0 transition-opacity', isDragging && 'opacity-40')} data-testid="board-deal">
      {children(handle)}
    </li>
  );
}

/** Pointer first (the column under the pointer), else the column the card overlaps most. */
const collision: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  return hits.length > 0 ? hits : rectIntersection(args);
};

/** Keyboard dragging: Left and Right jump a whole column (not 25 px), Up and Down are not needed. */
const columnJump: KeyboardCoordinateGetter = (event, { context, currentCoordinates }) => {
  if (event.code !== 'ArrowRight' && event.code !== 'ArrowLeft') return undefined;
  event.preventDefault();
  const rect = context.collisionRect;
  if (!rect) return undefined;
  const centre = rect.left + rect.width / 2;
  const cols = Array.from(context.droppableRects.values()).sort((a, b) => a.left - b.left);
  const target =
    event.code === 'ArrowRight' ? cols.find((c) => c.left > centre) : [...cols].reverse().find((c) => c.left + c.width < centre);
  if (!target) return currentCoordinates;
  return { x: currentCoordinates.x + (target.left + target.width / 2 - centre), y: currentCoordinates.y };
};

/**
 * The board: one column per stage, in the pipeline's order, each with one count (zero included)
 * from the database. A card expands in its column; "Details" opens the modal. An owner or admin
 * drags a card by its grip to another column (mouse, touch or keyboard): the move shows at once,
 * goes through `deals.move`, and goes back with a toast if it fails. A member sees no grip.
 */
export function Board({ stages, counts, ...rest }: BoardProps) {
  const writes = useDealWritesContext();
  const [active, setActive] = useState<Deal | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: columnJump }),
  );
  const stageName = useCallback((id: string | number | undefined) => stages.find((s) => s.id === id)?.name ?? 'no column', [stages]);
  const announcements: Announcements = useMemo(
    () => ({
      onDragStart: ({ active: a }) => `Picked up ${dealHeading((a.data.current as { deal: Deal }).deal)}.`,
      onDragOver: ({ active: a, over }) => `${dealHeading((a.data.current as { deal: Deal }).deal)} is over ${stageName(over?.id)}.`,
      onDragEnd: ({ active: a, over }) =>
        over ? `${dealHeading((a.data.current as { deal: Deal }).deal)} moved to ${stageName(over.id)}.` : 'Move cancelled.',
      onDragCancel: () => 'Move cancelled.',
    }),
    [stageName],
  );
  const onDragStart = (e: DragStartEvent) => setActive((e.active.data.current as { deal: Deal } | undefined)?.deal ?? null);
  const onDragEnd = (e: DragEndEvent) => {
    setActive(null);
    const deal = (e.active.data.current as { deal: Deal } | undefined)?.deal;
    const to = e.over?.id;
    if (deal && typeof to === 'string' && to !== deal.stageId) writes.move(deal, to);
  };
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collision}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragCancel={() => setActive(null)}
      accessibility={{
        announcements,
        screenReaderInstructions: {
          draggable: 'To move a deal, press Space or Enter on its grip, use the Left and Right arrow keys to pick a stage, then press Space or Enter to drop it, or Escape to cancel.',
        },
      }}
    >
      {/* `relative`: the cards' screen-reader-only text is absolutely positioned; without a positioned
          scroll box it escapes the clip and widens the page body on narrow screens. */}
      <div className="relative min-w-0 overflow-x-auto pb-2" data-testid="board-viewport">
        <div className={cn(BOARD_GRID, 'min-w-0')} style={gridStyle(stages.length)} data-testid="board">
          {stages.map((stage) => (
            <Column key={stage.id} stage={stage} tone={stageTone(stage, stages)} count={counts ? (counts.get(stage.id) ?? 0) : undefined} {...rest} />
          ))}
        </div>
      </div>
      <DragOverlay dropAnimation={null}>
        {active ? (
          <div className="rotate-2 cursor-grabbing rounded-lg shadow-lg ring-1 ring-primary/30" data-testid="deal-drag-overlay">
            <DealCard
              deal={active}
              sameCompanyDeals={0}
              stageName={null}
              expanded={false}
              onExpandedChange={() => undefined}
              onDetails={() => undefined}
              dragHandle={
                <span className="-ms-1 mt-0.5 flex h-6 w-4 shrink-0 items-center justify-center text-muted-foreground">
                  <GripVertical className="size-4" animated={false} aria-hidden />
                </span>
              }
              now={rest.now}
            />
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}

/** The board's shape while the stages load. */
export function BoardSkeleton() {
  return (
    <div className="relative min-w-0 overflow-x-auto pb-2">
      <div className={BOARD_GRID} data-testid="board-skeleton">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-64 min-w-0" />
        ))}
      </div>
    </div>
  );
}
