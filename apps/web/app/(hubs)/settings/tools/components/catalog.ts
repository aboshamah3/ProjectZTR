import type { ActionMap } from '@ztr/client';
import {
  PAUSED_BY_USER,
  TOOL_CATEGORIES,
  compareToolGroups,
  isIncompatible,
  toolGroupId,
  type ListPrice,
  type ToolCategory,
} from '@ztr/sdk';
import { plainVendorName } from '@/lib/ztr/connections';

export type ToolItem = ActionMap['tools.list']['output']['modules'][number];
type ProviderItem = ToolItem['providers'][number];
type ConnectionItem = ToolItem['connections'][number];
type BrandItem = ToolItem['brands'][number];
export type Mailbox = ActionMap['mailboxes.list']['output']['mailboxes'][number];

/**
 * A card's status, strictly from what core's checks report, never from a saved key alone.
 * `checking`: a check this page started is running. `off` ("Not connected") is neutral: never set
 * up, or only waiting for its key. Only a connection whose check failed, or a tool core had to stop,
 * is `attention`.
 */
export type CardStatus = 'attention' | 'checking' | 'active' | 'paused' | 'off';

export const STATUS_LABEL: Record<CardStatus, string> = {
  attention: 'Needs attention',
  checking: 'Checking',
  active: 'Active',
  paused: 'Paused',
  off: 'Not connected',
};

/** Worst first: a card that serves several groups shows its most urgent state. */
const STATUS_RANK: readonly CardStatus[] = ['attention', 'checking', 'active', 'paused', 'off'];
const worst = (list: readonly CardStatus[]): CardStatus =>
  list.reduce<CardStatus>((a, b) => (STATUS_RANK.indexOf(b) < STATUS_RANK.indexOf(a) ? b : a), 'off');

/** The status filter's choices; My tools hides "Not connected" (everything there is set up). */
export type StatusFilter = 'all' | 'active' | 'off' | 'attention';
export const STATUS_FILTERS: readonly { id: StatusFilter; label: string }[] = [
  { id: 'all', label: 'All statuses' },
  { id: 'active', label: 'Active' },
  { id: 'off', label: 'Not connected' },
  { id: 'attention', label: 'Needs attention' },
];

/** One provider in one group (a tool): the same vendor may sit in several. */
export interface Membership {
  tool: ToolItem;
  providerId: string;
  brand: BrandItem;
  /** The installed provider (tools.list lists providers of installed tools only); null before install. */
  provider: ProviderItem | null;
  /** This provider's connection in the tool, when it has one. */
  connection: ConnectionItem | null;
  /** It sends from the person's own mailbox and none is connected: added, but it cannot send yet. */
  needsMailbox: boolean;
}

export interface ProviderCard {
  /** Stable id: the vendor for a keyed provider (one key, one card), `<tool>.<provider>` for a keyless one, `mailboxes`. */
  id: string;
  kind: 'provider' | 'mailboxes';
  vendor: string | null;
  name: string;
  logo: string | null;
  needsKey: boolean;
  memberships: Membership[];
  price: ListPrice | null;
  /** Where "View pricing" and the price link go: the listed pricing page, else the vendor's sign-up page. */
  priceUrl: string | null;
  mailboxes: Mailbox[];
  /** Lowercase text search matches: names, taglines, group and category labels, tool summaries. */
  haystack: string;
}

export interface GroupNode {
  /** The id of the group's own tool (`mailboxes` when no Email tool hosts the mailboxes card). */
  id: string;
  label: string;
  category: ToolCategory;
  cardIds: string[];
  /** The tools whose cards the group shows: its own, and those shown in it (`toolGroupId`). */
  toolIds: string[];
  /** Our pick: the card and why. Null when there is one card only or no card gives a reason. */
  pick: { cardId: string; reason: string } | null;
}

interface CategoryNode {
  id: ToolCategory;
  label: string;
  groups: GroupNode[];
  /** Unique cards over its groups, in group order. */
  cardIds: string[];
}

export interface Catalog {
  categories: CategoryNode[];
  cards: Map<string, ProviderCard>;
  /** Every card once, in category, group and provider order. */
  order: string[];
}

const CATEGORY_IDS = new Set<string>(TOOL_CATEGORIES.map((c) => c.id));
const CATEGORY_LABEL = new Map<string, string>(TOOL_CATEGORIES.map((c) => [c.id, c.label]));
const categoryOf = (t: { category?: string | null }): ToolCategory =>
  (typeof t.category === 'string' && CATEGORY_IDS.has(t.category) ? t.category : 'automate') as ToolCategory;

const MAILBOXES_CARD = 'mailboxes';
/** The mailboxes card sits in the Email group (`email`), which sends through them. */
const MAILBOX_GROUP = 'email';
/** The provider of the Email tool that is the mailboxes themselves; the others sign in on their own. */
const MAILBOX_PROVIDER = 'smtp';
const MAILBOXES_LOGO =
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 40 40'><rect width='40' height='40' rx='9' fill='%232563eb'/><g fill='none' stroke='%23fff' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'><rect x='9' y='12' width='22' height='16' rx='3'/><path d='m10 14 10 8 10-8'/></g></svg>";

/** A tool's providers as cards see them: `brands` (also before install), else its installed providers. */
function brandsOf(t: ToolItem): BrandItem[] {
  if (t.brands.length > 0) return t.brands;
  return t.providers.map((p) => ({
    providerId: p.id,
    name: p.name,
    logo: p.logo,
    vendor: p.vendor,
    needsKey: p.needsKey,
    shortName: p.shortName,
    tagline: p.tagline,
    listPrice: p.listPrice,
    signupUrl: p.signupUrl,
    // Only `brands` says which is our pick: an installed manifest's reason may be out of date.
    recommendedReason: null,
  }));
}

/** The card a provider belongs to: keyed providers share one card per vendor (one key); keyless ones are their own. */
function cardIdOf(toolId: string, b: Pick<BrandItem, 'providerId' | 'vendor' | 'needsKey'>): string {
  return b.needsKey ? (b.vendor ?? b.providerId) : `${toolId}.${b.providerId}`;
}

/** Recommended provider first, then as the tool lists them. */
function ordered(t: ToolItem, brands: BrandItem[]): BrandItem[] {
  const rec = brands.find((b) => b.providerId === t.recommendedProviderId);
  return rec ? [rec, ...brands.filter((b) => b !== rec)] : brands;
}

/** Why a card is our pick among `toolIds`, if it is. */
function reasonIn(card: ProviderCard, toolIds: readonly string[]): string | null {
  return card.memberships.find((m) => toolIds.includes(m.tool.id) && m.brand.recommendedReason)?.brand.recommendedReason ?? null;
}

/** Chooses the group's pick and moves its card to the front (the Mailboxes card stays first). */
function choosePick(group: GroupNode, cards: ReadonlyMap<string, ProviderCard>): void {
  if (group.cardIds.length < 2) return;
  for (const id of group.cardIds) {
    const reason = reasonIn(cards.get(id)!, group.toolIds);
    if (!reason) continue;
    group.pick = { cardId: id, reason };
    const rest = group.cardIds.filter((x) => x !== id);
    rest.splice(rest[0] === MAILBOXES_CARD ? 1 : 0, 0, id);
    group.cardIds = rest;
    return;
  }
}

/**
 * The directory from `tools.list` alone: categories in TOOL_CATEGORIES order, one group per
 * published tool (a tool shown in another's group joins it, first), in `compareToolGroups` order, one
 * card per vendor (keyed) or per keyless provider. Counts, names and membership all follow from the
 * data; tools that are only planned are left out.
 */
export function buildCatalog(input: { modules: readonly ToolItem[]; mailboxes: readonly Mailbox[] | undefined }): Catalog {
  const cards = new Map<string, ProviderCard>();
  const groupsBy = new Map<ToolCategory, GroupNode[]>();
  const tools = input.modules.filter((t) => t.status !== 'planned').sort((a, b) => a.name.localeCompare(b.name));
  const members = new Map<string, ToolItem[]>();
  for (const t of tools) {
    const id = toolGroupId(t.id);
    const list = members.get(id) ?? [];
    // Shown-in tools come before the group's own.
    members.set(id, t.id === id ? [...list, t] : [t, ...list]);
  }

  for (const [groupId, held] of Array.from(members)) {
    const own = held.find((t) => t.id === groupId) ?? held[0]!;
    const category = categoryOf(own);
    const group: GroupNode = { id: groupId, label: own.name, category, cardIds: [], toolIds: held.map((t) => t.id), pick: null };
    for (const t of held) for (const b of ordered(t, brandsOf(t))) {
      const id = cardIdOf(t.id, b);
      const provider = t.providers.find((p) => p.id === b.providerId) ?? null;
      const m: Membership = {
        tool: t,
        providerId: b.providerId,
        brand: b,
        provider,
        connection: t.connections.find((c) => c.providerId === b.providerId) ?? null,
        needsMailbox: t.id === MAILBOX_GROUP && b.providerId === MAILBOX_PROVIDER && input.mailboxes?.length === 0,
      };
      const card = cards.get(id);
      if (card) {
        card.memberships.push(m);
        card.logo ??= b.logo;
        card.price ??= b.listPrice;
        card.priceUrl ??= b.listPrice?.url ?? b.signupUrl;
      } else {
        cards.set(id, {
          id,
          kind: 'provider',
          vendor: b.vendor,
          name: b.shortName ?? plainVendorName(b.name),
          logo: b.logo,
          needsKey: b.needsKey === true,
          memberships: [m],
          price: b.listPrice,
          priceUrl: b.listPrice?.url ?? b.signupUrl,
          mailboxes: [],
          haystack: '',
        });
      }
      if (!group.cardIds.includes(id)) group.cardIds.push(id);
    }
    if (group.cardIds.length > 0) groupsBy.set(category, [...(groupsBy.get(category) ?? []), group]);
  }

  if (input.mailboxes) {
    cards.set(MAILBOXES_CARD, {
      id: MAILBOXES_CARD,
      kind: 'mailboxes',
      vendor: null,
      name: 'Mailboxes',
      logo: MAILBOXES_LOGO,
      needsKey: false,
      memberships: [],
      price: { model: 'included' },
      priceUrl: null,
      mailboxes: [...input.mailboxes],
      haystack: '',
    });
    const send = groupsBy.get('send') ?? [];
    const host = send.find((g) => g.id === MAILBOX_GROUP);
    if (host) host.cardIds.unshift(MAILBOXES_CARD);
    else {
      const alone: GroupNode = { id: MAILBOXES_CARD, label: 'Mailboxes', category: 'send', cardIds: [MAILBOXES_CARD], toolIds: [], pick: null };
      groupsBy.set('send', [...send, alone]);
    }
  }

  const categories: CategoryNode[] = [];
  const order: string[] = [];
  for (const c of TOOL_CATEGORIES) {
    const groups = groupsBy.get(c.id) ?? [];
    if (groups.length === 0) continue;
    groups.sort((a, b) => compareToolGroups({ id: a.id, name: a.label }, { id: b.id, name: b.label }));
    for (const g of groups) choosePick(g, cards);
    const ids = Array.from(new Set(groups.flatMap((g) => g.cardIds)));
    categories.push({ id: c.id, label: c.label, groups, cardIds: ids });
    for (const id of ids) if (!order.includes(id)) order.push(id);
  }

  const groupLabels = new Map<string, string[]>();
  for (const cat of categories) for (const g of cat.groups) for (const id of g.cardIds) groupLabels.set(id, [...(groupLabels.get(id) ?? []), g.label, cat.label]);
  for (const card of Array.from(cards.values())) {
    card.haystack = [
      card.name,
      card.vendor ?? '',
      ...card.memberships.flatMap((m) => [m.brand.name, m.brand.tagline ?? '', m.tool.summary, m.provider?.bestFor ?? '']),
      ...(groupLabels.get(card.id) ?? []),
      ...(card.kind === 'mailboxes' ? ['mailbox email gmail google microsoft outlook smtp imap send', ...card.mailboxes.map((m) => m.address)] : []),
    ]
      .join(' ')
      .toLowerCase();
  }
  return { categories, cards, order };
}

/** One membership's status, from the tool's live state and this provider's connection. */
export function membershipStatus(m: Membership): CardStatus {
  const t = m.tool;
  if (t.source === 'core') return 'active';
  if (t.state === 'available') return 'off';
  const c = m.connection;
  if (t.state === 'paused' && t.reason === PAUSED_BY_USER) return c ? 'paused' : 'off';
  if (t.state === 'paused' && isIncompatible(t.reason)) return c ? 'attention' : 'off';
  if (c?.state === 'failed') return 'attention';
  // Core pauses a tool whose check failed: its default connection is the one that stopped.
  if (t.state === 'paused' && c?.default) return 'attention';
  if (c?.state === 'active') return m.needsMailbox ? 'off' : 'active';
  if (c?.state === 'paused') return 'paused';
  return 'off';
}

function mailboxesStatus(list: readonly Mailbox[]): CardStatus {
  if (list.some((m) => m.status === 'needs_reauth' || m.status === 'disconnected')) return 'attention';
  if (list.some((m) => m.status === 'active')) return 'active';
  return list.length > 0 ? 'paused' : 'off';
}

/**
 * A card's status within `scope` (tool ids: the selected group or category; null: everywhere). The
 * most urgent wins: a vendor failing in one group needs attention even where another works.
 */
export function cardStatus(card: ProviderCard, scope: ReadonlySet<string> | null, checking?: ReadonlySet<string>): CardStatus {
  if (checking?.has(card.id)) return 'checking';
  if (card.kind === 'mailboxes') return mailboxesStatus(card.mailboxes);
  const ms = scope ? card.memberships.filter((m) => scope.has(m.tool.id)) : card.memberships;
  return worst((ms.length > 0 ? ms : card.memberships).map(membershipStatus));
}

/** Set up by the person, working or not (My tools). Built into the core is not something they set up. */
function isConfigured(card: ProviderCard): boolean {
  if (card.kind === 'mailboxes') return card.mailboxes.length > 0;
  return card.memberships.some((m) => m.tool.source !== 'core' && membershipStatus(m) !== 'off');
}

/** The membership a card speaks for in a scope: its tagline, its setup first. */
export function primaryMembership(card: ProviderCard, scope: ReadonlySet<string> | null): Membership | null {
  return (scope ? card.memberships.find((m) => scope.has(m.tool.id)) : undefined) ?? card.memberships[0] ?? null;
}

export function taglineOf(card: ProviderCard, scope: ReadonlySet<string> | null): string {
  if (card.kind === 'mailboxes') return 'Connect the mailboxes you send from';
  const m = primaryMembership(card, scope);
  return m?.brand.tagline ?? card.memberships.find((x) => x.brand.tagline)?.brand.tagline ?? m?.tool.summary ?? '';
}

// ---- Selection, search and filters -------------------------------------------------------------

export type Selection =
  | { kind: 'all' }
  | { kind: 'mine' }
  | { kind: 'category'; category: ToolCategory }
  | { kind: 'group'; category: ToolCategory; group: string };

/** The group with this id, or the one that shows this tool's card. */
function findGroup(catalog: Catalog, id: string): GroupNode | null {
  const all = catalog.categories.flatMap((c) => c.groups);
  return all.find((g) => g.id === id) ?? all.find((g) => g.toolIds.includes(id)) ?? null;
}

/** The tool ids a selection covers (null: every tool). */
export function scopeOf(catalog: Catalog, sel: Selection): Set<string> | null {
  if (sel.kind === 'group') return new Set(findGroup(catalog, sel.group)?.toolIds ?? [sel.group]);
  if (sel.kind === 'category') return new Set(catalog.categories.find((c) => c.id === sel.category)?.groups.flatMap((g) => g.toolIds) ?? []);
  return null;
}

/**
 * The groups a card is our pick in, as the page shows it: the selected group only; in a category its
 * groups; in All tools, My tools and search every group.
 */
export function picksOf(catalog: Catalog, cardId: string, sel: Selection, searching: boolean): { group: GroupNode; reason: string }[] {
  const all = catalog.categories.flatMap((c) => c.groups);
  const groups = searching
    ? all
    : sel.kind === 'group'
      ? all.filter((g) => g.id === sel.group)
      : sel.kind === 'category'
        ? all.filter((g) => g.category === sel.category)
        : all;
  return groups.flatMap((group) => (group.pick?.cardId === cardId ? [{ group, reason: group.pick.reason }] : []));
}

export function selectionLabel(catalog: Catalog, sel: Selection): string {
  if (sel.kind === 'all') return 'All tools';
  if (sel.kind === 'mine') return 'My tools';
  const cat = catalog.categories.find((c) => c.id === sel.category);
  if (sel.kind === 'category') return cat?.label ?? CATEGORY_LABEL.get(sel.category) ?? 'Tools';
  return cat?.groups.find((g) => g.id === sel.group)?.label ?? 'Tools';
}

const MINE_ORDER: readonly CardStatus[] = ['attention', 'checking', 'active', 'paused', 'off'];

/** My tools: everything set up, Needs attention first, then by name. */
export function myTools(catalog: Catalog, checking?: ReadonlySet<string>): ProviderCard[] {
  return catalog.order
    .map((id) => catalog.cards.get(id)!)
    .filter(isConfigured)
    .sort(
      (a, b) =>
        MINE_ORDER.indexOf(cardStatus(a, null, checking)) - MINE_ORDER.indexOf(cardStatus(b, null, checking)) || a.name.localeCompare(b.name),
    );
}

/** Cards matching every word of `query`, across the whole catalog. */
function searchCards(catalog: Catalog, query: string): ProviderCard[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return catalog.order.map((id) => catalog.cards.get(id)!).filter((c) => words.every((w) => c.haystack.includes(w)));
}

function cardsOf(catalog: Catalog, sel: Selection, checking?: ReadonlySet<string>): ProviderCard[] {
  if (sel.kind === 'mine') return myTools(catalog, checking);
  const ids =
    sel.kind === 'all'
      ? catalog.order
      : sel.kind === 'category'
        ? (catalog.categories.find((c) => c.id === sel.category)?.cardIds ?? [])
        : (catalog.categories.find((c) => c.id === sel.category)?.groups.find((g) => g.id === sel.group)?.cardIds ?? []);
  return ids.map((id) => catalog.cards.get(id)!).filter(Boolean);
}

function matchesStatus(s: CardStatus, f: StatusFilter): boolean {
  if (f === 'all') return true;
  if (f === 'active') return s === 'active';
  if (f === 'attention') return s === 'attention';
  return s === 'off' || s === 'paused';
}

/**
 * What the results area shows: a search covers the whole catalog whatever is selected; otherwise
 * the selection. The status filter applies to both, judged in the selection's scope.
 */
export function results(
  catalog: Catalog,
  args: { selection: Selection; query: string; status: StatusFilter; checking?: ReadonlySet<string> },
): { cards: ProviderCard[]; scope: Set<string> | null } {
  const searching = args.query.trim() !== '';
  const scope = searching ? null : scopeOf(catalog, args.selection);
  const base = searching ? searchCards(catalog, args.query) : cardsOf(catalog, args.selection, args.checking);
  return { cards: base.filter((c) => matchesStatus(cardStatus(c, scope, args.checking), args.status)), scope };
}

/** Counts for the sidebar: unique cards everywhere, in My tools, per category and per group. */
export function counts(catalog: Catalog): { all: number; mine: number } {
  return { all: catalog.order.length, mine: catalog.order.filter((id) => isConfigured(catalog.cards.get(id)!)).length };
}

/** Two independent stacks (left, right) in reading order; a card never moves when another opens. */
export function splitColumns<T>(items: readonly T[]): [T[], T[]] {
  const left: T[] = [];
  const right: T[] = [];
  items.forEach((x, i) => (i % 2 === 0 ? left : right).push(x));
  return [left, right];
}

// ---- Prices --------------------------------------------------------------------------------------

const SYMBOL: Record<string, string> = { USD: '$', EUR: '€', GBP: '£' };

function money(amount: number, currency: string | undefined): string {
  const digits = amount % 1 === 0 ? 0 : amount < 1 ? Math.min(3, String(amount).split('.')[1]?.length ?? 2) : 2;
  const n = amount.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${SYMBOL[currency ?? 'USD'] ?? `${currency} `}${n}`;
}

const per = (unit: string) => (unit.includes(' ') ? ` / ${unit}` : `/${unit}`);

/** The compact price label of a card ("From $49/mo", "Free plan", "Pay per use"); null: "View pricing". */
export function priceLabel(p: ListPrice | null | undefined): string | null {
  if (!p) return null;
  switch (p.model) {
    case 'free':
      return 'Free';
    case 'free_plan':
      return 'Free plan';
    case 'included':
      return 'Included';
    case 'contact':
      return 'Contact sales';
    case 'subscription':
      return p.amount === undefined ? null : `From ${money(p.amount, p.currency)}${per(p.unit ?? 'mo')}`;
    case 'per_seat':
      return p.amount === undefined ? null : `From ${money(p.amount, p.currency)}${per(p.unit ?? 'user/mo')}`;
    case 'usage':
      if (p.amount === undefined) return 'Pay per use';
      // No unit: the amount is where it starts, not what one use costs.
      return p.unit === undefined ? `From ${money(p.amount, p.currency)}` : `${money(p.amount, p.currency)}${per(p.unit)}`;
    default:
      return null;
  }
}

// ---- Links ---------------------------------------------------------------------------------------

/** What a `/settings/tools/...` link or `?open=` asks for: the selection to show and the card to open. */
export interface Target {
  selection: Selection;
  open: string | null;
}

function groupSelection(catalog: Catalog, id: string): Selection | null {
  const g = findGroup(catalog, id);
  return g ? { kind: 'group', category: g.category, group: g.id } : null;
}

/** The card a tool link opens: the named provider's, else the one needing attention, the default, the first. */
function cardForTool(catalog: Catalog, toolId: string, providerId: string | null): string | null {
  const all = (findGroup(catalog, toolId)?.cardIds ?? []).map((id) => catalog.cards.get(id)!).filter(Boolean);
  const scope = new Set([toolId]);
  const mine = (c: ProviderCard) => c.memberships.find((m) => m.tool.id === toolId);
  // The tool's own cards (and Mailboxes): another tool in the same group does not answer its link.
  const cards = all.filter((c) => c.kind === 'mailboxes' || mine(c));
  return (
    (providerId ? cards.find((c) => mine(c)?.providerId === providerId) : undefined)?.id ??
    cards.find((c) => cardStatus(c, scope) === 'attention')?.id ??
    cards.find((c) => mine(c)?.connection?.default)?.id ??
    all.find((c) => c.kind === 'provider')?.id ??
    all[0]?.id ??
    null
  );
}

/**
 * Resolves a link (core and MCP send `/settings/tools/<tool>`, `mailboxes` and `key-<vendor>`; this
 * page also writes `?category=&group=&open=` and `?view=mine`) to a selection and the one card to
 * open. Null when it names nothing in the catalog.
 */
export function resolveTarget(
  catalog: Catalog,
  link: { id?: string | null; group?: string | null; category?: string | null; provider?: string | null; view?: string | null },
): Target | null {
  const id = link.id ?? null;
  if (id) {
    const toolSel = groupSelection(catalog, id);
    if (toolSel && !catalog.cards.has(id)) return { selection: toolSel, open: cardForTool(catalog, id, link.provider ?? null) };
    const cardId = id.startsWith('key-') ? id.slice(4) : id;
    const card = catalog.cards.get(cardId);
    if (card) {
      const want = link.group ? groupSelection(catalog, link.group) : null;
      const inWanted = want?.kind === 'group' && findGroup(catalog, want.group)?.cardIds.includes(card.id);
      if (want && inWanted) return { selection: want, open: card.id };
      const first = catalog.categories.flatMap((c) => c.groups).find((g) => g.cardIds.includes(card.id));
      return { selection: first ? groupSelection(catalog, first.id)! : { kind: 'all' }, open: card.id };
    }
    if (toolSel) return { selection: toolSel, open: cardForTool(catalog, id, link.provider ?? null) };
  }
  if (link.view === 'mine') return { selection: { kind: 'mine' }, open: null };
  if (link.group) {
    const sel = groupSelection(catalog, link.group);
    // `?group=<tool shown in another group>` (VoyCiv had a group of its own) opens that tool's card.
    if (sel) return { selection: sel, open: toolGroupId(link.group) === link.group ? null : cardForTool(catalog, link.group, null) };
    // An older `?group=<category>` link.
    if (CATEGORY_IDS.has(link.group) && catalog.categories.some((c) => c.id === link.group)) return { selection: { kind: 'category', category: link.group as ToolCategory }, open: null };
  }
  if (link.category && catalog.categories.some((c) => c.id === link.category)) {
    return { selection: { kind: 'category', category: link.category as ToolCategory }, open: null };
  }
  return null;
}

/** The query string this page writes for a selection and an open card. */
export function queryFor(sel: Selection, open: string | null): string {
  const q = new URLSearchParams();
  if (sel.kind === 'mine') q.set('view', 'mine');
  if (sel.kind === 'category' || sel.kind === 'group') q.set('category', sel.category);
  if (sel.kind === 'group') q.set('group', sel.group);
  if (open) q.set('open', open);
  return q.toString();
}

/** The id in a `/settings/tools/<id>` path, or null. */
export function idFromPath(pathname: string | null | undefined): string | null {
  const m = /^\/settings\/tools\/([^/?#]+)/.exec(pathname ?? '');
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
}
