// The Dashboard's date range, in the workspace time zone (`workspace_settings.timezone`, the same zone
// the send policy uses; UTC when unset or unknown). Dates are local calendar days `YYYY-MM-DD`; a
// range includes both ends. Plain-date arithmetic runs at UTC noon, so no DST shift moves a day.
import { ZtrError } from '@ztr/sdk';
import { isValidTimeZone } from '../gate/quiet-hours.js';

export const RANGE_PRESETS = ['7d', '30d', '90d', '12m'] as const;
export type RangePreset = (typeof RANGE_PRESETS)[number];
export type Granularity = 'day' | 'week' | 'month';

/** Longest custom range, in days: a little over a year (the 12m preset is at most 366 days). */
export const MAX_RANGE_DAYS = 400;

export interface Bucket {
  /** First local day of the bucket inside the range. */
  start: string;
  /** Last local day of the bucket inside the range. */
  end: string;
  /** The bucket is cut by the range, or has not ended yet (it holds today or a later day). */
  partial: boolean;
}

export interface ResolvedRange {
  preset: RangePreset | 'custom';
  from: string;
  to: string;
  timezone: string;
  granularity: Granularity;
  /** The workspace's local date now. */
  today: string;
  buckets: Bucket[];
}

const DAY_MS = 86_400_000;
const noon = (d: string): number => Date.parse(`${d}T12:00:00Z`);
const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export const addDays = (d: string, n: number): string => iso(noon(d) + n * DAY_MS);
export const daysBetween = (a: string, b: string): number => Math.round((noon(b) - noon(a)) / DAY_MS);

/** The local calendar date of `now` in `tz`. */
export function localDate(now: Date, tz: string): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export const safeTimeZone = (tz: string | null | undefined): string => (isValidTimeZone(tz) ? tz : 'UTC');

/** Monday of the ISO week holding `d` (Postgres `date_trunc('week')` agrees). */
export function weekStart(d: string): string {
  const dow = new Date(noon(d)).getUTCDay(); // 0 = Sunday
  return addDays(d, -((dow + 6) % 7));
}
export const monthStart = (d: string): string => `${d.slice(0, 7)}-01`;
export function monthEnd(d: string): string {
  const [y, m] = d.split('-').map(Number) as [number, number];
  return iso(Date.UTC(y, m, 0, 12)); // day 0 of the next month
}
function addMonths(d: string, n: number): string {
  const [y, m] = d.split('-').map(Number) as [number, number];
  return iso(Date.UTC(y, m - 1 + n, 1, 12));
}

export function granularityFor(days: number): Granularity {
  if (days <= 31) return 'day';
  if (days <= 92) return 'week';
  return 'month';
}

/** The buckets of [from, to] at `g`: each clipped to the range; `partial` when clipped or not over by `today`. */
export function bucketsOf(from: string, to: string, g: Granularity, today: string): Bucket[] {
  const out: Bucket[] = [];
  let cur = from;
  while (cur <= to) {
    const natStart = g === 'day' ? cur : g === 'week' ? weekStart(cur) : monthStart(cur);
    const natEnd = g === 'day' ? cur : g === 'week' ? addDays(natStart, 6) : monthEnd(cur);
    const start = cur;
    const end = natEnd < to ? natEnd : to;
    out.push({ start, end, partial: start !== natStart || end !== natEnd || natEnd >= today });
    cur = addDays(end, 1);
  }
  return out;
}

export interface RangeInput {
  range?: RangePreset;
  from?: string;
  to?: string;
}

/** Resolves a preset (default 7d) or an explicit from/to into local dates and buckets. */
export function resolveRange(input: RangeInput, now: Date, workspaceTz: string | null | undefined): ResolvedRange {
  const timezone = safeTimeZone(workspaceTz);
  const today = localDate(now, timezone);
  if (input.from !== undefined || input.to !== undefined) {
    if (input.from === undefined || input.to === undefined) {
      throw new ZtrError('invalid_input', 'from and to go together', { fields: ['from', 'to'] });
    }
    if (input.range !== undefined) throw new ZtrError('invalid_input', 'give range or from/to, not both', { fields: ['range'] });
    if (input.to < input.from) throw new ZtrError('invalid_input', 'to is before from', { fields: ['to'] });
    const days = daysBetween(input.from, input.to) + 1;
    if (days > MAX_RANGE_DAYS) throw new ZtrError('invalid_input', `a range is at most ${MAX_RANGE_DAYS} days`, { fields: ['from', 'to'] });
    const granularity = granularityFor(days);
    return { preset: 'custom', from: input.from, to: input.to, timezone, granularity, today, buckets: bucketsOf(input.from, input.to, granularity, today) };
  }
  const preset = input.range ?? '7d';
  const spec: Record<RangePreset, { from: string; g: Granularity }> = {
    '7d': { from: addDays(today, -6), g: 'day' },
    '30d': { from: addDays(today, -29), g: 'day' },
    '90d': { from: addDays(today, -89), g: 'week' },
    // Twelve calendar months: the eleven before this one, whole, and this one so far.
    '12m': { from: addMonths(today, -11), g: 'month' },
  };
  const { from, g } = spec[preset];
  return { preset, from, to: today, timezone, granularity: g, today, buckets: bucketsOf(from, today, g, today) };
}
