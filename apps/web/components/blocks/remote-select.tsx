'use client';

import type { Choice, FieldOptions } from '@ztr/sdk';
import { Check, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FocusEvent, type FormEvent, type JSX } from 'react';
import { Button } from '@/components/ui/button';
import { Combobox, type ComboboxOption } from '@/components/ui/x21/combobox';
import { chosenDeps, serverSearches, useOptions, type OptionsScope, type OptionsState } from '@/lib/ztr/options';

type Value = string | number;

export interface RemoteSelectProps {
  source: FieldOptions;
  scope: OptionsScope;
  multiple: boolean;
  value: Value | Value[] | null;
  onChange(value: Value | Value[] | null): void;
  /** Values of the sibling fields named in `dependsOn`, keyed by dependency name. */
  deps?: Record<string, string | number | undefined>;
  /** Dependency name to the sibling field's title, for "Choose <title> first". */
  dependencyLabels?: Record<string, string>;
  /** The page's context; an action source's `$context.<name>` args are read from it. */
  context?: Record<string, unknown>;
  placeholder?: string;
  disabled?: boolean;
  /** "HeyReach", for messages. */
  vendorLabel?: string;
  onReconnect?(): void;
  id?: string;
  'aria-invalid'?: boolean;
}

/* Rows this wrapper adds to the x21 list; a NUL prefix keeps them apart from any real value. */
const MORE = '\u0000more';
const CUSTOM = '\u0000custom';
/* The x21 search row removes its focus outline (combobox.tsx L396); this wrapper puts a ring on that row instead. */
const SEARCH_FOCUS_RING = ['ring-2', 'ring-inset', 'ring-ring'];

const key = (v: Value): string => String(v);

const isSearchInput = (t: EventTarget | null): t is HTMLInputElement =>
  t instanceof HTMLInputElement && t.hasAttribute('cmdk-input');

/** True when a dependency that had a value now has another one or none. A first choice is not a change. */
function parentChanged(prev: Record<string, string | number>, next: Record<string, string | number>): boolean {
  return Object.keys(prev).some((k) => next[k] !== prev[k]);
}

/**
 * Labels made distinct where they repeat: the x21 list keys its rows by label, so two rows with one label
 * would share keyboard state and Enter could pick the wrong one. A repeated label gets its description when
 * that differs between the rows, otherwise its value in brackets ("Q1 push (1042)"). Unique labels stay as they are.
 */
function distinctLabels(items: Choice[]): Map<string, { label: string; fromDescription: boolean }> {
  const byLabel = new Map<string, Choice[]>();
  for (const c of items) byLabel.set(c.label, [...(byLabel.get(c.label) ?? []), c]);
  const out = new Map<string, { label: string; fromDescription: boolean }>();
  for (const [label, group] of Array.from(byLabel.entries())) {
    if (group.length === 1) {
      out.set(key(group[0]!.value), { label, fromDescription: false });
      continue;
    }
    const descriptions = group.map((c) => c.description ?? '');
    const useDescription = descriptions.every((d) => d !== '') && new Set(descriptions).size === group.length;
    for (const c of group) {
      out.set(key(c.value), { label: `${label} (${useDescription ? c.description : key(c.value)})`, fromDescription: useDescription });
    }
  }
  return out;
}

interface Status {
  text: string;
  tone: 'muted' | 'error';
  action?: { label: string; run(): void };
}

/** The line under the trigger: what to do before or instead of picking. */
function statusOf(
  state: OptionsState,
  o: { vendor: string | undefined; waitingFor: string[]; onReconnect?: () => void; refresh(): void },
): Status | null {
  switch (state.status) {
    case 'idle':
      if (state.missingContext && state.missingContext.length > 0) {
        return { text: `Cannot list these here: this page does not give ${state.missingContext.join(' or ')}.`, tone: 'muted' };
      }
      return { text: `Choose ${o.waitingFor.join(' and ')} first`, tone: 'muted' };
    case 'empty':
      return state.search === ''
        ? { text: o.vendor ? `Nothing set up at ${o.vendor} yet` : 'Nothing to choose from yet.', tone: 'muted' }
        : null;
    case 'error':
      switch (state.code) {
        case 'needs_key':
          return { text: o.vendor ? `Add the ${o.vendor} key first.` : 'Connect the tool this list comes from first.', tone: 'error' };
        case 'auth_expired':
          return {
            text: o.vendor ? `The ${o.vendor} key no longer works.` : 'The key for this list no longer works.',
            tone: 'error',
            ...(o.onReconnect ? { action: { label: 'Reconnect', run: o.onReconnect } } : {}),
          };
        case 'unavailable':
          return {
            text: o.vendor ? `Could not load from ${o.vendor}.` : 'Could not load this list.',
            tone: 'error',
            action: { label: 'Try again', run: o.refresh },
          };
        case 'forbidden':
          // core refuses a provider whose account risk nobody accepted yet (reason risk_ack_required).
          if (state.reason === 'risk_ack_required') {
            return { text: o.vendor ? `Accept the account risk for ${o.vendor} first.` : 'Accept the account risk first.', tone: 'error' };
          }
          return { text: 'You do not have access to these choices.', tone: 'error' };
        default:
          return { text: state.message, tone: 'error' };
      }
    default:
      return null;
  }
}

/**
 * The one picker for a field with choices: a static list, a read action or the connected provider's own
 * list. Built on the x21 Combobox (single and multiple); search, paging, custom values, saved values the
 * vendor no longer lists and the status line are added around it here.
 */
export function RemoteSelect(props: RemoteSelectProps): JSX.Element {
  const {
    source,
    scope,
    multiple,
    value,
    onChange,
    deps = {},
    dependencyLabels = {},
    context,
    placeholder = 'Choose',
    disabled = false,
    vendorLabel,
    onReconnect,
    id,
  } = props;
  // Without a vendor name the messages use neutral wording (static and action lists, or a form that passes none).
  const vendor = vendorLabel?.trim() || undefined;
  const statusId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState('');
  const [pendingMore, setPendingMore] = useState(false);
  const { state, loadMore, refresh } = useOptions(source, scope, search, deps, context);

  // When a dependency that had a value changes (or is unset), the value chosen under it no longer applies:
  // clear it once. A dependency chosen for the first time (a form filling in saved settings) keeps the value.
  const chosen = chosenDeps(deps);
  const depsNow = JSON.stringify(Object.keys(chosen).sort().map((k) => [k, chosen[k]]));
  const lastDeps = useRef(chosen);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    const prev = lastDeps.current;
    lastDeps.current = chosen;
    if (parentChanged(prev, chosen)) onChangeRef.current(multiple ? [] : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the chosen values' text
  }, [depsNow, multiple]);

  // "Load more" picked in a multiple list: the x21 list cleared its search, so the next page is the full list's.
  useEffect(() => {
    if (!pendingMore || search !== '') return;
    if (state.status === 'loading') return;
    if (state.status === 'ready') loadMore();
    setPendingMore(false);
  }, [pendingMore, search, state, loadMore]);

  const items: Choice[] = state.status === 'ready' ? state.items : [];
  const byKey = new Map(items.map((c) => [key(c.value), c]));
  // Labels seen earlier, so a pick keeps its label while a search shows other rows.
  const seen = useRef(new Map<string, string>());
  for (const c of items) seen.current.set(key(c.value), c.label);

  const selected: Value[] = value === null ? [] : Array.isArray(value) ? value : [value];
  const text = search.trim();
  // The whole list has loaded and a saved value is not in it. With allowCustom such a value is a typed one, not a stale one.
  const fullListLoaded =
    search === '' && ((state.status === 'ready' && !state.hasMore) || (state.status === 'empty' && state.search === ''));
  const markMissing = fullListLoaded && !source.allowCustom;

  // Rows the server already filtered keep the search as a cmdk keyword, so cmdk does not hide a row the vendor
  // matched on another field. Rows filtered here need no bypass: they match the search by label or value.
  const keywords = search && serverSearches(source) ? [search] : undefined;
  const labels = distinctLabels(items);
  const options: ComboboxOption[] = items.map((c) => {
    const shown = labels.get(key(c.value));
    // A description already in the label is not repeated as the hint.
    const hint = c.disabledReason ?? (shown?.fromDescription ? undefined : c.description);
    return {
      value: key(c.value),
      label: shown?.label ?? c.label,
      ...(hint ? { hint } : {}),
      ...(c.disabledReason !== undefined ? { disabled: true } : {}),
      ...(keywords ? { keywords } : {}),
    };
  });
  for (const v of selected) {
    const k = key(v);
    if (byKey.has(k)) continue;
    const label = markMissing ? `${k} (no longer available)` : (seen.current.get(k) ?? k);
    options.push({ value: k, label });
  }
  const custom =
    source.allowCustom === true &&
    text !== '' &&
    !items.some((c) => c.label.toLowerCase() === text.toLowerCase() || key(c.value).toLowerCase() === text.toLowerCase());
  if (custom) options.push({ value: CUSTOM, label: `Use “${text}”`, keywords: [search] });
  if (state.status === 'ready' && state.hasMore) options.push({ value: MORE, label: 'Load more', ...(keywords ? { keywords } : {}) });

  const chosenKeys = new Set(selected.map(key));

  const toValue = (k: string): Value => {
    if (k === CUSTOM) return text;
    const c = byKey.get(k);
    if (c) return c.value;
    return selected.find((v) => key(v) === k) ?? k;
  };

  const trigger = () => rootRef.current?.querySelector<HTMLButtonElement>('button[role="combobox"]') ?? null;

  const onSingle = (k: string | undefined) => {
    if (k === MORE) {
      // The x21 list closes on any pick; open it again on the longer list.
      loadMore();
      setTimeout(() => trigger()?.click(), 0);
      return;
    }
    onChange(k === undefined ? null : toValue(k));
  };

  // In a multiple list the x21 Combobox is given no value (the picks show once, as the chips below), so each
  // pick arrives as a one-item list and toggles that value here.
  const onMultiple = (ks: string[]) => {
    // The x21 list clears its search after each pick in a multiple list.
    setSearch('');
    const k = ks[ks.length - 1];
    if (k === undefined) return;
    if (k === MORE) {
      setPendingMore(true);
      return;
    }
    const v = toValue(k);
    onChange(selected.some((s) => key(s) === key(v)) ? selected.filter((s) => key(s) !== key(v)) : [...selected, v]);
  };
  const remove = (v: Value) => onChange(selected.filter((s) => key(s) !== key(v)));
  const labelOf = (k: string): string => options.find((o) => o.value === k)?.label ?? k;

  // Follow the x21 search box from outside: React events from its portal still bubble up to this element.
  const onInput = (e: FormEvent<HTMLDivElement>) => {
    if (isSearchInput(e.target)) setSearch(e.target.value);
  };
  const onFocus = (e: FocusEvent<HTMLDivElement>) => {
    if (!isSearchInput(e.target)) return;
    setSearch(e.target.value);
    e.target.parentElement?.classList.add(...SEARCH_FOCUS_RING);
  };
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (isSearchInput(e.target)) e.target.parentElement?.classList.remove(...SEARCH_FOCUS_RING);
  };

  const waitingFor = Object.keys(source.kind === 'provider' ? (source.dependsOn ?? {}) : {})
    .filter((name) => chosen[name] === undefined)
    .map((name) => dependencyLabels[name] ?? name);
  const status = statusOf(state, { vendor, waitingFor, onReconnect, refresh });

  const emptyText =
    state.status === 'loading'
      ? 'Loading'
      : (state.status === 'ready' || state.status === 'empty') && text !== ''
        ? `No match for “${text}”`
        : 'Nothing to choose from.';

  const common = {
    options,
    placeholder,
    emptyText,
    disabled: disabled || state.status === 'idle',
    ...(id !== undefined ? { id } : {}),
    ...(props['aria-invalid'] !== undefined ? { 'aria-invalid': props['aria-invalid'] } : {}),
    ...(status ? { 'aria-describedby': statusId } : {}),
  };

  return (
    <div ref={rootRef} className="grid min-w-0 gap-1.5" onChange={onInput} onFocus={onFocus} onBlur={onBlur}>
      {multiple ? (
        <Combobox
          {...common}
          options={options.map((o) =>
            o.value === MORE || o.value === CUSTOM
              ? o
              : { ...o, icon: chosenKeys.has(o.value) ? <Check aria-hidden /> : <span aria-hidden className="size-4" /> },
          )}
          placeholder={selected.length > 0 ? `${selected.length} chosen` : placeholder}
          multiple
          value={[]}
          onValueChange={onMultiple}
        />
      ) : (
        <Combobox {...common} value={selected[0] === undefined ? '' : key(selected[0])} onValueChange={onSingle} />
      )}
      {multiple && selected.length > 0 && (
        <ul aria-label="Chosen" className="flex flex-wrap gap-1">
          {selected.map((v) => {
            const label = labelOf(key(v));
            return (
              <li key={key(v)} className="inline-flex h-7 max-w-full items-center gap-0.5 rounded-md bg-muted pl-2 text-xs font-medium text-foreground">
                <span className="truncate">{label}</span>
                <button
                  type="button"
                  aria-label={`Remove ${label}`}
                  disabled={disabled}
                  onClick={() => remove(v)}
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  <X aria-hidden className="size-3.5" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {/* Always mounted, so a status that appears later is announced. */}
      <div aria-live="polite" className="empty:hidden">
        {status && (
          <p
            id={statusId}
            className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-xs ${status.tone === 'error' ? 'text-destructive' : 'text-muted-foreground'}`}
          >
            <span>{status.text}</span>
            {status.action && (
              <Button type="button" variant="outline" size="sm" onClick={status.action.run}>
                {status.action.label}
              </Button>
            )}
          </p>
        )}
      </div>
    </div>
  );
}
