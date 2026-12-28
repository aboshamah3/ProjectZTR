'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { PanelError } from '@/components/renderer/format';
import { useAction, useRunAction } from '@/lib/ztr/query';
import { api } from '@/lib/ztr/api';
import { SecretField } from '@/components/credentials/secret-field';
import type { CredentialField, FieldValues } from '@/lib/ztr/credential-fields';
import { saveCredential, useSavedCredential } from '@/lib/ztr/credentials';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
import { errorText, newKey } from '../../../components/util';

export type OAuthProvider = 'google' | 'microsoft';

/** Sends the browser to the provider's consent page (separate so tests can observe it). */
export const navigate = { to: (url: string) => window.location.assign(url) };

/**
 * Starts the provider sign-in (connect or reconnect) and leaves the page for Google or Microsoft.
 * `address` is the Microsoft login hint (the mailbox to connect).
 */
export function useOAuthAuthorize(provider: OAuthProvider) {
  const start = useRunAction('mailboxes.oauth_start');
  return {
    pending: start.isPending,
    authorize: (address?: string) =>
      start.mutate(
        { input: provider === 'microsoft' && address ? { provider, address } : { provider }, idempotencyKey: newKey() },
        { onSuccess: (r) => navigate.to(r.authorizeUrl), onError: (e) => toast.error(errorText(e)) },
      ),
  };
}

const COPY = {
  google: {
    title: 'Connect Gmail',
    loadError: "Couldn't load the Gmail setup",
    credentialName: 'google-oauth-client',
    register: (
      <>
        In your Google Cloud project, create an OAuth client of type &quot;Web application&quot; and add this authorized
        redirect URI:
      </>
    ),
    audience: 'Choose Internal (Google Workspace) if you can. Do not leave an External app on Testing, or Google ends the sign-in after 7 days.',
    scopes: 'Permissions requested: send email and read email (for reply detection), nothing else.',
    signIn: 'Sign in with the Google account to send from.',
    authorize: 'Authorize with Google',
  },
  microsoft: {
    title: 'Connect Microsoft 365',
    loadError: "Couldn't load the Microsoft 365 setup",
    credentialName: 'microsoft-oauth-client',
    register: (
      <>
        In Microsoft Entra (App registrations), register an app with a &quot;Web&quot; platform, create a client secret
        and add this redirect URI:
      </>
    ),
    audience: null,
    scopes:
      'Delegated permissions requested: Mail.Send, Mail.Read (for reply detection) and offline_access, nothing else.',
    signIn: 'Sign in with the Microsoft 365 or Outlook.com account to send from.',
    authorize: 'Authorize with Microsoft',
  },
} as const;

/** The OAuth client fields; `client_id` and `tenant_id` are stored as readable metadata, the secret encrypted. */
const FIELDS: Record<OAuthProvider, CredentialField[]> = {
  google: [
    { name: 'client_id', label: 'Client ID', required: true, secret: false },
    { name: 'client_secret', label: 'Client secret', required: true, secret: true },
  ],
  microsoft: [
    { name: 'client_id', label: 'Application (client) ID', required: true, secret: false },
    { name: 'tenant_id', label: 'Directory (tenant) ID', description: 'Or "common" for any account.', required: true, secret: false },
    { name: 'client_secret', label: 'Client secret value', required: true, secret: true },
  ],
};

/**
 * "Connect Gmail" / "Connect Microsoft 365": (1) the self-hoster registers the redirect URI on
 * their own OAuth client or app registration, (2) enters the client id and secret in the inline
 * field (`credentials.set`; stored encrypted, shown afterwards only masked), (3) authorizes with
 * the provider, which redirects back here.
 */
export function OAuthConnect({ provider, onClose }: { provider: OAuthProvider; onClose: () => void }) {
  const copy = COPY[provider];
  const info = useAction('mailboxes.oauth_info', { provider });
  const { authorize, pending } = useOAuthAuthorize(provider);
  const [address, setAddress] = useState('');
  const configured = info.data?.clientConfigured === true;
  const name = info.data?.credentialName ?? copy.credentialName;
  const { saved, refetch } = useSavedCredential(info.data ? name : null);

  async function saveClient(values: FieldValues): Promise<string | null> {
    try {
      await saveCredential(name, 'api_key', FIELDS[provider], values);
    } catch (e) {
      return errorText(e);
    }
    toast.success('OAuth client saved');
    await Promise.all([info.refetch(), refetch()]);
    return null;
  }

  async function removeClient() {
    try {
      await api.run('credentials.delete', { name }, { idempotencyKey: newKey() });
      toast.success('OAuth client removed');
    } catch (e) {
      toast.error(errorText(e));
    }
    await Promise.all([info.refetch(), refetch()]);
  }

  return (
    <Card aria-label={copy.title}>
      <CardHeader>
        <CardTitle>{copy.title}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 text-sm">
        {info.isLoading ? <Skeleton className="h-20 w-full" /> : null}
        {info.error ? <PanelError error={info.error} title={copy.loadError} /> : null}
        {info.data ? (
          <ol className="flex list-decimal flex-col gap-3 pl-5">
            <li>
              {copy.register}
              <code className="mt-1 block break-all rounded-md bg-muted px-2 py-1" data-testid="redirect-uri">
                {info.data.redirectUri ?? 'set ZTR_BASE_URL on the server first'}
              </code>
              {copy.audience ? <span className="mt-1 block">{copy.audience}</span> : null}
              <span className="mt-1 block text-muted-foreground">{copy.scopes}</span>
            </li>
            <li>
              <span className="flex flex-col gap-2">
                {configured ? 'The OAuth client is saved.' : 'Enter the client ID and secret. The secret is stored encrypted and not shown again.'}
                <SecretField
                  fields={FIELDS[provider]}
                  saved={configured}
                  hint={saved?.hint}
                  meta={isObj(saved?.meta) ? saved.meta : null}
                  status={saved?.status ?? 'unchecked'}
                  onSave={saveClient}
                  onRemove={removeClient}
                  removeText="The OAuth client is deleted. Mailboxes connected with it stop until it is saved again."
                />
              </span>
            </li>
            <li>
              <span className="flex flex-col gap-2">
                {copy.signIn}
                {provider === 'microsoft' ? (
                  <Input
                    type="email"
                    aria-label="Mailbox address"
                    placeholder="sales@yourcompany.com (optional)"
                    className="max-w-sm"
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                  />
                ) : null}
                <Button
                  variant="primary"
                  size="sm"
                  className="self-start"
                  disabled={!configured || pending}
                  onClick={() => authorize(address.trim() || undefined)}
                >
                  {copy.authorize}
                </Button>
              </span>
            </li>
          </ol>
        ) : null}
        <Button variant="ghost" size="sm" className="self-end" onClick={onClose}>
          Close
        </Button>
      </CardContent>
    </Card>
  );
}
