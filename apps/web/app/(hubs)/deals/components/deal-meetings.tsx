'use client';

import { useQuery } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { api } from '@/lib/ztr/api';
import { actionKey } from '@/lib/ztr/query';
import { REFRESH_MS } from './deals-data';

/** One row of `booking.list` (the booking tool's output). */
export interface Meeting {
  id: string;
  startsAt: string;
  endsAt: string;
  title: string;
  status: string;
  provider: string;
  attendee: string;
  personId: string | null;
  dealId: string | null;
  needsDeal: boolean;
}

/**
 * The deal's meetings: the person's bookings for this deal, plus their bookings with no deal that
 * predate deals being recorded on bookings. A booking still waiting for its deal to be picked
 * (`needsDeal`, a Dashboard decision) belongs to no deal yet: it shows on none.
 */
function meetingsOf(rows: readonly Meeting[], dealId: string): Meeting[] {
  return rows.filter((m) => m.dealId === dealId || (m.dealId === null && !m.needsDeal));
}

/** Upcoming (booked, not started yet, soonest first) and past (held or cancelled, newest first). */
export function splitMeetings(rows: readonly Meeting[], now: number): { upcoming: Meeting[]; past: Meeting[] } {
  const t = (v: string) => new Date(v).getTime();
  const upcoming = rows.filter((m) => m.status === 'booked' && t(m.startsAt) > now).sort((a, b) => t(a.startsAt) - t(b.startsAt));
  const past = rows.filter((m) => !upcoming.includes(m)).sort((a, b) => t(b.startsAt) - t(a.startsAt));
  return { upcoming, past };
}

/** `booking.list` for one person (read only while the booking tool shows in the app). */
export function useDealMeetings(personId: string | null, dealId: string, enabled: boolean) {
  const input = { personId: personId ?? '', limit: 50 };
  const q = useQuery<Meeting[], Error>({
    queryKey: actionKey('booking.list', input),
    queryFn: async () => ((await api.runDynamic('booking.list', input)) as { rows?: Meeting[] } | null)?.rows ?? [],
    enabled: enabled && personId !== null,
    refetchInterval: REFRESH_MS,
  });
  return { meetings: meetingsOf(q.data ?? [], dealId), loading: q.isPending && enabled && personId !== null, error: q.error };
}

export const formatWhen = (v: string | Date) =>
  new Date(v).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function MeetingRow({ m, now }: { m: Meeting; now: number }) {
  const held = m.status === 'booked' && new Date(m.endsAt).getTime() <= now;
  const label = m.status === 'cancelled' ? 'Cancelled' : held ? 'Held' : 'Upcoming';
  return (
    <li className="flex items-center justify-between gap-2 text-sm" data-testid="meeting-row">
      <span className="min-w-0 truncate">
        {formatWhen(m.startsAt)} · {m.title}
      </span>
      <Badge variant={m.status === 'cancelled' ? 'destructive' : held ? 'secondary' : 'primary'} appearance="light" size="sm">
        {label}
      </Badge>
    </li>
  );
}

/** The deal's meetings, upcoming and past (cancelled ones included). Read only. */
export function DealMeetings({ meetings, loading, error, now = Date.now() }: { meetings: Meeting[]; loading: boolean; error?: Error | null; now?: number }) {
  const { upcoming, past } = splitMeetings(meetings, now);
  return (
    <section className="flex flex-col gap-2" data-testid="deal-meetings">
      <h3 className="text-sm font-semibold text-mono">Meetings</h3>
      {loading ? <Skeleton className="h-10 w-full" /> : null}
      {error ? <p className="text-sm text-destructive">Couldn&apos;t load the meetings.</p> : null}
      {!loading && !error && meetings.length === 0 ? <p className="text-sm text-muted-foreground">No meetings yet.</p> : null}
      {upcoming.length > 0 ? (
        <ul className="flex flex-col gap-1" aria-label="Upcoming meetings">
          {upcoming.map((m) => (
            <MeetingRow key={m.id} m={m} now={now} />
          ))}
        </ul>
      ) : null}
      {past.length > 0 ? (
        <ul className="flex flex-col gap-1" aria-label="Past meetings">
          {past.map((m) => (
            <MeetingRow key={m.id} m={m} now={now} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
