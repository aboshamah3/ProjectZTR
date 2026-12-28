'use client';

import { useId, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { COUNTRIES, type JsonSchema } from '@ztr/sdk';
import { SchemaForm } from '@/components/renderer/schema-form';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { errorText } from '../../../components/util';
import { MAX_ITEMS, total, usd, useOverLimit, useToolWrite, usesSlots, type Account, type Offer, type Purchase } from './data';

/** The purchase needs a higher spend limit: says so, and where a person raises it. It never offers to raise it here. */
function LimitNote({ limit, children }: { limit: string; children: ReactNode }) {
  return (
    <p className="text-sm text-destructive" role="alert" data-testid="buy-limit">
      {children} Raise the {limit} limit in{' '}
      <Link href="/settings/sending" className="font-medium underline">
        Sending &amp; approvals
      </Link>{' '}
      first.
    </p>
  );
}

function BuyError({ error }: { error: Error }) {
  const e = error as { code?: unknown; details?: { reason?: unknown } | null };
  if (e.code === 'budget_exceeded') {
    const limit = e.details?.reason === 'per_month' ? 'monthly' : 'daily';
    return <LimitNote limit={limit}>{`Nothing was bought: this may cost more than your ${limit} spend limit has left.`}</LimitNote>;
  }
  return (
    <p className="text-sm text-destructive" role="alert">
      {errorText(error, 'The answer did not arrive. Look at your orders before you try again.')}
    </p>
  );
}

/** What a purchase costs now and later, then what stands in its way: always above the button that buys. */
function Costs({ account, now, nowText, later, error }: { account: Account; now: number; nowText: string; later: ReactNode; error: Error | null }) {
  const over = useOverLimit(now);
  const missing = account.balanceUsd === null ? 0 : total([now - account.balanceUsd]);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-1 rounded-lg bg-muted/60 px-4 py-3 text-sm" data-testid="buy-total">
        <p className="font-medium text-foreground">{nowText}</p>
        <p className="text-secondary-foreground">{later}</p>
      </div>
      {error ? (
        <BuyError error={error} />
      ) : over ? (
        <LimitNote limit={over.limit}>{`This costs more than your ${over.limit} spend limit has left (${usd(over.leftUsd)}).`}</LimitNote>
      ) : missing > 0 ? (
        <p className="text-sm text-destructive" role="alert" data-testid="buy-balance">
          {`Your ${account.name} balance is ${usd(missing)} too low. `}
          <a href={account.payAt} target="_blank" rel="noopener noreferrer" className="font-medium underline">
            Add money at {account.name}
          </a>
        </p>
      ) : null}
    </div>
  );
}

/** Whether the button may be pressed: the limits and the balance have room. */
function useRoom(account: Account, now: number): boolean {
  const over = useOverLimit(now);
  return over === null && (account.balanceUsd === null || now <= account.balanceUsd);
}

function BuyDialog({ title, description, onClose, pending, form, canBuy, submitLabel, costs, children }: {
  title: string;
  description: string;
  onClose: () => void;
  pending: boolean;
  /** The id of the form the button submits. */
  form: string;
  canBuy: boolean;
  submitLabel: string;
  costs: ReactNode;
  children: ReactNode;
}) {
  return (
    <Dialog open onOpenChange={(o) => (o || pending ? undefined : onClose())}>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] max-w-xl gap-0 overflow-hidden p-0 max-sm:inset-0 max-sm:h-dvh max-sm:max-h-none max-sm:max-w-none max-sm:translate-none max-sm:border-0"
        data-testid="buy-dialog"
        // A click beside the dialog never throws away what was typed.
        onInteractOutside={(e) => e.preventDefault()}
      >
        <header className="flex shrink-0 flex-col gap-1.5 border-b border-border px-5 py-5 pe-12 sm:px-6 sm:pe-12">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6">{children}</div>
        <footer className="flex shrink-0 flex-col gap-4 border-t border-border px-5 py-4 sm:px-6">
          {costs}
          <div className="flex justify-end gap-2.5 max-sm:*:flex-1">
            <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
              Cancel
            </Button>
            <Button type="submit" form={form} disabled={pending || !canBuy}>
              {pending ? 'Buying...' : submitLabel}
            </Button>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

const text = (title: string, maxLength: number, more: Record<string, unknown> = {}) => ({ type: 'string', title, minLength: 1, maxLength, ...more });
/** Who the domains are registered to: the tool's `registrant`. */
const REGISTRANT = {
  type: 'object',
  properties: {
    firstName: text('First name', 60),
    lastName: text('Last name', 60),
    organization: text('Company', 120),
    email: text('Email', 254, { format: 'email', description: 'The domain registry may write to this address to confirm it.' }),
    phone: text('Phone', 16, { pattern: '^\\+[1-9]\\d{6,14}$', description: 'With the country code and no spaces, such as +15555550123.' }),
    address: text('Street and number', 200),
    city: text('City', 100),
    region: text('State or region', 100, { description: 'Repeat the city where there is none.' }),
    postalCode: text('Postal code', 20),
    country: { type: 'string', title: 'Country', 'x-options': { kind: 'static', items: COUNTRIES } },
  },
  required: ['firstName', 'lastName', 'email', 'phone', 'address', 'city', 'region', 'postalCode', 'country'],
} as unknown as JsonSchema;

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function BuyDomainsDialog({ account, offers, onClose, onBought }: { account: Account; offers: readonly Offer[]; onClose: () => void; onBought: (r: Purchase) => void }) {
  const form = useId();
  const buy = useToolWrite<Purchase>('mailbox_providers.domains.buy');
  const now = total(offers.map((o) => o.priceUsd ?? 0));
  const room = useRoom(account, now);
  const label = count(offers.length, 'domain', 'domains');
  const it = offers.length === 1 ? 'it' : 'them';
  const renewals = offers.map((o) => o.renewalUsd);
  const yearly = renewals.every((r) => r !== null) ? `about ${usd(total(renewals as number[]))} a year` : 'a yearly price';
  return (
    <BuyDialog
      title={`Buy ${label}`}
      description={`Bought at ${account.name} for one year: ${offers.map((o) => o.domain).join(', ')}. A domain is not refunded.`}
      onClose={onClose}
      pending={buy.isPending}
      form={form}
      canBuy={room}
      submitLabel={`Buy ${label} for ${usd(now)}`}
      costs={
        <Costs
          account={account}
          now={now}
          nowText={`${usd(now)} now, from your ${account.name} balance`}
          later={`Nothing every month. To keep ${it} after the first year, ${account.name} charges ${yearly}, outside the spend limits here.`}
          error={buy.error}
        />
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h3 className="text-sm font-semibold text-mono">Who owns the {offers.length === 1 ? 'domain' : 'domains'}</h3>
          <p className="text-sm text-secondary-foreground">{`A domain is registered to a real person or company. These details go to ${account.name} and to the domain registry.`}</p>
        </div>
        <SchemaForm
          id={form}
          hideSubmit
          submitLabel="Buy"
          schema={REGISTRANT}
          pending={buy.isPending}
          onSubmit={async (registrant) => {
            if (buy.isPending || !room) return;
            // The total shown is the most it may cost: a price that rose since buys nothing.
            const r = await buy.mutateAsync({ providerId: account.providerId, domains: offers.map((o) => o.domain), registrant, maxUsd: now }).catch(() => null);
            if (r) onBought(r);
          }}
        />
      </div>
    </BuyDialog>
  );
}

interface Person {
  address: string;
  firstName: string;
  lastName: string;
}
const EMPTY: Person = { address: '', firstName: '', lastName: '' };
const PLATFORM: Record<string, string> = { google: 'Google', microsoft: 'Microsoft' };

export function BuyMailboxesDialog({ account, onClose, onBought }: { account: Account; onClose: () => void; onBought: (r: Purchase) => void }) {
  const form = useId();
  const buy = useToolWrite<Purchase>('mailbox_providers.mailboxes.buy');
  const [people, setPeople] = useState<Person[]>([EMPTY]);
  const [platform, setPlatform] = useState(account.mailboxPrices[0]?.platform ?? '');
  const slots = usesSlots(account);
  const price = account.mailboxPrices.find((p) => p.platform === platform)?.usd ?? 0;
  const monthly = total(people.map(() => price));
  const now = slots ? 0 : monthly;
  const room = useRoom(account, now);
  const label = count(people.length, 'mailbox', 'mailboxes');
  const set = (i: number, change: Partial<Person>) => setPeople((all) => all.map((p, j) => (j === i ? { ...p, ...change } : p)));

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (buy.isPending || !room) return;
    const mailboxes = people.map((p) => ({ address: p.address.trim(), firstName: p.firstName.trim(), lastName: p.lastName.trim() }));
    const r = await buy.mutateAsync({ providerId: account.providerId, ...(platform in PLATFORM ? { platform } : {}), mailboxes, maxUsd: now }).catch(() => null);
    if (r) onBought(r);
  }

  return (
    <BuyDialog
      title={slots ? `Create mailboxes at ${account.name}` : `Buy mailboxes at ${account.name}`}
      description={`On domains that are ready in your ${account.name} account, with the name people see when you write to them.`}
      onClose={onClose}
      pending={buy.isPending}
      form={form}
      canBuy={room}
      submitLabel={slots ? `Create ${label}` : `Buy ${label} for ${usd(now)}`}
      costs={
        <Costs
          account={account}
          now={now}
          nowText={slots ? `Nothing now: ${label} from the slots you pay for at ${account.name}` : `${usd(now)} now, from your ${account.name} balance`}
          later={
            slots
              ? `${account.name} charges the slots every month (about ${usd(monthly)} for ${label}) until you give them up there, outside the spend limits here.`
              : `Then ${usd(monthly)} every month until you cancel. ${account.name} charges that itself, outside the spend limits here.`
          }
          error={buy.error}
        />
      }
    >
      <form id={form} onSubmit={submit} className="flex flex-col gap-4">
        {account.mailboxPrices.length > 1 ? (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 text-sm font-medium">Kind of mailbox</legend>
            <RadioGroup value={platform} onValueChange={setPlatform} className="flex flex-wrap gap-x-5 gap-y-2">
              {account.mailboxPrices.map((p) => (
                <span key={p.platform} className="flex items-center gap-2">
                  <RadioGroupItem value={p.platform} id={`${form}-${p.platform}`} />
                  <Label htmlFor={`${form}-${p.platform}`}>{`${PLATFORM[p.platform] ?? p.platform}, ${usd(p.usd)} a month`}</Label>
                </span>
              ))}
            </RadioGroup>
            {platform === 'microsoft' ? <p className="text-xs text-muted-foreground">You connect a Microsoft mailbox with the Microsoft sign-in.</p> : null}
          </fieldset>
        ) : null}
        {people.map((p, i) => (
          <fieldset key={i} className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-2">
            <legend className="px-1 text-sm font-medium">{people.length === 1 ? 'Mailbox' : `Mailbox ${i + 1}`}</legend>
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <Label htmlFor={`${form}-a${i}`}>Address</Label>
              <Input id={`${form}-a${i}`} type="email" placeholder="ada@your-domain.com" value={p.address} onChange={(e) => set(i, { address: e.target.value })} autoComplete="off" required />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${form}-f${i}`}>First name</Label>
              <Input id={`${form}-f${i}`} maxLength={60} value={p.firstName} onChange={(e) => set(i, { firstName: e.target.value })} autoComplete="off" required />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${form}-l${i}`}>Last name</Label>
              <Input id={`${form}-l${i}`} maxLength={60} value={p.lastName} onChange={(e) => set(i, { lastName: e.target.value })} autoComplete="off" required />
            </div>
            {people.length > 1 ? (
              <Button type="button" variant="ghost" size="sm" className="justify-self-start" onClick={() => setPeople((all) => all.filter((_, j) => j !== i))}>
                {`Remove mailbox ${i + 1}`}
              </Button>
            ) : null}
          </fieldset>
        ))}
        {people.length < MAX_ITEMS ? (
          <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setPeople((all) => [...all, EMPTY])}>
            Add another mailbox
          </Button>
        ) : null}
      </form>
    </BuyDialog>
  );
}
