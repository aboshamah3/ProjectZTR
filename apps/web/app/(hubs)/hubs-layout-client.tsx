'use client';

import { useEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { ScreenLoader } from '@/components/common/screen-loader';
import { AppFrame } from '@/app/components/layouts/app-frame';
import { getSystemStatus } from '@/lib/ztr/api';
import { useSession } from '@/providers/auth-provider';

/**
 * The hubs' shell: the sign-in guard (first run, then sign-in), without a wizard redirect. Every hub
 * works as a starting point; setup is offered, never forced.
 */
export function HubsLayoutClient({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { session, isPending } = useSession();
  const status = useQuery({
    queryKey: ['system.status'],
    queryFn: getSystemStatus,
    staleTime: 60_000,
  });

  const notInitialized = status.data?.initialized === false;
  // A failed status check does not block sign-in; the session decides.
  const statusKnown = status.data !== undefined || status.isError;
  const signedOut = statusKnown && !notInitialized && !isPending && !session;

  useEffect(() => {
    if (notInitialized) {
      router.replace('/first-run');
    } else if (signedOut) {
      const search = typeof window !== 'undefined' ? window.location.search : '';
      const q = new URLSearchParams({ callbackUrl: `${pathname}${search}` });
      router.replace(`/sign-in?${q.toString()}`);
    }
  }, [notInitialized, signedOut, router, pathname]);

  if (!statusKnown || isPending || notInitialized || !session) {
    return <ScreenLoader />;
  }

  return <AppFrame>{children}</AppFrame>;
}
