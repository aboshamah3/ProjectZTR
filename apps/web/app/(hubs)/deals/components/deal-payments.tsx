'use client';

import { useQuery } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { api } from '@/lib/ztr/api';
import { actionKey } from '@/lib/ztr/query';
import { REFRESH_MS } from './deals-data';

/** One row of `payments.list` (the payments tool's output). */
export interface PayLink {
  id: string;
  createdAt: string;
  description: string;
  amount: { amount: number; currency: string };
  status: 'open' | 'paid';
  provider: string;
  url: string;
  sentAt: string | null;
  paidAt: string | null;
  personId: string | null;
  dealId: string | null;
}

/** `payments.list` for one deal (read only while the payments tool shows in the app). */
export function useDealLinks(dealId: string, enabled: boolean) {
  const input = { dealId, limit: 50 };
  const q = useQuery<PayLink[], Error>({
    queryKey: actionKey('payments.list', input),
    queryFn: async () => ((await api.runDynamic('payments.list', input)) as { rows?: PayLink[] } | null)?.rows ?? [],
    enabled,
    refetchInterval: REFRESH_MS,
  });
  return { links: q.data ?? [], loading: q.isPending && enabled, error: q.error };
}

const money = (a: { amount: number; currency: string }) => {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: a.currency }).format(a.amount);
  } catch {
    return `${a.amount} ${a.currency}`;
  }
};

/** The deal's payment links and whether each is paid. Read only. */
export function DealPayments({ links, loading, error }: { links: PayLink[]; loading: boolean; error?: Error | null }) {
  return (
    <section className="flex flex-col gap-2" data-testid="deal-payments">
      <h3 className="text-sm font-semibold text-mono">Payments</h3>
      {loading ? <Skeleton className="h-10 w-full" /> : null}
      {error ? <p className="text-sm text-destructive">Couldn&apos;t load the payments.</p> : null}
      {!loading && !error && links.length === 0 ? <p className="text-sm text-muted-foreground">No payment link yet.</p> : null}
      {links.length > 0 ? (
        <ul className="flex flex-col gap-1" aria-label="Payment links">
          {links.map((l) => (
            <li key={l.id} className="flex items-center justify-between gap-2 text-sm" data-testid="payment-link">
              <span className="min-w-0 truncate">
                {money(l.amount)} · {l.description}
              </span>
              <Badge variant={l.status === 'paid' ? 'success' : 'warning'} appearance="light" size="sm">
                {l.status === 'paid' ? 'Paid' : 'Not paid yet'}
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
