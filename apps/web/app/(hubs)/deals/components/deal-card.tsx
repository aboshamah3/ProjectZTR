'use client';

import { ChevronDown, Clock9 } from 'pulsoicon-react';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { cn } from '@/lib/utils';
import type { Deal } from './deals-data';

export type { Deal };

/** An amount in its own currency; never converted or added to another currency. */
export function formatMoney(cents: number, currency: string | null): string {
  const code = currency ?? 'USD';
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: code,
      maximumFractionDigits: cents % 100 === 0 ? 0 : 2,
    }).format(cents / 100);
  } catch {
    return `${(cents / 100).toLocaleString('en-US')} ${code}`;
  }
}

/** A deal's value, or "No value yet" when none was given (zero is a value). */
export function dealValue(d: Pick<Deal, 'valueCents' | 'currency'>): string {
  return d.valueCents == null ? 'No value yet' : formatMoney(d.valueCents, d.currency);
}

/** Time since the deal last changed (a move or edit stamps `updatedAt`): "32m", "5h", "3d". */
export function timeInStage(updatedAt: Date | string, now = Date.now()): { short: string; long: string } {
  const mins = Math.max(0, Math.floor((now - new Date(updatedAt).getTime()) / 60_000));
  if (mins < 60) return { short: `${mins}m`, long: `${mins} ${mins === 1 ? 'minute' : 'minutes'}` };
  const hours = Math.floor(mins / 60);
  if (hours < 24) return { short: `${hours}h`, long: `${hours} ${hours === 1 ? 'hour' : 'hours'}` };
  const days = Math.floor(hours / 24);
  return { short: `${days}d`, long: `${days} ${days === 1 ? 'day' : 'days'}` };
}

export const formatDate = (v: string | Date) => new Date(v).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

/** The card's heading: the company, or the deal's title when there is no company. */
export function dealHeading(d: Pick<Deal, 'organizationName' | 'title'>): string {
  return d.organizationName ?? d.title;
}

/**
 * The deal's title, when the heading is the company and the title says which of several deals of
 * that company this is (or the company has only this deal but the title adds something).
 */
export function distinguishingTitle(d: Pick<Deal, 'organizationName' | 'title'>, sameCompanyDeals: number): string | null {
  if (!d.organizationName) return null;
  if (d.title.trim().toLowerCase() === d.organizationName.trim().toLowerCase()) return null;
  return sameCompanyDeals > 1 ? d.title : null;
}

interface Props {
  deal: Deal;
  /** How many loaded deals share this deal's company (the title shows when more than one). */
  sameCompanyDeals: number;
  /** The deal's stage name, shown in the expanded part. */
  stageName: string | null;
  expanded: boolean;
  onExpandedChange: (open: boolean) => void;
  /** Opens the deal's modal. */
  onDetails: () => void;
  /** The board's drag grip, before the heading (absent for a member or outside the board). */
  dragHandle?: React.ReactNode;
  now?: number;
}

/**
 * A deal card: company or deal name, contact, value in its own currency and time in stage. The
 * heading is a button that expands short details inside the column; "Details" opens the deal's
 * modal with its history and edit controls. On the board an editor also gets a drag grip.
 */
export function DealCard({ deal, sameCompanyDeals, stageName, expanded, onExpandedChange, onDetails, dragHandle, now = Date.now() }: Props) {
  const heading = dealHeading(deal);
  const title = distinguishingTitle(deal, sameCompanyDeals);
  const time = timeInStage(deal.updatedAt, now);
  const detailsId = `deal-more-${deal.id}`;
  return (
    <Collapsible open={expanded} onOpenChange={onExpandedChange} asChild>
      <article
        className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3 shadow-xs"
        data-testid="deal-card"
        aria-label={heading}
      >
        <div className="flex min-w-0 items-start gap-1">
        {dragHandle}
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className={cn(
              'group -m-1.5 flex min-w-0 flex-1 items-start gap-2 rounded-md p-1.5 text-start outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/30',
              dragHandle ? 'ms-0' : null,
            )}
            aria-controls={detailsId}
            data-testid="deal-card-toggle"
          >
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="line-clamp-2 break-words text-sm font-semibold text-mono" dir="auto">
                {heading}
              </span>
              {title ? (
                <span className="truncate text-xs text-secondary-foreground" dir="auto" data-testid="deal-title">
                  {title}
                </span>
              ) : null}
              <span className={cn('truncate text-xs', deal.personName ? 'text-secondary-foreground' : 'text-muted-foreground')} dir="auto">
                {deal.personName ?? 'No contact'}
              </span>
            </span>
            <ChevronDown
              className={cn('mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform', expanded && 'rotate-180')}
              animated={false}
              aria-hidden
            />
            <span className="sr-only">{expanded ? 'Hide details' : 'Show details'}</span>
          </button>
        </CollapsibleTrigger>
        </div>
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span
            className={cn('truncate text-sm', deal.valueCents == null ? 'text-muted-foreground' : 'font-semibold text-mono')}
            data-testid="deal-value"
          >
            {dealValue(deal)}
          </span>
          <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground" title={`${time.long} in this stage`}>
            <Clock9 className="size-3.5" animated={false} aria-hidden />
            <span className="sr-only">In this stage for </span>
            {time.short}
          </span>
        </div>
        <CollapsibleContent id={detailsId} data-testid="deal-card-details">
          <dl className="flex flex-col gap-1.5 border-t border-border pt-2 text-xs">
            <Row label="Deal">
              <span className="break-words" dir="auto">
                {deal.title}
              </span>
            </Row>
            <Row label="Company">{deal.organizationName ? <span dir="auto">{deal.organizationName}</span> : 'None'}</Row>
            <Row label="Contact">{deal.personName ? <span dir="auto">{deal.personName}</span> : 'None'}</Row>
            {stageName ? <Row label="Stage">{stageName}</Row> : null}
            <Row label="In stage">{time.long}</Row>
            <Row label="Created">{formatDate(deal.createdAt)}</Row>
          </dl>
          <Button variant="outline" size="sm" className="mt-2.5 w-full" onClick={onDetails}>
            Details
          </Button>
        </CollapsibleContent>
      </article>
    </Collapsible>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 justify-between gap-2">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-end text-secondary-foreground">{children}</dd>
    </div>
  );
}
