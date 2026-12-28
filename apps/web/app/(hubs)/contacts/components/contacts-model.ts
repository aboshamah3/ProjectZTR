import { STAGES, type Stage } from '@ztr/sdk';
import type { ActionMap } from '@ztr/client';
import { safeHref } from '@/components/renderer/format';
import type { PersonView } from './format';

/** One `people.list` row. */
export type ContactRow = ActionMap['people.list']['output']['people'][number];

/**
 * Contacts are created and changed over MCP while the page stays open: the table and the open row
 * refetch this often (as the Deals reads do). TanStack Query pauses it while the tab is hidden and
 * keeps the rendered rows while it refetches, so the open row, scroll, filters and selection stay.
 */
export const REFRESH_MS = 20_000;
export const PAGE_SIZE = 50;

const EMAIL_STATUSES = ['valid', 'risky', 'invalid', 'unknown', 'none'] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];
export const EMAIL_STATUS_LABEL: Record<EmailStatus, string> = {
  valid: 'Valid',
  risky: 'Risky',
  invalid: 'Invalid',
  unknown: 'Not checked',
  none: 'No email',
};

/** What narrows the table besides the search box. `emailStatus` and `sourceRun` come only from a link. */
export interface ContactFilters {
  stage?: Stage;
  listId?: string;
  emailStatus?: EmailStatus;
}

/**
 * The filters a link prefills: `?stage=`, `?list=`, `?emailStatus=` (a route suggestion's "Find
 * emails" step). Unknown values are ignored.
 */
export function filtersFromParams(params: { get(name: string): string | null } | null | undefined): ContactFilters {
  const out: ContactFilters = {};
  const stage = params?.get('stage');
  if (stage && (STAGES as readonly string[]).includes(stage)) out.stage = stage as Stage;
  const list = params?.get('list')?.trim();
  if (list) out.listId = list;
  const email = params?.get('emailStatus');
  if (email && (EMAIL_STATUSES as readonly string[]).includes(email)) out.emailStatus = email as EmailStatus;
  return out;
}

/** The `people.list` / `people.export` filter input: search, filters and the source run. */
export function filterInput(
  q: string,
  f: ContactFilters,
  sourceRun: { toolId: string; runId: string } | null,
): { q?: string; stage?: string; listId?: string; emailStatus?: EmailStatus; sourceRun?: { toolId: string; runId: string } } {
  return {
    ...(q !== '' ? { q } : {}),
    ...(f.stage ? { stage: f.stage } : {}),
    ...(f.listId ? { listId: f.listId } : {}),
    ...(f.emailStatus ? { emailStatus: f.emailStatus } : {}),
    ...(sourceRun ? { sourceRun } : {}),
  };
}

/**
 * What Export CSV sends: the selected people when there are any, otherwise the search and filters
 * (core reads every matching page, never only the visible one).
 */
export function exportInput(selectedIds: readonly string[], filter: ReturnType<typeof filterInput>): Record<string, unknown> {
  return selectedIds.length > 0 ? { personIds: [...selectedIds] } : { ...filter };
}

/** The label of the Export button. */
export function exportLabel(selected: number): string {
  return selected > 0 ? `Export selected (${selected})` : 'Export CSV';
}

/** A row's name: the display name, else the email, else the phone, else the company, else a neutral label. */
export function rowName(r: Pick<ContactRow, 'displayName' | 'primaryEmail' | 'company'> & { primaryPhone?: string | null }): string {
  return r.displayName?.trim() || r.primaryEmail || r.primaryPhone || r.company || 'Unnamed contact';
}

/** "Last activity" in words: the latest message, or when they were added. */
export function activityLabel(r: Pick<ContactRow, 'lastActivityAt'>): string {
  return r.lastActivityAt ? 'Last message' : 'Added to contacts';
}

/** The time "When" shows: the latest message, else when the person was added. */
export function activityAt(r: Pick<ContactRow, 'lastActivityAt' | 'createdAt'>): string | null {
  const v = (r.lastActivityAt ?? r.createdAt) as unknown;
  if (v instanceof Date) return v.toISOString();
  return typeof v === 'string' && v !== '' ? v : null;
}

/** A link as a short label: its host without `www.` (a LinkedIn profile reads "LinkedIn"). */
export function linkLabel(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) return 'LinkedIn';
    return host;
  } catch {
    return url;
  }
}

/** A stored website or domain as an https URL, or null when it is not a usable link. */
export function webHref(v: unknown): string | null {
  if (typeof v !== 'string' || v.trim() === '') return null;
  const s = v.trim();
  return safeHref(/^https?:\/\//i.test(s) ? s : `https://${s}`);
}

const SOURCE_WORDS: Record<string, string> = {
  csv: 'CSV import',
  form: 'Form',
  manual: 'Added by hand',
  module: 'Found by a tool',
};

/** Where the person's data first came from, in words (from the oldest field's provenance), or null. */
export function sourceLabel(p: Pick<PersonView, 'provenance'>): string | null {
  const first = Object.values(p.provenance)
    .filter((v) => v.source !== null)
    .sort((a, b) => new Date(a.observedAt as unknown as string).getTime() - new Date(b.observedAt as unknown as string).getTime())[0];
  if (!first?.source) return null;
  return SOURCE_WORDS[first.source] ?? 'Other';
}

export const VERIFICATION_LABEL: Record<string, string> = {
  valid: 'Valid',
  invalid: 'Invalid',
  risky: 'Risky',
  unverified: 'Not checked',
  unknown: 'Not checked',
};

/** `Do not contact: <reason>` from `people.get` `nextAction`, as the reason, or null. */
const DO_NOT_CONTACT = 'Do not contact: ';
export function doNotContactReason(nextAction: unknown): string | null {
  const n = nextAction as { kind?: unknown; reason?: unknown } | null | undefined;
  if (n?.kind !== 'none' || typeof n.reason !== 'string' || !n.reason.startsWith(DO_NOT_CONTACT)) return null;
  return n.reason.slice(DO_NOT_CONTACT.length);
}

/** The `sourceRun` filter of `people.list` from a page's `?source=<toolId>&run=<runId>`, or null. */
export function sourceRunFrom(search: { get(name: string): string | null } | null | undefined): { toolId: string; runId: string } | null {
  const toolId = search?.get('source')?.trim() ?? '';
  const runId = search?.get('run')?.trim() ?? '';
  return toolId !== '' && runId !== '' ? { toolId, runId } : null;
}
