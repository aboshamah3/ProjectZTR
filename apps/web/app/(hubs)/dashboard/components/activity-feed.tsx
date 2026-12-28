'use client';

import { useState } from 'react';
import Link from 'next/link';
import { CalendarCheck, CircleCheck, FileInput, Key, Reply, Rocket, Search, Send, Trophy, type PulsoIcon } from 'pulsoicon-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { ACTIVITY_FIRST, channelLabel, formatAgo, PAGE_MAX, useActivity, type ActivityItem } from './dashboard-data';

const ICON: Record<ActivityItem['kind'], PulsoIcon> = {
  reply: Reply,
  meeting: CalendarCheck,
  run: Search,
  launch: Rocket,
  messages_sent: Send,
  import: FileInput,
  deal_won: Trophy,
  operator_key: Key,
};

/** Where an item can be opened today: a won deal on Deals, a person on Contacts; nothing else. */
function hrefOf(i: ActivityItem): string | null {
  if (i.record?.type === 'deal') return `/deals?deal=${encodeURIComponent(i.record.id)}`;
  if (i.person) return `/contacts?person=${encodeURIComponent(i.person.id)}`;
  return null;
}

const FAILED = new Set(['failed', 'cancelled', 'stopped']);

/**
 * One outcome: a round icon with a line down to the next one, what happened, and when. Repeated sends
 * arrive grouped per day and campaign from the read.
 */
function Row({ item, last, now }: { item: ActivityItem; last: boolean; now: number }) {
  const Icon = ICON[item.kind] ?? CircleCheck;
  const href = hrefOf(item);
  const channel = item.kind === 'reply' ? channelLabel(item.channel) : null;
  return (
    <li className="flex" data-testid="activity-item">
      <div aria-hidden className="flex shrink-0 flex-col text-secondary-foreground">
        <span className="grid size-9 place-items-center rounded-full border border-input bg-accent/60">
          <Icon className="size-4" animated={false} />
        </span>
        {last ? null : <span className="ms-4.5 w-px grow bg-input" />}
      </div>
      <div className={`flex min-w-0 grow items-start justify-between gap-3 ps-2.5 ${last ? '' : 'pb-5'}`}>
        <div className="flex min-w-0 flex-col gap-0.5 pt-2">
          {href ? (
            <Link href={href} className="break-words text-sm font-medium text-mono hover:text-primary-accent" dir="auto">
              {item.label}
            </Link>
          ) : (
            <span className="break-words text-sm font-medium text-mono" dir="auto">
              {item.label}
            </span>
          )}
          {channel || (item.state && FAILED.has(item.state)) ? (
            <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              {channel}
              {item.state && FAILED.has(item.state) ? (
                <Badge variant="destructive" appearance="light" size="sm">
                  {item.state === 'failed' ? 'Failed' : item.state === 'cancelled' ? 'Cancelled' : 'Stopped'}
                </Badge>
              ) : null}
            </span>
          ) : null}
        </div>
        <time dateTime={item.at} className="shrink-0 pt-2 text-xs text-muted-foreground">
          {formatAgo(item.at, now)}
        </time>
      </div>
    </li>
  );
}

/** "Latest activity": real outcomes of the last 90 days, newest first, independent of the date range. */
export function ActivityFeed({ now = Date.now() }: { now?: number }) {
  const [limit, setLimit] = useState(ACTIVITY_FIRST);
  const [offset, setOffset] = useState(0);
  const q = useActivity(limit, offset);
  const page = q.data;
  const atMax = limit >= PAGE_MAX;
  return (
    <Card className="h-full min-w-0" data-testid="activity">
      <CardHeader>
        <div className="flex flex-col gap-1 py-1">
          <CardTitle>Recent activity</CardTitle>
          <span className="text-xs text-muted-foreground">Latest activity{page ? `, last ${page.days} days` : ''}, whatever the date range</span>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {q.isPending ? <Skeleton className="h-48 w-full" data-testid="activity-loading" /> : null}
        {q.isError && !page ? (
          <div className="flex items-center gap-3 text-sm" role="alert">
            <span className="text-destructive">Couldn&apos;t load the latest activity.</span>
            <Button size="sm" variant="outline" onClick={() => void q.refetch()}>
              Try again
            </Button>
          </div>
        ) : null}
        {page && page.items.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground" data-testid="activity-empty">
            Nothing has happened yet. Replies, meetings, finished searches and won deals show here.
          </p>
        ) : null}
        {page && page.items.length > 0 ? (
          <ul className="flex flex-col" aria-label="Latest activity">
            {page.items.map((i, n) => (
              <Row key={i.id} item={i} last={n === page.items.length - 1} now={now} />
            ))}
          </ul>
        ) : null}
        {page && (page.nextOffset !== null || limit > ACTIVITY_FIRST) ? (
          <div className="flex flex-wrap items-center gap-2">
            {!atMax && page.nextOffset !== null ? (
              <Button size="sm" variant="outline" disabled={q.isFetching} onClick={() => setLimit(Math.min(PAGE_MAX, limit + 10))}>
                Show more
              </Button>
            ) : null}
            {atMax && (offset > 0 || page.nextOffset !== null) ? (
              <>
                <Button size="sm" variant="outline" disabled={offset === 0 || q.isFetching} onClick={() => setOffset(Math.max(0, offset - PAGE_MAX))}>
                  Previous
                </Button>
                <Button size="sm" variant="outline" disabled={page.nextOffset === null || q.isFetching} onClick={() => setOffset(page.nextOffset ?? offset)}>
                  Next
                </Button>
              </>
            ) : null}
            {limit > ACTIVITY_FIRST ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setLimit(ACTIVITY_FIRST);
                  setOffset(0);
                }}
              >
                Show fewer
              </Button>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
