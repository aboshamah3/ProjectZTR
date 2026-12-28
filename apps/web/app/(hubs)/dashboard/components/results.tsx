'use client';

import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { formatCount, formatMoney, type DashboardData, type Metric } from './dashboard-data';

const WHY_UNAVAILABLE: Record<string, string> = {
  no_booking_tool: 'Connect a booking tool to count meetings',
  forbidden: 'Your role cannot see deals',
};

/**
 * One result: a label and its number for the whole range. A number the server cannot know shows
 * as unavailable with the reason, never as 0.
 */
function Tile({ label, metric, children, testId }: { label: string; metric: Metric; children?: React.ReactNode; testId: string }) {
  return (
    <Card data-testid={testId}>
      <CardContent className="flex h-full flex-col justify-between gap-3 p-5">
        <span className="text-sm font-normal text-secondary-foreground">{label}</span>
        {metric.available && metric.value !== null ? (
          <span className="text-3xl font-semibold text-mono" data-testid={`${testId}-value`}>
            {formatCount(metric.value)}
          </span>
        ) : (
          <span className="flex flex-col gap-0.5" data-testid={`${testId}-unavailable`}>
            <span className="text-lg font-semibold text-muted-foreground">Not available</span>
            <span className="text-xs text-muted-foreground">{WHY_UNAVAILABLE[metric.reason ?? ''] ?? 'This number cannot be counted yet'}</span>
          </span>
        )}
        {children}
      </CardContent>
    </Card>
  );
}

/** Won value per currency, each on its own line; deals without an amount are counted, not added as 0. */
function WonValue({ value }: { value: NonNullable<DashboardData['totals']['wonValue']> }) {
  if (value.byCurrency.length === 0 && value.withoutValue === 0) return null;
  return (
    <ul className="flex flex-col gap-0.5 text-sm" aria-label="Won value by currency" data-testid="won-value">
      {value.byCurrency.map((c) => (
        <li key={c.currency ?? 'none'} className="font-medium text-mono">
          {formatMoney(c.cents, c.currency)}
          <span className="font-normal text-muted-foreground">
            {' '}
            · {formatCount(c.deals)} {c.deals === 1 ? 'deal' : 'deals'}
          </span>
        </li>
      ))}
      {value.withoutValue > 0 ? (
        <li className="text-muted-foreground">
          {formatCount(value.withoutValue)} {value.withoutValue === 1 ? 'deal' : 'deals'} without a value
        </li>
      ) : null}
    </ul>
  );
}

export function ResultsSkeleton() {
  return (
    <div className="grid grid-cols-2 gap-5 lg:grid-cols-4" data-testid="results-loading">
      {[0, 1, 2, 3].map((i) => (
        <Skeleton key={i} className="h-28 w-full" />
      ))}
    </div>
  );
}

/** The four results for the selected range: people contacted, who replied, meetings, deals won. */
export function Results({ totals }: { totals: DashboardData['totals'] }) {
  return (
    <section aria-label="Results" className="grid grid-cols-2 gap-5 lg:grid-cols-4" data-testid="results">
      <Tile label="People contacted" metric={totals.contacted} testId="result-contacted" />
      <Tile label="People who replied" metric={totals.replied} testId="result-replied" />
      <Tile label="Meetings booked" metric={totals.meetings} testId="result-meetings" />
      <Tile label="Deals won" metric={totals.won} testId="result-won">
        {totals.won.available && totals.wonValue ? <WonValue value={totals.wonValue} /> : null}
      </Tile>
    </section>
  );
}
