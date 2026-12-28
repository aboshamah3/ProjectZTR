'use client';

import { useId, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { PanelError } from '@/components/renderer/format';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { useRunAction } from '@/lib/ztr/query';
import { useReturnTo } from '../../../components/return-to';
import { errorText, newKey } from '../../../components/util';
import { BuyDomainsDialog, BuyMailboxesDialog } from './buy-dialogs';
import { MAX_ITEMS, total, usd, useToolRead, useToolWrite, usesSlots, type Account, type Offer, type Order, type Purchase } from './data';

const PRICE_NAME: Record<string, string> = { google: 'Google mailbox', microsoft: 'Microsoft mailbox', smtp: 'Mailbox' };

/** How long one price lasts. A quarterly account pays three months at once, so its price is no monthly one. */
const PRICE_FOR: Record<string, string> = { monthly: 'a month', quarterly: 'every 3 months', yearly: 'a year' };

function AccountLine({ account }: { account: Account }) {
  const every = PRICE_FOR[account.billingCycle ?? 'monthly'];
  return (
    <div className="flex flex-col gap-1 rounded-lg bg-muted/60 px-4 py-3 text-sm" data-testid="provision-account">
      <p className={account.ready ? 'text-foreground' : 'text-destructive'}>{account.message}</p>
      {every && account.mailboxPrices.length > 0 ? (
        <p className="text-secondary-foreground">{account.mailboxPrices.map((p) => `${PRICE_NAME[p.platform] ?? p.platform}: ${usd(p.usd)} ${every}`).join(' · ')}</p>
      ) : null}
      <a href={account.payAt} target="_blank" rel="noopener noreferrer" className="self-start text-primary-accent underline">
        Open {account.name}
      </a>
    </div>
  );
}

function DomainSearch({ account, onBought }: { account: Account; onBought: (r: Purchase) => void }) {
  const id = useId();
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<Offer[]>([]);
  const [buying, setBuying] = useState(false);
  const found = useToolRead<{ domains: Offer[] }>('mailbox_providers.domains.search', { providerId: account.providerId, query }, { enabled: query !== '' });
  const search = (e: FormEvent) => {
    e.preventDefault();
    if (typed.trim().length >= 2) setQuery(typed.trim());
  };
  const toggle = (o: Offer, on: boolean) => setChosen((all) => (on ? [...all, o] : all.filter((x) => x.domain !== o.domain)));
  const rows = found.data?.domains ?? [];
  // Chosen in an earlier search: still shown, so nothing is bought out of sight.
  const shown = [...chosen.filter((c) => !rows.some((r) => r.domain === c.domain)), ...rows];

  return (
    <section className="flex flex-col gap-3" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="text-sm font-semibold text-mono">
        Find a domain
      </h3>
      <form onSubmit={search} className="flex gap-2">
        <Input aria-label="A word or a domain name" placeholder="acme or acme.com" maxLength={100} value={typed} onChange={(e) => setTyped(e.target.value)} />
        <Button type="submit" variant="outline" disabled={typed.trim().length < 2 || found.isFetching}>
          {found.isFetching ? 'Searching...' : 'Search'}
        </Button>
      </form>
      {found.isError ? <PanelError error={found.error} title="Couldn't search domains" /> : null}
      {found.data && rows.length === 0 ? <p className="text-sm text-muted-foreground">No domain found. Try another word.</p> : null}
      {shown.length > 0 ? (
        <ul className="flex flex-col divide-y divide-border rounded-lg border border-border" aria-label="Domains found" data-testid="domain-results">
          {shown.map((o) => {
            const on = chosen.some((c) => c.domain === o.domain);
            const pick = o.canBuy && o.priceUsd !== null;
            return (
              <li key={o.domain} className="flex items-center gap-3 px-3 py-2.5 text-sm">
                {pick ? (
                  <Checkbox id={`${id}-${o.domain}`} checked={on} disabled={!on && chosen.length >= MAX_ITEMS} onCheckedChange={(v) => toggle(o, v === true)} />
                ) : null}
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <Label htmlFor={pick ? `${id}-${o.domain}` : undefined} className="break-all font-normal">
                    {o.domain}
                  </Label>
                  {o.note && account.buysDomains ? <span className="text-xs text-muted-foreground">{o.note}</span> : null}
                </div>
                {o.available && o.priceUsd !== null ? <span className="shrink-0 text-secondary-foreground">{`${usd(o.priceUsd)} for a year`}</span> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {account.buysDomains ? (
        chosen.length > 0 ? (
          <Button size="sm" className="self-start" disabled={!account.ready} onClick={() => setBuying(true)}>
            {`Buy ${chosen.length === 1 ? '1 domain' : `${chosen.length} domains`}, ${usd(total(chosen.map((c) => c.priceUsd ?? 0)))}...`}
          </Button>
        ) : null
      ) : (
        <p className="text-sm text-secondary-foreground">
          <a href={account.payAt} target="_blank" rel="noopener noreferrer" className="text-primary-accent underline">
            Buy domains at {account.name}
          </a>
          , then create the mailboxes here.
        </p>
      )}
      {buying ? (
        <BuyDomainsDialog
          account={account}
          offers={chosen}
          onClose={() => setBuying(false)}
          onBought={(r) => {
            setBuying(false);
            setChosen([]);
            onBought(r);
          }}
        />
      ) : null}
    </section>
  );
}

function OrderRow({ order: o, account }: { order: Order; account: Account }) {
  const { markConnected } = useReturnTo();
  const connect = useRunAction('mailboxes.connect_bought');
  const cancel = useToolWrite<{ message: string }>('mailbox_providers.mailboxes.cancel');
  const [asking, setAsking] = useState(false);
  const canCancel = o.kind === 'mailbox' && o.reference !== null && (o.state === 'pending' || o.state === 'active');
  const microsoft = o.state === 'active' && o.platform === 'microsoft' && !o.connected;
  const meta = [o.kind === 'domain' ? 'Domain' : 'Mailbox', o.costUsd === null ? null : usd(o.costUsd), new Date(o.orderedAt).toLocaleDateString()].filter(Boolean).join(' · ');
  return (
    <li className="flex flex-col gap-2 px-3 py-3 text-sm" data-testid={`order-${o.name}`}>
      <div className="flex flex-col gap-0.5">
        <span className="break-all font-medium text-foreground">{o.name}</span>
        <span className={o.state === 'unclear' || o.state === 'failed' ? 'text-destructive' : 'text-secondary-foreground'} data-testid="order-state">
          {o.stateText}
        </span>
        <span className="text-xs text-muted-foreground">{meta}</span>
      </div>
      {o.canConnect || microsoft || canCancel ? (
        <div className="flex flex-wrap items-center gap-2">
          {o.canConnect ? (
            <Button
              size="sm"
              disabled={connect.isPending}
              onClick={() =>
                connect.mutate(
                  { input: { providerId: o.providerId, reference: o.reference! }, idempotencyKey: newKey() },
                  {
                    onSuccess: (m) => {
                      if (m.status === 'active') toast.success(`${m.address} is connected.`);
                      else toast.warning(`${m.address} is connected but paused, because its domain is not set up for sending yet. The Mailboxes card says what is missing.`);
                      markConnected();
                    },
                    onError: (e) => toast.error(errorText(e)),
                  },
                )
              }
            >
              {connect.isPending ? 'Connecting...' : 'Connect to ZTR'}
            </Button>
          ) : null}
          {microsoft ? (
            <Button size="sm" asChild>
              <Link href="/settings/tools/mailboxes">Go to the Microsoft sign-in</Link>
            </Button>
          ) : null}
          {canCancel ? (
            <Button size="sm" variant="outline" disabled={cancel.isPending} onClick={() => setAsking(true)} aria-label={`Cancel ${o.name}`}>
              {cancel.isPending ? 'Cancelling...' : 'Cancel mailbox'}
            </Button>
          ) : null}
        </div>
      ) : null}
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Cancel ${o.name}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {usesSlots(account)
                ? `${account.name} deletes the mailbox at once, with its mail. Its slot stays, and stays paid, until you give it up at ${account.name}.`
                : `The mailbox works until the end of the month you paid for, then it stops, with its mail. ${account.name} does not charge it again.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() =>
                cancel.mutate(
                  { providerId: o.providerId, reference: o.reference, confirm: true },
                  { onSuccess: (r) => toast.success(r.message), onError: (e) => toast.error(errorText(e)) },
                )
              }
            >
              Cancel mailbox
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}

/** What the last purchase did, with every item that was not simply bought. */
function PurchaseNote({ result }: { result: Purchase }) {
  const rest = result.items.filter((i) => i.message !== null);
  return (
    <div role="status" className="flex flex-col gap-1.5 rounded-lg border border-border px-4 py-3 text-sm" data-testid="purchase-result">
      <p className="text-foreground">{result.message}</p>
      {rest.length > 0 ? (
        <ul className="flex flex-col gap-1 text-secondary-foreground">
          {rest.map((i) => (
            <li key={i.name}>{`${i.name}: ${i.message}`}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * Buying domains and mailboxes at one connected mailbox provider, inside its open card: the account
 * there, a domain search with prices, the purchase dialogs, and the orders. Web code, not declared
 * panels: a panel has no search field, no running total, no button on some rows only, and may not call
 * core's `mailboxes.connect_bought`. Everything runs through the tool's own actions, so core's limits
 * and rules hold; a password never comes here.
 */
export function ProvisionPanel({ providerId, name }: { providerId: string; name: string }) {
  const id = useId();
  const [buying, setBuying] = useState(false);
  const [result, setResult] = useState<Purchase | null>(null);
  const status = useToolRead<{ providers: Account[] }>('mailbox_providers.status', { providerId });
  const orders = useToolRead<{ orders: Order[] }>(
    'mailbox_providers.orders.list',
    { providerId },
    // Core looks at the provider every few minutes while something is on its way.
    { every: (d) => (d?.orders.some((o) => o.state === 'pending' || o.state === 'buying') ? 60_000 : false) },
  );
  const account = status.data?.providers[0];

  if (status.isError) return <PanelError error={status.error} title={`Couldn't read your ${name} account`} />;
  if (status.isPending) return <Skeleton className="h-40 w-full" />;
  if (!account) return null;
  const list = orders.data?.orders ?? [];

  return (
    <div className="flex flex-col gap-5 border-t border-border pt-4" data-testid="provision-panel">
      <AccountLine account={account} />
      {result ? <PurchaseNote result={result} /> : null}
      <DomainSearch account={account} onBought={setResult} />
      <section className="flex flex-col items-start gap-2" aria-labelledby={`${id}-boxes`}>
        <h3 id={`${id}-boxes`} className="text-sm font-semibold text-mono">
          Mailboxes
        </h3>
        <p className="text-sm text-secondary-foreground">On a domain that is ready. You see the total before you buy.</p>
        <Button size="sm" variant="outline" disabled={!account.ready || account.mailboxPrices.length === 0} onClick={() => setBuying(true)}>
          {usesSlots(account) ? 'Create mailboxes...' : 'Buy mailboxes...'}
        </Button>
      </section>
      <section className="flex flex-col gap-2" aria-labelledby={`${id}-orders`}>
        <h3 id={`${id}-orders`} className="text-sm font-semibold text-mono">
          Orders
        </h3>
        {orders.isError ? (
          <PanelError error={orders.error} title="Couldn't load your orders" />
        ) : list.length === 0 ? (
          <p className="text-sm text-muted-foreground">{orders.isPending ? 'Loading...' : 'Nothing ordered here yet.'}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
            {list.map((o) => (
              <OrderRow key={`${o.kind}:${o.name}`} order={o} account={account} />
            ))}
          </ul>
        )}
      </section>
      {buying ? (
        <BuyMailboxesDialog
          account={account}
          onClose={() => setBuying(false)}
          onBought={(r) => {
            setBuying(false);
            setResult(r);
          }}
        />
      ) : null}
    </div>
  );
}
