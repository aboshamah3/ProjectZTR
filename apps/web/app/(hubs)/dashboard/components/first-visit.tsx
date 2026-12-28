'use client';

import Link from 'next/link';
import { Plug, Sparkles } from 'pulsoicon-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import type { DashboardData } from './dashboard-data';

/**
 * A workspace with no data yet: one compact setup block on the Dashboard instead of empty results
 * and charts: an icon, a short text and its buttons. A workspace with data never sees it.
 */
export function FirstVisit({ firstVisit }: { firstVisit: DashboardData['firstVisit'] }) {
  const connected = firstVisit.assistantConnected;
  return (
    <Card data-testid="first-visit">
      <CardContent className="flex flex-col gap-5 p-5 sm:flex-row sm:items-center lg:p-7.5">
        <div aria-hidden className="flex size-12 shrink-0 items-center justify-center rounded-full border border-input bg-accent/60 text-primary">
          {connected ? <Plug className="size-5" animated={false} /> : <Sparkles className="size-5" animated={false} />}
        </div>
        <div className="flex min-w-0 grow flex-col gap-1">
          <h2 className="text-base font-semibold text-mono">{connected ? 'Your assistant is connected' : 'Get started'}</h2>
          <p className="text-sm text-secondary-foreground">
            {connected
              ? 'Results appear here once activity starts: people contacted, replies, meetings and won deals.'
              : 'Connect your AI assistant to find people and reach out to them. Results appear here once activity starts.'}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2.5">
          <Button asChild variant="outline">
            <Link href="/settings">Connect a tool</Link>
          </Button>
          {connected ? null : (
            <Button asChild variant="primary">
              <Link href="/settings/assistant">Connect AI assistant</Link>
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
