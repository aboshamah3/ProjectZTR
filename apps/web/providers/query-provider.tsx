'use client';

import { useState, type ReactNode } from 'react';
import { RiErrorWarningFill } from '@remixicon/react';
import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Alert, AlertIcon, AlertTitle } from '@/components/ui/alert';
import { RESTART_RETRIES, RESTART_RETRY_MS, isPermissionError, isRestarting, plainError } from '@/lib/ztr/errors';

/**
 * Whether a failed read shows the global error toast. A tool without a key (`needs_key`) is not an
 * error: the panel or card that asked shows "not connected" itself, so no popup names the tool. A
 * read refused for the person's role is not one either: pages hide or lock what a role cannot use,
 * and a background read (saved key names, usage) a member may not make should not pop up on them.
 */
export function toastsQueryError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code !== 'needs_key' && !isPermissionError(error);
}

/** The global toast's text: plain words, never transport text or a raw permission string. */
export function queryErrorText(error: unknown): string {
  return plainError(error, 'Something went wrong. Please try again.');
}

/**
 * Retry policy of reads: TanStack's default (three retries) except for `needs_key`, which no retry
 * can fix; retrying it only kept panels on "Loading..." for seconds and multiplied requests. A
 * refusal for the person's role is not retried either. While core restarts, a read keeps asking for about
 * a minute before it says anything.
 */
export function retryQuery(failureCount: number, error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code !== 'needs_key' && !isPermissionError(error) && failureCount < (isRestarting(error) ? RESTART_RETRIES : 3);
}

/** A few seconds apart while core restarts; otherwise TanStack's default, which doubles from one second. */
function retryDelay(failureCount: number, error: unknown): number {
  return isRestarting(error) ? RESTART_RETRY_MS : Math.min(1000 * 2 ** failureCount, 30_000);
}

/** The global toast of a failed read, at the top of the window. */
function showQueryError(error: unknown) {
  if (!toastsQueryError(error)) return;
  const text = queryErrorText(error);
  toast.custom(
    () => (
      <Alert variant="mono" icon="destructive">
        <AlertIcon>
          <RiErrorWarningFill />
        </AlertIcon>
        <AlertTitle>{text}</AlertTitle>
      </Alert>
    ),
    { position: 'top-center' },
  );
}

const createClient = () =>
  new QueryClient({
    queryCache: new QueryCache({ onError: showQueryError }),
    defaultOptions: { queries: { retry: retryQuery, retryDelay } },
  });

/** What the pages read from core, kept for as long as the app is open. */
export function QueryProvider({ children }: { children: ReactNode }) {
  const [client] = useState(createClient);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
