'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ActionMap } from '@ztr/client';
import { api } from '@/lib/ztr/api';
import { actionKey } from '@/lib/ztr/query';

export type DashboardData = ActionMap['dashboard.get']['output'];
type DashboardInput = ActionMap['dashboard.get']['input'];
export type Metric = DashboardData['totals']['contacted'];
export type Bucket = DashboardData['buckets'][number];
export type BreakdownPage = NonNullable<DashboardData['breakdown']['campaign']>;
type ActivityPage = ActionMap['dashboard.activity']['output'];
export type ActivityItem = ActivityPage['items'][number];
type DecisionsPage = ActionMap['dashboard.decisions']['output'];
export type Decision = DecisionsPage['items'][number];
export type DecisionAction = Decision['actions'][number];
type DecisionDetail = Decision['detail'];
export type DetailOf<K extends DecisionDetail['kind']> = Extract<DecisionDetail, { kind: K }>;

/**
 * The connected assistant changes things while the page stays open (MCP): every Dashboard read
 * refetches this often. TanStack Query pauses the interval while the tab is hidden and keeps the
 * rendered data while it refetches, so an expanded row, an open modal and the scroll position stay.
 */
const REFRESH_MS = 20_000;

export const RANGES = [
  { id: '7d', label: '7 days' },
  { id: '30d', label: '30 days' },
  { id: '90d', label: '90 days' },
  { id: '12m', label: '12 months' },
] as const;
export type RangeId = (typeof RANGES)[number]['id'];
export const isRange = (v: unknown): v is RangeId => RANGES.some((r) => r.id === v);

/** Pending decisions shown before "Show more", and the most one read returns. */
export const REVIEW_FIRST = 3;
export const ACTIVITY_FIRST = 5;
export const PAGE_MAX = 50;

/**
 * Results, charts and both breakdowns for one range (the activity feed is read on its own). A
 * range change keeps the previous range's numbers on screen until the new ones arrive; an answer
 * for a range no longer selected lands in that range's cache entry and is never shown.
 */
export function useDashboard(range: RangeId) {
  const input: DashboardInput = { range, activityLimit: 0 };
  return useQuery({
    queryKey: actionKey('dashboard.get', input),
    queryFn: () => api.run('dashboard.get', input),
    refetchInterval: REFRESH_MS,
    placeholderData: keepPreviousData,
  });
}

/** One grouping of the breakdown, a page at a time ("Show all"). */
export function useBreakdownPage(range: RangeId, by: 'campaign' | 'source', offset: number, enabled: boolean) {
  const input: DashboardInput = { range, activityLimit: 0, breakdown: { by, limit: PAGE_MAX, offset } };
  return useQuery({
    queryKey: actionKey('dashboard.get', input),
    queryFn: () => api.run('dashboard.get', input),
    enabled,
    refetchInterval: REFRESH_MS,
    placeholderData: keepPreviousData,
  });
}

/** "Needs your review": never limited to the date range. */
export function useDecisions(limit: number, offset: number) {
  const input = { limit, offset };
  return useQuery({
    queryKey: actionKey('dashboard.decisions', input),
    queryFn: () => api.run('dashboard.decisions', input),
    refetchInterval: REFRESH_MS,
    placeholderData: keepPreviousData,
  });
}

/** "Latest activity": never limited to the date range. */
export function useActivity(limit: number, offset: number) {
  const input = { limit, offset };
  return useQuery({
    queryKey: actionKey('dashboard.activity', input),
    queryFn: () => api.run('dashboard.activity', input),
    refetchInterval: REFRESH_MS,
    placeholderData: keepPreviousData,
  });
}

/**
 * The decision a link names (`/dashboard?approval=<id>`), wherever it sits in the queue: reads the
 * queue a page at a time (at most four pages, the queue's cap) until it is found.
 */
export function useLinkedDecision(itemId: string | null) {
  return useQuery({
    queryKey: [...actionKey('dashboard.decisions', { find: itemId }), 'linked'],
    enabled: itemId !== null,
    refetchInterval: REFRESH_MS,
    queryFn: async (): Promise<Decision | null> => {
      let offset: number | null = 0;
      for (let i = 0; i < 4 && offset !== null; i++) {
        const page: DecisionsPage = await api.run('dashboard.decisions', { limit: PAGE_MAX, offset });
        const hit = page.items.find((d) => d.id === itemId);
        if (hit) return hit;
        offset = page.nextOffset;
      }
      return null;
    },
  });
}

// ---- formatting ---------------------------------------------------------------------------------

const NUMBER = new Intl.NumberFormat('en-US');
export const formatCount = (n: number) => NUMBER.format(n);

/** An amount in its own currency; never converted or added to another currency. */
export function formatMoney(cents: number, currency: string | null): string {
  if (!currency) return `${NUMBER.format(cents / 100)} (no currency)`;
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: cents % 100 === 0 ? 0 : 2 }).format(cents / 100);
  } catch {
    return `${NUMBER.format(cents / 100)} ${currency}`;
  }
}

/** The most something may cost, as "$1.25": rounded up to a cent, so never below what a run may take. */
export function formatUsd(micros: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 }).format(Math.ceil(micros / 10_000) / 100);
}

/** "8 min ago", "3 hr ago", "Yesterday", "Dec 4". */
export function formatAgo(iso: string, now: number = Date.now()): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} hr ago`;
  if (s < 2 * 86_400) return 'Yesterday';
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)} days ago`;
  return new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: new Date(t).getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' });
}

/** "Dec 18, 3:15 PM". */
export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

const CHANNEL_LABEL: Record<string, string> = { email: 'Email', whatsapp: 'WhatsApp', telegram: 'Telegram', voice: 'Phone call', linkedin: 'LinkedIn' };
export const channelLabel = (c: string | null | undefined) => (c ? (CHANNEL_LABEL[c] ?? c) : null);

/** Core errors carry a code and a plain message. */
export function errorCode(e: unknown): string | null {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : null;
}
