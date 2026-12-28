'use client';

import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { AlertCircle, LoaderCircleIcon, TriangleAlert } from 'pulsoicon-react';
import { BRAND } from '@ztr/sdk';
import {
  Alert,
  AlertDescription,
  AlertContent,
  AlertIcon,
  AlertTitle,
} from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { authClient } from '@/lib/ztr/auth-client';
import { Screen, ScreenTitle } from '../forms/screen';

/** Plain-words meaning of each scope core's authorization server knows. */
const SCOPE_TEXT: Record<string, string> = {
  openid: 'Confirm who you are.',
  profile: 'See your name.',
  email: 'See your email address.',
  offline_access: 'Stay connected without asking you to sign in again, also when you are away.',
  'mcp:tools': 'Use the workspace tools you are allowed to use.',
  operator: `Act as the operator of this ${BRAND.name} workspace: change settings, install and remove tools, manage members and keys, and send on your behalf.`,
};

const OPERATOR_WARNING =
  'Operator access is full control of the workspace. Only approve it for an assistant or app you trust completely; you can revoke it later.';

const NOT_ANSWERED = 'Your answer did not get through. Try again, or start the connection again from your assistant.';

const NAME_LIMIT = 60;
/** Control characters, soft hyphen, zero-width and text-direction characters. */
const UNSEEN = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g;

/**
 * The assistant picks its own name. It is rendered as text only; control and direction
 * characters are dropped and a very long one is cut.
 */
function plainName(name: string | undefined): string {
  const clean = Array.from((name ?? '').replace(UNSEEN, '').trim());
  if (clean.length === 0) return 'an assistant with no name';
  return clean.length > NAME_LIMIT ? `${clean.slice(0, NAME_LIMIT).join('')}…` : clean.join('');
}

type Params = { has(name: string): boolean; get(name: string): string | null; getAll(name: string): string[] };

/**
 * Core signs every request it sends here and names what it signed in `ba_param`. An address without that,
 * or with one of these values twice, was not made by core: it would refuse the answer, so the page does
 * not show what such an address claims. A signed value that was replaced can only be seen by core.
 */
function madeByCore(params: Params): boolean {
  const signed = params.getAll('ba_param');
  return (
    params.has('sig') &&
    ['client_id', 'redirect_uri', 'scope'].every((name) => signed.includes(name) && params.getAll(name).length === 1)
  );
}

interface ReturnAddress {
  host: string;
  /** A program on this computer: a loopback address or an app's own scheme. */
  local: boolean;
}

/**
 * Where the assistant goes after the answer. `/oauth2/public-client` does not carry it, so it is
 * the request's own `redirect_uri`, which core checked and signed (`madeByCore`).
 */
function returnAddress(params: Params): ReturnAddress | null {
  try {
    const url = new URL(params.get('redirect_uri') ?? '');
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return { host: `${url.protocol}//${url.host}`, local: true };
    }
    const local = /^(localhost|.+\.localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname);
    return { host: url.host, local };
  } catch {
    return null;
  }
}

type Client = { state: 'loading' | 'unknown' | 'failed' } | { state: 'known'; name: string };

function useClient(clientId: string) {
  const [client, setClient] = useState<Client>({ state: clientId ? 'loading' : 'unknown' });

  const load = useCallback(async () => {
    if (!clientId) return;
    setClient({ state: 'loading' });
    try {
      const { data, error } = await authClient.oauth2.publicClient({ query: { client_id: clientId } });
      if (error) setClient({ state: error.status === 404 ? 'unknown' : 'failed' });
      else if (!data) setClient({ state: 'unknown' });
      else setClient({ state: 'known', name: plainName(data.client_name) });
    } catch {
      setClient({ state: 'failed' });
    }
  }, [clientId]);

  useEffect(() => {
    void load();
  }, [load]);

  return { client, retry: load };
}

/** Nothing can be allowed: no buttons, and nothing of what the address claims. */
function Refusal({ reason }: { reason: string }) {
  return (
    <div className="space-y-5">
      <ScreenTitle>This request cannot be allowed</ScreenTitle>
      <Alert variant="destructive" appearance="light" role="alert">
        <AlertIcon>
          <AlertCircle animated={false} />
        </AlertIcon>
        <AlertContent>
          <AlertTitle>{reason}</AlertTitle>
          <AlertDescription>
            Nothing was allowed. Close this page and start the connection again from your
            assistant.
          </AlertDescription>
        </AlertContent>
      </Alert>
    </div>
  );
}

export function ConsentForm() {
  const searchParams = useSearchParams();
  const returnsTo = madeByCore(searchParams) ? returnAddress(searchParams) : null;
  if (!returnsTo) return <Refusal reason="This request is not complete, or it was changed." />;
  return <ConsentRequest params={searchParams} returnsTo={returnsTo} />;
}

function ConsentRequest({ params, returnsTo }: { params: Params; returnsTo: ReturnAddress }) {
  const clientId = params.get('client_id') ?? '';
  const scopes = (params.get('scope') ?? '')
    .split(/\s+/)
    .filter((s) => s !== '');
  const { client, retry } = useClient(clientId);
  const [pending, setPending] = useState<'accept' | 'deny' | null>(null);
  const [answered, setAnswered] = useState(false);
  const [failed, setFailed] = useState(false);

  async function decide(accept: boolean) {
    setPending(accept ? 'accept' : 'deny');
    setFailed(false);
    try {
      const { error: consentError } = await authClient.oauth2.consent({
        accept,
      });
      if (consentError) {
        setFailed(true);
        return;
      }
      // The auth client follows the address core returns by itself, an app's own scheme too. Opening it
      // here as well would send the browser to the assistant twice.
      setAnswered(true);
    } catch {
      setFailed(true);
    } finally {
      setPending(null);
    }
  }

  if (client.state === 'unknown') {
    return <Refusal reason={`${BRAND.name} does not know this assistant.`} />;
  }

  const busy = pending !== null || answered || client.state !== 'known';

  return (
    <Screen
      title={
        client.state === 'known' ? (
          <>
            Allow <bdi>{client.name}</bdi> to use {BRAND.name}?
          </>
        ) : (
          <>Allow access to {BRAND.name}?</>
        )
      }
      text={
        <>
          After you answer, you go back to{' '}
          <span className="text-mono font-medium">{returnsTo.host}</span>
        </>
      }
    >
      {client.state === 'loading' && (
        <p role="status" className="text-sm text-muted-foreground text-center">
          Checking who is asking…
        </p>
      )}

      {client.state === 'failed' && (
        <Alert variant="destructive" appearance="light" role="status">
          <AlertIcon>
            <AlertCircle animated={false} />
          </AlertIcon>
          <AlertContent>
            <AlertTitle>We could not check who is asking.</AlertTitle>
            <AlertDescription>
              <Button type="button" variant="outline" size="sm" onClick={() => void retry()}>
                Try again
              </Button>
            </AlertDescription>
          </AlertContent>
        </Alert>
      )}

      {client.state === 'known' && (
        <p className="text-sm text-secondary-foreground [overflow-wrap:anywhere]">
          <bdi>{client.name}</bdi> can work in your workspace as you, within your limits. It chose
          this name itself, so only allow it if you just asked it to connect.
        </p>
      )}

      {client.state === 'known' && returnsTo.local && (
        <Alert variant="warning" appearance="light" role="note">
          <AlertIcon>
            <TriangleAlert animated={false} />
          </AlertIcon>
          <AlertContent>
            <AlertTitle>A program on this computer</AlertTitle>
            <AlertDescription>
              Any program here can use this kind of address. Allow only if you started the
              connection yourself.
            </AlertDescription>
          </AlertContent>
        </Alert>
      )}

      {failed && (
        <Alert variant="destructive">
          <AlertIcon>
            <AlertCircle animated={false} />
          </AlertIcon>
          <AlertTitle>{NOT_ANSWERED}</AlertTitle>
        </Alert>
      )}

      <details className="rounded-md border border-border px-3 py-2">
        <summary className="cursor-pointer text-sm font-medium">What exactly this allows</summary>
        <ul className="mt-3 space-y-3" aria-label="Requested scopes">
          {scopes.map((scope) => (
            <li key={scope} className="flex flex-col gap-0.5 [overflow-wrap:anywhere]">
              <span className="text-sm text-secondary-foreground">
                {SCOPE_TEXT[scope] ?? 'A permission this server does not describe.'}
              </span>
              <span className="text-xs text-mono text-muted-foreground">{scope}</span>
            </li>
          ))}
        </ul>
      </details>

      {scopes.includes('operator') && (
        <Alert variant="warning" appearance="light" role="alert">
          <AlertIcon>
            <TriangleAlert animated={false} />
          </AlertIcon>
          <AlertContent>
            <AlertTitle>Operator access</AlertTitle>
            <AlertDescription>{OPERATOR_WARNING}</AlertDescription>
          </AlertContent>
        </Alert>
      )}

      {answered && (
        <p role="status" className="text-sm text-secondary-foreground text-center">
          Your answer was sent. You can go back to your assistant.
        </p>
      )}

      <div className="flex gap-2.5">
        <Button
          type="button"
          variant="outline"
          className="flex-1"
          disabled={busy}
          onClick={() => decide(false)}
        >
          {pending === 'deny' && (
            <LoaderCircleIcon className="size-4 animate-spin" animated={false} />
          )}
          Deny
        </Button>
        <Button
          type="button"
          className="flex-1"
          disabled={busy}
          onClick={() => decide(true)}
        >
          {pending === 'accept' && (
            <LoaderCircleIcon className="size-4 animate-spin" animated={false} />
          )}
          Allow
        </Button>
      </div>
    </Screen>
  );
}
