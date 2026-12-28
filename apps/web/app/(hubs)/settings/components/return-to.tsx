'use client';

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { isSafePath } from '@ztr/sdk';
import { Alert, AlertContent, AlertDescription, AlertIcon } from '@/components/ui/alert';
import { CircleCheck } from 'pulsoicon-react';

/**
 * `?returnTo=<path>` on any settings page: where the person came from (a hub page that sent them
 * here to connect something). Only an internal path counts (`isSafePath`): `//host`, `https://…`
 * and anything else is ignored.
 */
function safeReturnTo(raw: string | null | undefined): string | null {
  return isSafePath(raw) ? raw : null;
}

interface ReturnToState {
  returnTo: string | null;
  connected: boolean;
  /** Call after a successful connect: the "Back to where you were" bar appears. */
  markConnected: () => void;
}

const Ctx = createContext<ReturnToState>({ returnTo: null, connected: false, markConnected: () => {} });

export function ReturnToProvider({ children }: { children: ReactNode }) {
  const params = useSearchParams();
  const returnTo = safeReturnTo(params?.get('returnTo'));
  // A mailbox sign-in comes back with `?connected=<address>`.
  const [connected, setConnected] = useState(false);
  const markConnected = useCallback(() => setConnected(true), []);
  const value = useMemo(
    () => ({ returnTo, connected: connected || !!params?.get('connected'), markConnected }),
    [returnTo, connected, params, markConnected],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useReturnTo(): ReturnToState {
  return useContext(Ctx);
}

/** `href` with the current `returnTo` carried along (settings links keep it while the person looks around). */
export function withReturnTo(href: string, returnTo: string | null): string {
  if (!returnTo) return href;
  const [path, hash] = href.split('#', 2) as [string, string | undefined];
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}returnTo=${encodeURIComponent(returnTo)}${hash ? `#${hash}` : ''}`;
}

/** After a successful connect, when the person was sent here from somewhere: a way back. */
export function ReturnToBar() {
  const { returnTo, connected } = useReturnTo();
  if (!returnTo || !connected) return null;
  return (
    <Alert variant="success" appearance="light" data-testid="return-to-bar">
      <AlertIcon>
        <CircleCheck animated={false} />
      </AlertIcon>
      <AlertContent>
        <AlertDescription>
          <span className="flex flex-wrap items-center gap-2">
            Connected.
            <Link href={returnTo} className="font-medium text-primary-accent underline">
              Back to where you were
            </Link>
          </span>
        </AlertDescription>
      </AlertContent>
    </Alert>
  );
}
