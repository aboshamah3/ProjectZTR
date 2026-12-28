'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ToolCategory } from '@ztr/sdk';
import { LayoutGrid, UserStar } from 'pulsoicon-react';
import { cn } from '@/lib/utils';
import type { Catalog, Selection } from './catalog';
import { categoryIcon } from './category-icon';

/** One line of chips that scrolls sideways: the chosen chip comes into view, a fade says there is more. */
function ChipRow({ label, activeId, children }: { label: string; activeId: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [more, setMore] = useState({ start: false, end: false });

  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const start = el.scrollLeft > 4;
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setMore((m) => (m.start === start && m.end === end ? m : { start, end }));
  }, []);

  useEffect(() => {
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [measure]);

  // Sideways only: scrollIntoView would also move the page.
  useEffect(() => {
    const el = ref.current;
    const chip = el?.querySelector<HTMLElement>('[aria-current="page"], [data-inside="true"]');
    if (!el || !chip) return;
    const left = chip.offsetLeft - (el.clientWidth - chip.offsetWidth) / 2;
    if (typeof el.scrollTo === 'function') el.scrollTo({ left, behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    measure();
  }, [activeId, measure]);

  return (
    <div className="relative">
      <div ref={ref} role="group" aria-label={label} onScroll={measure} className="relative flex gap-2 overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {children}
      </div>
      <span aria-hidden className={cn('pointer-events-none absolute inset-y-0 start-0 w-10 bg-linear-to-r from-background to-transparent transition-opacity rtl:bg-linear-to-l', more.start ? 'opacity-100' : 'opacity-0')} />
      <span aria-hidden className={cn('pointer-events-none absolute inset-y-0 end-0 w-10 bg-linear-to-l from-background to-transparent transition-opacity rtl:bg-linear-to-r', more.end ? 'opacity-100' : 'opacity-0')} />
    </div>
  );
}

function Chip({
  active,
  inside = false,
  small = false,
  onClick,
  testId,
  children,
}: {
  active: boolean;
  /** One of its groups is chosen. */
  inside?: boolean;
  small?: boolean;
  onClick: () => void;
  testId: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      data-inside={inside || undefined}
      data-testid={testId}
      className={cn(
        'inline-flex h-10 shrink-0 cursor-pointer items-center gap-2 rounded-full border text-sm whitespace-nowrap transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
        small ? 'px-3.5' : 'px-4',
        active
          ? small
            ? 'border-primary/40 bg-primary/10 font-medium text-primary'
            : 'border-primary bg-primary font-medium text-primary-foreground'
          : inside
            ? 'border-primary/40 bg-primary/10 font-medium text-primary'
            : 'border-border bg-background text-secondary-foreground',
      )}
    >
      {children}
    </button>
  );
}

/**
 * The directory's navigation below the desktop width: every category one tap away in a line that
 * scrolls sideways and, once one is chosen, its groups in a second line. It stays under the header
 * while the tools scroll. Tapping the category again leaves its group.
 */
export function CategoryChips({
  catalog,
  selection,
  searching,
  onSelect,
}: {
  catalog: Catalog;
  selection: Selection;
  searching: boolean;
  onSelect: (s: Selection) => void;
}) {
  const current: ToolCategory | null = !searching && (selection.kind === 'category' || selection.kind === 'group') ? selection.category : null;
  const group = !searching && selection.kind === 'group' ? selection.group : null;
  const category = catalog.categories.find((c) => c.id === current);
  const is = (kind: 'all' | 'mine') => !searching && selection.kind === kind;
  return (
    <nav aria-label="Tool categories" className="flex flex-col gap-1.5" data-testid="tools-chips">
      <ChipRow label="Categories" activeId={searching ? 'search' : (current ?? selection.kind)}>
        <Chip active={is('all')} onClick={() => onSelect({ kind: 'all' })} testId="chip-all">
          <LayoutGrid className="size-4" animated={false} aria-hidden />
          All
        </Chip>
        <Chip active={is('mine')} onClick={() => onSelect({ kind: 'mine' })} testId="chip-mine">
          <UserStar className="size-4" animated={false} aria-hidden />
          My tools
        </Chip>
        {catalog.categories.map((c) => {
          const Icon = categoryIcon(c.id);
          return (
            <Chip
              key={c.id}
              active={current === c.id && group === null}
              inside={current === c.id && group !== null}
              onClick={() => onSelect({ kind: 'category', category: c.id })}
              testId={`chip-category-${c.id}`}
            >
              <Icon className="size-4" animated={false} aria-hidden />
              {c.label}
            </Chip>
          );
        })}
      </ChipRow>
      {category && category.groups.length > 1 ? (
        <ChipRow key={category.id} label={`${category.label}: tools`} activeId={group ?? ''}>
          {category.groups.map((g) => (
            <Chip
              key={g.id}
              small
              active={group === g.id}
              onClick={() => onSelect(group === g.id ? { kind: 'category', category: category.id } : { kind: 'group', category: category.id, group: g.id })}
              testId={`chip-group-${g.id}`}
            >
              {g.label}
            </Chip>
          ))}
        </ChipRow>
      ) : null}
    </nav>
  );
}
