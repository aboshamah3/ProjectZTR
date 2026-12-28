'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { ActionMap } from '@ztr/client';
import { ContentLoader } from '@/components/common/content-loader';
import { Alert, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardHeading, CardTitle } from '@/components/ui/card';
import { useAction } from '@/lib/ztr/query';
import { plainError } from '@/lib/ztr/errors';

export type TimelineItem = ActionMap['people.timeline']['output']['items'][number];

const TIMELINE_PAGE_SIZE = 30;

/** `YYYY-MM-DD HH:MM` (UTC) of a wire timestamp, or an empty string. */
function when(at: string): string {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? '' : `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)}`;
}

function errorText(e: unknown): string {
  return plainError(e, 'Could not load the timeline');
}

/** One timeline entry: what happened, linked when it has a place, and when. */
export function TimelineEntry({ item }: { item: TimelineItem }) {
  return (
    <li className="flex items-start gap-3 py-2.5" data-testid="timeline-item">
      <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-primary-accent" />
      <div className="flex min-w-0 grow flex-col gap-0.5">
        {item.link ? (
          <Link href={item.link.href} className="text-sm font-medium text-mono hover:text-primary-accent">
            {item.title}
          </Link>
        ) : (
          <span className="text-sm font-medium text-mono">{item.title}</span>
        )}
        <time dateTime={item.at} className="text-xs text-muted-foreground">
          {when(item.at)}
        </time>
      </div>
    </li>
  );
}

/** One page of the timeline; the last loaded page offers the next one. */
function TimelinePage({
  personId,
  cursor,
  last,
  onMore,
}: {
  personId: string;
  cursor: string | undefined;
  last: boolean;
  onMore: (next: string) => void;
}) {
  const q = useAction('people.timeline', { personId, limit: TIMELINE_PAGE_SIZE, ...(cursor ? { cursor } : {}) });
  if (q.isPending) return <ContentLoader className="py-4" />;
  if (q.isError) {
    return (
      <Alert variant="destructive" appearance="light">
        <AlertTitle>{errorText(q.error)}</AlertTitle>
      </Alert>
    );
  }
  if (q.data.items.length === 0 && cursor === undefined) {
    return <p className="text-sm text-muted-foreground">Nothing has happened with this person yet.</p>;
  }
  const next = q.data.nextCursor;
  return (
    <>
      <ul className="divide-y divide-border">
        {q.data.items.map((item) => (
          <TimelineEntry key={item.id} item={item} />
        ))}
      </ul>
      {last && next && (
        <div className="pt-3">
          <Button variant="outline" size="sm" onClick={() => onMore(next)}>
            Show older
          </Button>
        </div>
      )}
    </>
  );
}

/**
 * One timeline per person (`people.timeline`): what core and every tool recorded about the
 * person, newest first. Replaces the old Activity tab's separate messages and campaigns tables.
 */
export function PersonTimeline({ personId }: { personId: string }) {
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  return (
    <Card>
      <CardHeader>
        <CardHeading>
          <CardTitle>Timeline</CardTitle>
        </CardHeading>
      </CardHeader>
      <CardContent>
        {cursors.map((c, i) => (
          <TimelinePage
            key={c ?? 'newest'}
            personId={personId}
            cursor={c}
            last={i === cursors.length - 1}
            onMore={(next) => setCursors((prev) => [...prev, next])}
          />
        ))}
      </CardContent>
    </Card>
  );
}
