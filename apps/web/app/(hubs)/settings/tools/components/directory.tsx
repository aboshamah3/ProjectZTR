'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import type { ToolCategory } from '@ztr/sdk';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { ChevronDown, ChevronRight, LayoutGrid, Search, UserStar, X } from 'pulsoicon-react';
import { PanelError } from '@/components/renderer/format';
import { useAction } from '@/lib/ztr/query';
import { cn } from '@/lib/utils';
import { useReturnTo, withReturnTo } from '../../components/return-to';
import {
  STATUS_FILTERS,
  buildCatalog,
  cardStatus,
  counts,
  idFromPath,
  picksOf,
  priceLabel,
  queryFor,
  resolveTarget,
  results,
  selectionLabel,
  splitColumns,
  taglineOf,
  type Catalog,
  type ProviderCard,
  type Selection,
  type StatusFilter,
} from './catalog';
import { CategoryChips } from './category-chips';
import { categoryIcon } from './category-icon';
import { DiscardDialog } from './discard-dialog';
import { ProviderSetup } from './provider-setup';
import { StatusDot } from './status-dot';
import { ToolLogo } from './tool-logo';

/** Two independent card columns from this width up (one below). */
const WIDE_QUERY = '(min-width: 768px)';
function useWide(): boolean {
  const [wide, setWide] = useState(true);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia(WIDE_QUERY);
    const on = () => setWide(mq.matches);
    on();
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  return wide;
}

/** True when the open card holds typed text that closing it would throw away. */
function holdsTyping(el: HTMLElement | null): boolean {
  if (!el) return false;
  return Array.from(el.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')).some(
    (i) => !['checkbox', 'radio', 'hidden', 'button', 'submit'].includes((i as HTMLInputElement).type ?? '') && i.value.trim() !== '',
  );
}

/** What a URL asks for (a path id from core or MCP, or this page's own query). */
function linkOf(pathname: string | null, params: Pick<URLSearchParams, 'get'> | null) {
  return {
    id: idFromPath(pathname) ?? params?.get('open') ?? params?.get('tool') ?? null,
    group: params?.get('group') ?? null,
    category: params?.get('category') ?? null,
    provider: params?.get('provider') ?? null,
    view: params?.get('view') ?? null,
  };
}

const sameSelection = (a: Selection, b: Selection) => queryFor(a, null) === queryFor(b, null);

// ---- Sidebar -------------------------------------------------------------------------------------

function NavRow({
  active,
  onClick,
  children,
  count,
  testId,
  depth = 0,
  expanded,
  bold,
  after,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  count?: number;
  testId: string;
  depth?: 0 | 1;
  expanded?: boolean;
  bold?: boolean;
  /** After the count (a category's chevron). */
  after?: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      aria-expanded={expanded}
      data-testid={testId}
      className={cn(
        'flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-start text-sm transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        depth === 0 ? 'h-10' : 'h-[2.125rem]',
        active ? 'bg-primary/10 font-medium text-primary' : 'text-secondary-foreground hover:bg-muted/60 hover:text-foreground',
        bold && !active && 'font-medium text-foreground',
      )}
    >
      {children}
      {count !== undefined ? (
        <span className={cn('ms-auto shrink-0 text-xs tabular-nums', active ? 'text-primary' : 'text-muted-foreground')} data-testid="nav-count">
          {count}
        </span>
      ) : null}
      {after}
    </button>
  );
}

function Sidebar({
  catalog,
  selection,
  expanded,
  searching,
  onSelect,
  onToggleCategory,
}: {
  catalog: Catalog;
  selection: Selection;
  expanded: ToolCategory | null;
  searching: boolean;
  onSelect: (s: Selection) => void;
  onToggleCategory: (c: ToolCategory) => void;
}) {
  const n = counts(catalog);
  const is = (s: Selection) => !searching && sameSelection(s, selection);
  return (
    <nav aria-label="Tool categories" className="flex flex-col gap-0.5" data-testid="tools-sidebar">
      <NavRow active={is({ kind: 'all' })} onClick={() => onSelect({ kind: 'all' })} count={n.all} testId="nav-all">
        <LayoutGrid className="size-4 shrink-0" animated={false} aria-hidden />
        <span className="truncate">All tools</span>
      </NavRow>
      <NavRow active={is({ kind: 'mine' })} onClick={() => onSelect({ kind: 'mine' })} count={n.mine} testId="nav-mine">
        <UserStar className="size-4 shrink-0" animated={false} aria-hidden />
        <span className="truncate">My tools</span>
      </NavRow>
      <div className="my-2 border-t border-border" role="separator" />
      <p className="px-2.5 pb-1 text-xs font-medium text-muted-foreground">Categories</p>
      {catalog.categories.map((c) => {
        const Icon = categoryIcon(c.id);
        const open = expanded === c.id;
        const inside = !searching && (selection.kind === 'category' || selection.kind === 'group') && selection.category === c.id;
        return (
          <div key={c.id} className="flex flex-col">
            <NavRow
              active={is({ kind: 'category', category: c.id })}
              bold={inside}
              expanded={open}
              onClick={() => onToggleCategory(c.id)}
              testId={`nav-category-${c.id}`}
              count={c.cardIds.length}
              after={
                <ChevronRight className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} animated={false} aria-hidden />
              }
            >
              <Icon className="size-4 shrink-0" animated={false} aria-hidden />
              <span className="min-w-0 flex-1 truncate">{c.label}</span>
            </NavRow>
            {open ? (
              <div className="ms-[1.15rem] mt-0.5 mb-1 flex flex-col gap-0.5 border-s border-border ps-2" data-testid={`nav-groups-${c.id}`}>
                {c.groups.map((g) => (
                  <NavRow
                    key={g.id}
                    depth={1}
                    active={is({ kind: 'group', category: c.id, group: g.id })}
                    onClick={() => onSelect({ kind: 'group', category: c.id, group: g.id })}
                    count={g.cardIds.length}
                    testId={`nav-group-${g.id}`}
                  >
                    <span className="truncate">{g.label}</span>
                  </NavRow>
                ))}
              </div>
            ) : null}
          </div>
        );
      })}
    </nav>
  );
}

// ---- Cards ---------------------------------------------------------------------------------------

function CardView({
  card,
  scope,
  checking,
  open,
  onToggle,
  wide,
  picks,
  nameGroups,
  children,
  setOpenRef,
}: {
  card: ProviderCard;
  scope: ReadonlySet<string> | null;
  checking: ReadonlySet<string>;
  open: boolean;
  onToggle: () => void;
  /** My tools: one full-width row instead of the three-row card. */
  wide: boolean;
  /** The groups this card is our pick in, as the selection sees them. */
  picks: ReturnType<typeof picksOf>;
  /** More than one group is on the page: the badge says which it is the pick of. */
  nameGroups: boolean;
  children: ReactNode;
  setOpenRef: (el: HTMLDivElement | null) => void;
}) {
  const status = cardStatus(card, scope, checking);
  const tagline = taglineOf(card, scope);
  const price = priceLabel(card.price) ?? 'View pricing';
  const chevron = (
    <ChevronDown className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')} animated={false} aria-hidden />
  );
  const groups = nameGroups ? `for ${picks.map((p) => p.group.label).join(', ')}` : null;
  const reason = Array.from(new Set(picks.map((p) => p.reason))).join(' ');
  const reasonId = `card-pick-reason-${card.id}`;
  const badge = (
    <Badge variant="primary" appearance="light" size="sm">
      Our pick
    </Badge>
  );
  // Closed: a label on the top border, out of the flow, so every closed card has one height.
  const picked = picks.length > 0 && !open;
  const pickLabel = picked ? (
    <span className={cn('absolute top-0 flex -translate-y-1/2 rounded-sm bg-card', wide ? 'start-4 sm:start-5' : 'start-[1.125rem]')} data-testid="card-pick">
      {badge}
    </span>
  ) : null;
  const pickLine =
    picks.length > 0 && open ? (
      <span className={cn('block min-w-0 text-xs text-secondary-foreground', wide && 'sm:order-last sm:basis-full')} data-testid="card-pick">
        <span className="me-1.5">{badge}</span>
        {groups}
        {groups ? ': ' : null}
        <span id={reasonId} data-testid="card-pick-reason">
          {reason}
        </span>
      </span>
    ) : null;
  const spoken = picks.length > 0 ? `, ${['Our pick', groups].filter(Boolean).join(' ')}` : '';
  return (
    <article
      id={`card-${card.id}`}
      data-testid={`card-${card.id}`}
      data-open={open ? 'true' : undefined}
      className={cn(
        'scroll-mt-28 max-lg:scroll-mt-46 rounded-xl border bg-card transition-[border-color,box-shadow]',
        // The label of a closed pick sits across the border: nothing may clip it there.
        picked ? 'relative' : 'overflow-hidden',
        open ? 'border-primary/50 shadow-xs ring-1 ring-primary/15' : picked ? 'border-primary' : 'border-border hover:border-primary/30',
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`card-panel-${card.id}`}
        aria-describedby={open && picks.length > 0 ? reasonId : undefined}
        aria-label={`${card.name}${spoken}: ${tagline}. ${price}. ${status === 'off' ? 'Not connected' : status === 'attention' ? 'Needs attention' : status === 'active' ? 'Active' : status}`}
        onClick={onToggle}
        data-testid={`card-toggle-${card.id}`}
        className={cn(
          'flex w-full cursor-pointer rounded-[inherit] text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
          wide ? 'flex-col gap-2 p-4 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-4 sm:px-5' : 'flex-col gap-2 p-[1.125rem]',
        )}
      >
        {pickLabel}
        {wide ? (
          <>
            <span className="flex min-w-0 items-center gap-3 sm:w-56 sm:shrink-0">
              <ToolLogo name={card.name} logo={card.logo} size="card" />
              <span className="min-w-0 flex-1 truncate text-base font-semibold text-mono" data-testid="card-name">
                {card.name}
              </span>
              <span className="sm:hidden">{chevron}</span>
            </span>
            {pickLine}
            <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground" title={tagline}>
              {tagline}
            </span>
            <span className="flex shrink-0 items-center justify-between gap-4 sm:justify-end">
              <span className="text-sm text-secondary-foreground sm:w-36 sm:text-end" data-testid="card-price">
                {price}
              </span>
              <StatusDot status={status} className="sm:w-36" />
              <span className="max-sm:hidden">{chevron}</span>
            </span>
          </>
        ) : (
          <>
            <span className="flex min-w-0 items-center gap-3">
              <ToolLogo name={card.name} logo={card.logo} size="card" />
              <span className="min-w-0 flex-1 truncate text-base font-semibold text-mono" data-testid="card-name">
                {card.name}
              </span>
              {chevron}
            </span>
            {pickLine}
            <span className="truncate text-sm text-muted-foreground" title={tagline}>
              {tagline}
            </span>
            <span className="flex min-w-0 items-center justify-between gap-3">
              <span className="truncate text-sm text-secondary-foreground" data-testid="card-price">
                {price}
              </span>
              <StatusDot status={status} />
            </span>
          </>
        )}
      </button>
      {open ? (
        <div
          ref={setOpenRef}
          id={`card-panel-${card.id}`}
          role="region"
          aria-label={`${card.name} setup`}
          className={cn('border-t border-border py-4', wide ? 'mx-4 sm:mx-5' : 'mx-[1.125rem]')}
        >
          {children}
        </div>
      ) : null}
    </article>
  );
}

// ---- Page ----------------------------------------------------------------------------------------

/**
 * Settings → Tools & integrations, one page: a slim sidebar (All tools, My tools, then the
 * categories, one open at a time, each revealing its groups) and the providers as compact cards in
 * two independent columns. A category or group only filters the cards; a card opens in place with
 * only its provider's setup, one card across the page. Below the desktop width the sidebar is two
 * lines of chips (`CategoryChips`). Everything (categories, groups, cards,
 * counts) is derived from `tools.list`; a vendor that serves several groups is one card with one
 * key. Links from core and MCP (`/settings/tools/<tool>`, `mailboxes`, `key-<vendor>`) select the
 * group and open the card. The URL names the selection and the open card (`?category=&group=&open=`),
 * never a key.
 */
export function ToolsDirectory() {
  const pathname = usePathname();
  const params = useSearchParams();
  const { returnTo } = useReturnTo();
  const tools = useAction('tools.list', {});
  const mailboxes = useAction('mailboxes.list', {});
  const connections = useAction('connections.list', {});
  const recommended = useMemo(() => new Map((connections.data?.recommended ?? []).map((r) => [r.toolId, r.why] as const)), [connections.data]);
  const wideScreen = useWide();

  const catalog = useMemo(
    () =>
      buildCatalog({
        modules: tools.data?.modules ?? [],
        mailboxes: mailboxes.data?.mailboxes ?? (mailboxes.isError ? undefined : []),
      }),
    [tools.data, mailboxes.data, mailboxes.isError],
  );

  const link = useMemo(() => linkOf(pathname, params), [pathname, params]);

  const [selection, setSelection] = useState<Selection>({ kind: 'all' });
  const [expanded, setExpanded] = useState<ToolCategory | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<(() => void) | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const typed = useRef(false);
  const applied = useRef<string | null>(null);
  const written = useRef<string | null>(null);
  /** The card a link asks for, until it was scrolled to. */
  const scrollTo = useRef<string | null>(null);
  const resultsRef = useRef<HTMLElement | null>(null);
  /** A chip was tapped: show the new list from its start. */
  const toResults = useRef(false);

  // A link (first load, back/forward, a link from elsewhere) selects and opens what it names, once
  // per link: a refetch of the catalog never re-opens a card the person closed, and the URL this page
  // writes itself is not followed.
  const linkKey = JSON.stringify(link);
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  useEffect(() => {
    if (!tools.isSuccess || applied.current === linkKey) return;
    const own = written.current === linkKey;
    applied.current = linkKey;
    if (own) return;
    const t = resolveTarget(catalogRef.current, JSON.parse(linkKey) as typeof link);
    if (!t) return;
    setSelection(t.selection);
    if (t.selection.kind === 'category' || t.selection.kind === 'group') setExpanded(t.selection.category);
    setOpenId(t.open);
    setQuery('');
    scrollTo.current = t.open;
  }, [tools.isSuccess, linkKey]);

  // Once the linked card is on the page, in the list its link selected (before that commit it still
  // sits in the previous, longer list, and the page would scroll too far).
  useEffect(() => {
    const results = resultsRef.current;
    // Only when the start of the list is above the page or under the chips (its scroll margin).
    if (toResults.current && results && results.getBoundingClientRect().top < parseFloat(getComputedStyle(results).scrollMarginTop)) {
      results.scrollIntoView({ block: 'start' });
    }
    toResults.current = false;
    if (scrollTo.current === null || scrollTo.current !== openId) return;
    scrollTo.current = null;
    document.getElementById(`card-${openId}`)?.scrollIntoView({ block: 'start' });
  }, [openId, selection]);

  const writeUrl = useCallback(
    (sel: Selection, open: string | null) => {
      const q = queryFor(sel, open);
      // The page's own URL is not a new link to follow.
      written.current = JSON.stringify(linkOf('/settings/tools', new URLSearchParams(q)));
      window.history.replaceState(null, '', withReturnTo(`/settings/tools${q ? `?${q}` : ''}`, returnTo));
    },
    [returnTo],
  );

  /** Runs `go` now, or after the person agrees to drop what they typed in the open card. */
  const guarded = useCallback((go: () => void) => {
    if (openId !== null && typed.current && holdsTyping(panelRef.current)) {
      setPending(() => go);
      return;
    }
    typed.current = false;
    go();
  }, [openId]);

  const select = useCallback(
    (sel: Selection) => {
      setSelection(sel);
      setQuery('');
      if (sel.kind === 'category' || sel.kind === 'group') setExpanded(sel.category);
      if (sel.kind === 'mine' || sel.kind === 'all') setStatus((s) => (sel.kind === 'mine' && s === 'off' ? 'all' : s));
      writeUrl(sel, openId);
    },
    [writeUrl, openId],
  );

  /**
   * A category's row shows all of it (leaving a group of it, or a search) with its groups open below;
   * the row of the category already shown whole closes and opens its groups.
   */
  const toggleCategory = useCallback(
    (c: ToolCategory) => {
      const whole = selection.kind === 'category' && selection.category === c && query.trim() === '';
      if (whole) setExpanded((e) => (e === c ? null : c));
      else select({ kind: 'category', category: c });
    },
    [selection, query, select],
  );

  const toggleCard = useCallback(
    (id: string) => {
      const next = openId === id ? null : id;
      guarded(() => {
        setOpenId(next);
        writeUrl(selection, next);
      });
    },
    [openId, guarded, writeUrl, selection],
  );

  const setCardChecking = useCallback((id: string, busy: boolean) => {
    setChecking((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const searching = query.trim() !== '';
  const { cards, scope } = useMemo(() => results(catalog, { selection, query, status, checking }), [catalog, selection, query, status, checking]);
  const mine = !searching && selection.kind === 'mine';
  const title = searching ? 'Search results' : selectionLabel(catalog, selection);
  const filters = mine ? STATUS_FILTERS.filter((f) => f.id !== 'off') : STATUS_FILTERS;

  const cardView = (c: ProviderCard, wide: boolean) => (
    <CardView
      key={c.id}
      card={c}
      scope={scope}
      checking={checking}
      open={openId === c.id}
      onToggle={() => toggleCard(c.id)}
      wide={wide}
      picks={picksOf(catalog, c.id, selection, searching)}
      nameGroups={searching || selection.kind !== 'group'}
      setOpenRef={(el) => {
        if (openId === c.id) panelRef.current = el;
      }}
    >
      <div
        onInput={() => {
          typed.current = true;
        }}
        onSubmit={() => {
          typed.current = false;
        }}
      >
        <ProviderSetup
          card={c}
          scope={scope}
          picked={picksOf(catalog, c.id, selection, searching).length > 0}
          recommendedWhy={(toolId) => recommended.get(toolId) ?? null}
          onChecking={(busy) => setCardChecking(c.id, busy)}
        />
      </div>
    </CardView>
  );

  const clearFilters = () => {
    setQuery('');
    setStatus('all');
  };

  let body: ReactNode;
  if (tools.isPending) {
    body = (
      <div className="grid gap-4 md:grid-cols-2">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-[8.125rem] w-full rounded-xl" />
        ))}
      </div>
    );
  } else if (cards.length === 0 && tools.data === undefined) {
    // The error above says it; "nothing matches" would be wrong.
    body = null;
  } else if (cards.length === 0) {
    body = (
      <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border px-4 py-10 text-center" data-testid="tools-empty">
        <p className="text-sm font-medium text-mono">{mine && !searching && status === 'all' ? 'Nothing set up yet' : 'Nothing matches these filters.'}</p>
        <p className="text-sm text-muted-foreground">
          {mine && !searching && status === 'all' ? 'Connected tools show here, the ones that need attention first.' : 'Try a provider name or a task such as “verify emails”.'}
        </p>
        {searching || status !== 'all' ? (
          <Button variant="outline" size="sm" className="mt-1" onClick={clearFilters} data-testid="tools-clear-filters">
            Clear filters
          </Button>
        ) : null}
      </div>
    );
  } else if (mine) {
    body = <div className="flex flex-col gap-3">{cards.map((c) => cardView(c, true))}</div>;
  } else if (wideScreen) {
    const [left, right] = splitColumns(cards);
    body = (
      <div className="flex items-start gap-4" data-testid="tools-columns">
        <div className="flex min-w-0 flex-1 flex-col gap-4" data-testid="tools-column-left">
          {left.map((c) => cardView(c, false))}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-4" data-testid="tools-column-right">
          {right.map((c) => cardView(c, false))}
        </div>
      </div>
    );
  } else {
    body = <div className="flex flex-col gap-3">{cards.map((c) => cardView(c, false))}</div>;
  }

  const sidebar = (
    <Sidebar
      catalog={catalog}
      selection={selection}
      expanded={expanded}
      searching={searching}
      onSelect={(s) => guarded(() => select(s))}
      onToggleCategory={(c) => guarded(() => toggleCategory(c))}
    />
  );

  return (
    <div className="flex min-w-0 flex-col gap-3 lg:gap-5" data-testid="tools-directory">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        {/* On a phone the section tab right above already says it. */}
        <h2 className="text-lg font-semibold text-mono max-sm:sr-only">Tools &amp; integrations</h2>
        <div className="relative w-full sm:w-80">
          <Search className="absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" animated={false} aria-hidden />
          <Input
            aria-label="Search tools"
            placeholder="Search providers, tasks or groups"
            value={query}
            maxLength={100}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full ps-9"
          />
          {query ? (
            <Button mode="icon" variant="dim" aria-label="Clear search" className="absolute end-1.5 top-1/2 h-6 w-6 -translate-y-1/2" onClick={() => setQuery('')}>
              <X animated={false} />
            </Button>
          ) : null}
        </div>
      </div>
      {tools.error ? <PanelError error={tools.error} title="Couldn't load the tools" /> : null}

      {/* Edge to edge, so the tools pass under it and not beside it. */}
      <div
        className="sticky top-0 z-[5] -mx-4 bg-background px-4 py-2 in-data-[sticky-header=on]:top-(--header-height) lg:hidden"
      >
        {tools.isPending ? (
          <Skeleton className="h-10 w-full rounded-full" />
        ) : (
          <CategoryChips
            catalog={catalog}
            selection={selection}
            searching={searching}
            onSelect={(s) =>
              guarded(() => {
                toResults.current = true;
                select(s);
              })
            }
          />
        )}
      </div>

      <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[17.5rem_minmax(0,1fr)] lg:gap-0">
        <aside
          className={cn(
            'min-w-0 max-lg:hidden lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)] lg:overflow-y-auto lg:border-e lg:border-border lg:pe-4',
            'lg:in-data-[sticky-header=on]:top-[calc(var(--header-height)+1rem)] lg:in-data-[sticky-header=on]:max-h-[calc(100vh-var(--header-height)-2rem)]',
          )}
        >
          {tools.isPending ? (
            <div className="flex flex-col gap-1.5">
              {Array.from({ length: 8 }, (_, i) => (
                <Skeleton key={i} className="h-9 w-full rounded-md" />
              ))}
            </div>
          ) : (
            sidebar
          )}
        </aside>

        <section ref={resultsRef} className="flex min-w-0 flex-col gap-4 max-lg:scroll-mt-46 lg:ps-6" aria-label={title}>
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-baseline gap-2">
              <h3 className="truncate text-base font-semibold text-mono" data-testid="tools-results-title">
                {title}
              </h3>
              <span className="shrink-0 text-sm text-muted-foreground" data-testid="tools-results-count">
                {cards.length}
                <span className="max-sm:sr-only">{cards.length === 1 ? ' tool' : ' tools'}</span>
              </span>
            </div>
            <Select value={status} onValueChange={(v) => setStatus(v as StatusFilter)}>
              <SelectTrigger size="sm" className="w-36 shrink-0 sm:w-44" aria-label="Filter by status" data-testid="tools-status-filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {filters.map((f) => (
                  <SelectItem key={f.id} value={f.id}>
                    {f.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {body}
        </section>
      </div>

      <DiscardDialog
        open={pending !== null}
        text="The open card has text that is not saved. Leaving it throws it away."
        onKeep={() => setPending(null)}
        onDiscard={() => {
          const go = pending;
          setPending(null);
          typed.current = false;
          go?.();
        }}
      />
    </div>
  );
}
