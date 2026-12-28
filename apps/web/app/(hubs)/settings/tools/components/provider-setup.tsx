'use client';

import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { SecretField } from '@/components/credentials/secret-field';
import { api } from '@/lib/ztr/api';
import { credentialFields, credentialPayload, type FieldValues } from '@/lib/ztr/credential-fields';
import { keyPageUrl, plainReason, vendorKeyName, type ProviderView } from '@/lib/ztr/connections';
import { useSavedCredential } from '@/lib/ztr/credentials';
import { cn } from '@/lib/utils';
import { errorText, newKey } from '../../components/util';
import { membershipStatus, primaryMembership, priceLabel, type ProviderCard } from './catalog';
import { MailboxesPanel } from './mailboxes/mailboxes-panel';
import { ToolPanel } from './tool-panel';

/** "Apify now works in 3 tools." */
function poweredText(vendorName: string, count: number): string {
  return count === 1 ? `${vendorName} now works in 1 tool.` : `${vendorName} now works in ${count} tools.`;
}

/** The price, what it covers, and the vendor's pricing page: the billing details stay inside the open card. */
function PriceDetails({ card }: { card: ProviderCard }) {
  const label = priceLabel(card.price);
  const note = card.price?.note ?? null;
  if (!label && !card.priceUrl) return null;
  return (
    <p className="text-sm text-secondary-foreground" data-testid="card-price-details">
      {note && label && note.toLowerCase().startsWith(label.toLowerCase()) ? (
        <span>{note}</span>
      ) : (
        <>
          <span className="font-medium text-foreground">{label ?? 'Price set by the provider'}</span>
          {note ? <span>{`. ${note.replace(/\.$/, '')}.`}</span> : null}
        </>
      )}
      {card.priceUrl ? (
        <>
          {' '}
          <a href={card.priceUrl} target="_blank" rel="noopener noreferrer" className="text-primary-accent underline">
            {card.price?.url ? 'Pricing' : 'Website'}
          </a>
        </>
      ) : null}
    </p>
  );
}

/**
 * The one key of a vendor several groups use, saved once as `vendor.<vendor>` (core connects and
 * checks every installed group of that vendor with it). Says which features share it before it is
 * replaced or removed.
 */
function SharedKey({ card, provider }: { card: ProviderCard; provider: ProviderView | null }) {
  const qc = useQueryClient();
  const vendor = card.vendor ?? card.id;
  const credential = vendorKeyName(vendor);
  const { saved } = useSavedCredential(credential);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const fields = credentialFields(provider?.credentialSchema ?? null);
  const signup = card.memberships.find((m) => m.brand.signupUrl)?.brand.signupUrl ?? null;
  const getKey = provider ? keyPageUrl(provider) : signup;
  const states = card.memberships.map((m) => ({ m, s: membershipStatus(m) }));
  const inUse = states.filter((x) => x.s === 'active').map((x) => x.m.tool.name);
  const failed = card.memberships.find((m) => m.connection?.state === 'failed') ?? null;
  const names = card.memberships.map((m) => m.tool.name);

  async function save(values: FieldValues): Promise<string | null> {
    setNote(null);
    try {
      const res = await api.run(
        'credentials.set',
        { name: credential, kind: 'api_key', ...credentialPayload('api_key', fields, values) },
        { idempotencyKey: newKey() },
      );
      const bad = (res.tools ?? []).find((t) => t.state === 'failed');
      const active = (res.activated ?? []).length;
      if (active > 0 || !bad) {
        setNote({ ok: true, text: active > 0 ? poweredText(card.name, active) : `${card.name} key saved. Add a feature below to use it.` });
        return null;
      }
      const why = plainReason(bad.message, card.name);
      return `${why.title} ${why.todo}`;
    } catch (e) {
      return errorText(e);
    } finally {
      await qc.invalidateQueries({ queryKey: ['action'] });
    }
  }

  async function remove() {
    setNote(null);
    try {
      await api.run('credentials.delete', { name: credential }, { idempotencyKey: newKey() });
      setNote({ ok: true, text: `${card.name} key removed.` });
    } catch (e) {
      setNote({ ok: false, text: errorText(e) });
    }
    await qc.invalidateQueries({ queryKey: ['action'] });
  }

  const removeText =
    inUse.length > 0
      ? `The ${card.name} key is deleted. ${inUse.join(', ')} stop${inUse.length === 1 ? 's' : ''} using ${card.name} until a new key is saved.`
      : `The ${card.name} key is deleted. No feature uses it right now.`;
  const why = failed ? plainReason(failed.connection?.message, card.name) : null;

  return (
    <section className="flex flex-col gap-2" aria-label={`${card.name} key`} data-testid={`shared-key-${vendor}`}>
      <p className="text-sm text-secondary-foreground" data-testid="shared-key-note">
        {`One ${card.name} key serves ${names.length} features: ${names.join(', ')}. Replacing or removing it changes all of them.`}
      </p>
      <div className="max-w-md">
        <SecretField
          fields={fields}
          saved={saved !== null}
          hint={saved?.hint}
          status={failed ? 'invalid' : inUse.length > 0 ? 'valid' : 'unchecked'}
          onSave={save}
          onRemove={remove}
          saveLabel="Check & connect"
          savingLabel="Checking..."
          removeText={removeText}
          error={why && !note ? `${why.title} ${why.todo}` : null}
          extra={
            getKey ? (
              <a href={getKey} target="_blank" rel="noopener noreferrer" className="text-sm text-primary-accent underline" data-testid="vendor-get-key">
                Get a key
              </a>
            ) : undefined
          }
        />
        {note ? (
          <p role={note.ok ? 'status' : 'alert'} className={cn('mt-2 text-sm', note.ok ? 'text-green-600' : 'text-destructive')}>
            {note.text}
          </p>
        ) : null}
      </div>
    </section>
  );
}

/**
 * An open provider card: its billing details, then only this provider's connection and footer
 * (`ToolPanel`). A vendor that serves several tools shows its one key once, then one compact line per
 * tool it powers. Nothing unfolds inside the card: settings open in a dialog, the rest is in a menu.
 */
export function ProviderSetup({
  card,
  scope,
  picked,
  recommendedWhy,
  onChecking,
}: {
  card: ProviderCard;
  scope: ReadonlySet<string> | null;
  /** The card says "Our pick" with its reason: no second reason, and no "Recommended", inside it. */
  picked: boolean;
  recommendedWhy: (toolId: string) => string | null;
  onChecking: (busy: boolean) => void;
}) {
  const primary = primaryMembership(card, scope);

  if (card.kind === 'mailboxes') {
    return (
      <div className="flex flex-col gap-3" data-testid="card-setup-mailboxes">
        <MailboxesPanel mailboxes={card.mailboxes} />
      </div>
    );
  }
  if (!primary) return null;

  const shared = card.needsKey && card.memberships.length > 1;
  const whyOf = (toolId: string) => (picked ? null : recommendedWhy(toolId));
  const describe = primary.provider?.bestFor ?? (picked ? null : primary.brand.recommendedReason);

  return (
    <div className="flex flex-col gap-4" data-testid={`card-setup-${card.id}`}>
      <div className="flex flex-col gap-1">
        {describe ? <p className="text-sm text-secondary-foreground">{describe}</p> : null}
        <PriceDetails card={card} />
      </div>
      {shared ? (
        <>
          <SharedKey card={card} provider={card.memberships.find((m) => m.provider)?.provider ?? null} />
          <section className="flex flex-col gap-2" aria-label={`What ${card.name} is used for`}>
            <h3 className="text-sm font-medium text-mono">Used for</h3>
            <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
              {card.memberships.map((m) => (
                <li key={m.tool.id} data-testid={`card-feature-${m.tool.id}`}>
                  <ToolPanel
                    membership={m}
                    name={card.name}
                    logo={card.logo}
                    recommendedWhy={whyOf(m.tool.id)}
                    onChecking={onChecking}
                    row={membershipStatus(m)}
                  />
                </li>
              ))}
            </ul>
          </section>
        </>
      ) : (
        <ToolPanel membership={primary} name={card.name} logo={card.logo} recommendedWhy={whyOf(primary.tool.id)} onChecking={onChecking} />
      )}
    </div>
  );
}
