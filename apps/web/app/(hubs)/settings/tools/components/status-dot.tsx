import { cn } from '@/lib/utils';
import { STATUS_LABEL, type CardStatus } from './catalog';

const DOT: Record<CardStatus, string> = {
  active: 'bg-green-500',
  attention: 'bg-destructive',
  checking: 'bg-primary animate-pulse motion-reduce:animate-none',
  paused: 'bg-muted-foreground/50',
  off: 'bg-muted-foreground/40',
};

/** A small coloured dot with its label: green Active, red Needs attention, grey Not connected. */
export function StatusDot({ status, className }: { status: CardStatus; className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 text-sm whitespace-nowrap',
        status === 'attention' ? 'text-destructive' : status === 'active' ? 'text-foreground' : 'text-muted-foreground',
        className,
      )}
      data-testid="card-status"
      data-status={status}
    >
      <span className={cn('size-2 rounded-full', DOT[status])} aria-hidden />
      {STATUS_LABEL[status]}
    </span>
  );
}
