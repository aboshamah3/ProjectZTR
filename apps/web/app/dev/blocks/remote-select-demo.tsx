'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ZtrError, type ErrorCode, type FieldOptions } from '@ztr/sdk';
import { useState } from 'react';
import { RemoteSelect, type RemoteSelectProps } from '@/components/blocks/remote-select';
import { optionsKey, type OptionsScope } from '@/lib/ztr/options';

const countries: FieldOptions = {
  kind: 'static',
  items: [
    { value: 'US', label: 'United States' },
    { value: 'GB', label: 'United Kingdom' },
    { value: 'DE', label: 'Germany' },
    { value: 'FR', label: 'France' },
    { value: 'AE', label: 'United Arab Emirates' },
  ],
};
const titles: FieldOptions = {
  kind: 'static',
  items: [
    { value: 'ceo', label: 'CEO' },
    { value: 'cro', label: 'CRO' },
    { value: 'head-of-sales', label: 'Head of Sales' },
  ],
  allowCustom: true,
};
const campaigns: FieldOptions = { kind: 'provider', resource: 'campaigns' };
const byAccount: FieldOptions = { kind: 'provider', resource: 'campaigns', dependsOn: { accountId: 'account' } };
const connected: OptionsScope = { toolId: 'linkedin-outreach', providerId: 'heyreach', connectionRev: 'demo' };

const FORCED: { label: string; code: ErrorCode; providerId: string }[] = [
  { label: 'needs_key', code: 'needs_key', providerId: 'demo-needs-key' },
  { label: 'auth_expired', code: 'auth_expired', providerId: 'demo-auth-expired' },
  { label: 'unavailable', code: 'unavailable', providerId: 'demo-unavailable' },
  { label: 'forbidden', code: 'forbidden', providerId: 'demo-forbidden' },
];

/**
 * A query cache seeded with one failed list per error state, so each picker shows its state without a
 * vendor. retryOnMount is off so the seeded error stays; "Try again" still asks core for real.
 */
function seededClient(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  for (const f of FORCED) {
    const scope = { ...connected, providerId: f.providerId };
    const query = client.getQueryCache().build(client, { queryKey: optionsKey(campaigns, scope, '', {}) });
    query.setState({ status: 'error', error: new ZtrError(f.code, f.code), fetchStatus: 'idle', errorUpdatedAt: Date.now() });
  }
  const emptyScope = { ...connected, providerId: 'demo-empty' };
  client.setQueryData(optionsKey(campaigns, emptyScope, '', {}), { pages: [{ items: [], nextCursor: null }], pageParams: [undefined] });
  return client;
}

function Demo({ title, ...props }: { title: string } & Omit<RemoteSelectProps, 'value' | 'onChange'>) {
  const [value, setValue] = useState<RemoteSelectProps['value']>(props.multiple ? [] : null);
  return (
    <div className="grid gap-1.5">
      <span className="text-xs font-medium text-muted-foreground">{title}</span>
      <RemoteSelect {...props} value={value} onChange={setValue} />
      <code className="truncate text-xs text-muted-foreground">{JSON.stringify(value)}</code>
    </div>
  );
}

/** The `/dev/blocks` RemoteSelect section: static lists, and one picker forced into each state. */
export function RemoteSelectDemo() {
  const [client] = useState(seededClient);
  const [reconnects, setReconnects] = useState(0);
  return (
    <QueryClientProvider client={client}>
      <div className="grid w-full max-w-xl gap-5">
        <Demo title="Static, single" source={countries} scope={{}} multiple={false} placeholder="Choose a country" />
        <Demo title="Static, multiple, allowCustom" source={titles} scope={{}} multiple placeholder="Choose job titles" />
        <Demo
          title="Waiting for a dependency"
          source={byAccount}
          scope={connected}
          multiple={false}
          deps={{ accountId: undefined }}
          dependencyLabels={{ accountId: 'Account' }}
          vendorLabel="HeyReach"
        />
        <Demo
          title="Nothing at the vendor"
          source={campaigns}
          scope={{ ...connected, providerId: 'demo-empty' }}
          multiple={false}
          vendorLabel="HeyReach"
        />
        {FORCED.map((f) => (
          <Demo
            key={f.code}
            title={`Error: ${f.label}${f.code === 'auth_expired' ? ` (Reconnect pressed ${reconnects} times)` : ''}`}
            source={campaigns}
            scope={{ ...connected, providerId: f.providerId }}
            multiple={false}
            vendorLabel="HeyReach"
            onReconnect={() => setReconnects((n) => n + 1)}
          />
        ))}
        <Demo
          title="Error: other (no connected provider)"
          source={campaigns}
          scope={{ toolId: 'linkedin-outreach' }}
          multiple={false}
          vendorLabel="HeyReach"
        />
      </div>
    </QueryClientProvider>
  );
}
