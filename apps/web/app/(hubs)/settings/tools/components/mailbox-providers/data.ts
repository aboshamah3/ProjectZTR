import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/ztr/api';
import { actionKey, useAction } from '@/lib/ztr/query';
import { newKey } from '../../../components/util';

/** The tool that buys domains and mailboxes; its card shows `ProvisionPanel` once connected. */
export const MAILBOX_PROVIDERS_TOOL = 'mailbox-providers';
/** What one purchase may hold (the tool refuses more). */
export const MAX_ITEMS = 5;

// The tool's own answers (tools/mailbox-providers/src/index.ts); only core's actions are typed in the client.

export interface Account {
  providerId: string;
  name: string;
  ready: boolean;
  message: string;
  balanceUsd: number | null;
  /** How often the account pays: a price in `mailboxPrices` is for that long. Null where slots are billed every month. */
  billingCycle: string | null;
  mailboxPrices: { platform: string; usd: number }[];
  buysDomains: boolean;
  payAt: string;
}
export interface Offer {
  domain: string;
  available: boolean;
  priceUsd: number | null;
  renewalUsd: number | null;
  canBuy: boolean;
  note: string | null;
}
export interface Order {
  providerId: string;
  kind: 'domain' | 'mailbox';
  name: string;
  platform: string | null;
  reference: string | null;
  state: 'buying' | 'unclear' | 'pending' | 'active' | 'ending' | 'ended' | 'failed';
  stateText: string;
  costUsd: number | null;
  orderedAt: string;
  connected: boolean;
  canConnect: boolean;
}
export interface Purchase {
  message: string;
  items: { name: string; result: 'bought' | 'already_yours' | 'not_bought' | 'unclear' | 'not_tried'; message: string | null }[];
}

/** Mailboxes there come out of slots bought on the provider's site, like its domains: creating one charges nothing now. */
export const usesSlots = (a: Account): boolean => !a.buysDomains;

/** `$9`, `$3.50`. */
export const usd = (n: number): string => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

/** A sum of prices in whole cents, never below the exact sum (it is also the maximum of the purchase). */
export const total = (prices: readonly number[]): number => Math.ceil(prices.reduce((a, b) => a + b, 0) * 100 - 1e-6) / 100;

/** A read action of the tool. `every`: asked again after so many milliseconds while it says so. */
export function useToolRead<T>(id: string, input: Record<string, unknown>, o: { enabled?: boolean; every?: (data: T | undefined) => number | false } = {}) {
  return useQuery<T, Error>({
    queryKey: actionKey(id, input),
    queryFn: () => api.runDynamic(id, input) as Promise<T>,
    enabled: o.enabled ?? true,
    ...(o.every ? { refetchInterval: (q) => o.every!(q.state.data) } : {}),
  });
}

/** A write action of the tool. Everything shown is read again afterwards, also when it failed: a lost answer may have changed something. */
export function useToolWrite<T>(id: string) {
  const qc = useQueryClient();
  return useMutation<T, Error, Record<string, unknown>>({
    mutationFn: (input) => api.runDynamic(id, input, { idempotencyKey: newKey() }) as Promise<T>,
    onSettled: () => qc.invalidateQueries({ queryKey: ['action'] }),
  });
}

/** What the spending limit leaves for a purchase of `costUsd`: the amount that is too low, or null (always while the limit is off). */
export function useOverLimit(costUsd: number): { limit: 'daily' | 'monthly'; leftUsd: number } | null {
  const limits = useAction('limits.get', {});
  const left = limits.data?.remaining;
  if (!left) return null;
  const micros = costUsd * 1_000_000;
  // Rounded down: never more than there is.
  const floor = (m: number) => Math.floor(m / 10_000) / 100;
  if (micros > left.dayMicros) return { limit: 'daily', leftUsd: floor(left.dayMicros) };
  if (micros > left.monthMicros) return { limit: 'monthly', leftUsd: floor(left.monthMicros) };
  return null;
}
