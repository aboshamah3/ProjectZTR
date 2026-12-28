const HOUR = 60 * 60;
const DAY = 24 * HOUR;

/** In seconds, largest first. A month counts as 30 days and a year as 365. */
const UNITS: [name: string, seconds: number][] = [
  ['year', 365 * DAY],
  ['month', 30 * DAY],
  ['week', 7 * DAY],
  ['day', DAY],
  ['hour', HOUR],
  ['minute', 60],
];

/** How long ago something happened, in the largest unit that fits: "3 hours ago". */
export function timeAgo(date: Date | string): string {
  const seconds = (Date.now() - new Date(date).getTime()) / 1000;
  const unit = UNITS.find(([, length]) => seconds >= length);
  if (!unit) return 'just now';
  const count = Math.floor(seconds / unit[1]);
  return `${count} ${unit[0]}${count === 1 ? '' : 's'} ago`;
}
