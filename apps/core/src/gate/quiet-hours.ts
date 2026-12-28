// Quiet hours in the recipient's local time, DST-correct. The server clock is UTC; all local
// arithmetic goes through the IANA zone via Intl.

/** Quiet hours when nobody chose any: nothing goes out from 20:00 to 08:00. */
export const DEFAULT_QUIET_HOURS: [number, number] = [20, 8];

export function isValidTimeZone(tz: string | null | undefined): tz is string {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The first valid time zone of these, else UTC: the person's, then the sending tool's, then the workspace's. */
export function effectiveTimeZone(...zones: (string | null | undefined)[]): string {
  return zones.find(isValidTimeZone) ?? 'UTC';
}

const formatters = new Map<string, Intl.DateTimeFormat>();

interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function localParts(at: Date, tz: string): LocalParts {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(at)) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  return { year: p.year!, month: p.month!, day: p.day!, hour: p.hour! % 24, minute: p.minute!, second: p.second! };
}

/** Offset of `tz` from UTC at instant `ms`, in milliseconds (local − UTC). */
function offsetMs(ms: number, tz: string): number {
  const l = localParts(new Date(ms), tz);
  const asUtc = Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute, l.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * The UTC instant for a local wall-clock time in `tz`. Month/day may overflow (normalised like
 * Date.UTC). A wall time inside a DST gap resolves to the instant just after the gap.
 */
export function zonedTimeToUtc(
  tz: string,
  l: { year: number; month: number; day: number; hour: number; minute?: number },
): Date {
  const wall = Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute ?? 0, 0);
  const guess = wall - offsetMs(wall, tz);
  const second = wall - offsetMs(guess, tz);
  // Inside a gap neither instant has this wall time: one lies before the jump, the later one right after it.
  const inGap = second + offsetMs(second, tz) !== wall;
  return new Date(inGap ? Math.max(guess, second) : second);
}

/**
 * Whether `at` falls inside the quiet window [start, end) local hours (wrapping midnight when
 * start > end), and when it does, the next window start (local `end`:00) as a UTC instant.
 */
export function quietHoursAt(
  at: Date,
  tz: string,
  window: [number, number],
): { quiet: boolean; deferUntil?: Date } {
  const [start, end] = window;
  if (start === end) return { quiet: false };
  const l = localParts(at, tz);
  const h = l.hour;
  const wraps = start > end;
  const quiet = wraps ? h >= start || h < end : h >= start && h < end;
  if (!quiet) return { quiet: false };
  // Evening part of a window that wraps midnight: the window ends tomorrow.
  const dayOffset = wraps && h >= start ? 1 : 0;
  const deferUntil = zonedTimeToUtc(tz, { year: l.year, month: l.month, day: l.day + dayOffset, hour: end });
  return { quiet: true, deferUntil };
}

/** Start of the local calendar day containing `at`, as a UTC instant. */
export function startOfLocalDay(at: Date, tz: string): Date {
  const l = localParts(at, tz);
  return zonedTimeToUtc(tz, { year: l.year, month: l.month, day: l.day, hour: 0 });
}
