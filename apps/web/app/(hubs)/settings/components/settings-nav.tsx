'use client';

import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/ztr/api';
import { can } from '@/lib/ztr/permissions';
import { actionKey } from '@/lib/ztr/query';
import { Navbar } from '@/partials/navbar/navbar';
import { NavbarMenu } from '@/partials/navbar/navbar-menu';
import { useSession } from '@/providers/auth-provider';
import { SETTINGS_SECTIONS, sectionOf } from './sections';
import { useReturnTo, withReturnTo } from './return-to';
import { outdatedTools } from '../workspace/components/package-state';
import { isBusy, useUpdateState } from '../workspace/components/use-update-state';

// The menu takes plain titles only, so the dot is drawn on the link itself; the words for it are in the nav.
const WORKSPACE_DOT =
  "[&_a[href^='/settings/workspace']]:after:ms-1.5 [&_a[href^='/settings/workspace']]:after:size-2 [&_a[href^='/settings/workspace']]:after:shrink-0 [&_a[href^='/settings/workspace']]:after:rounded-full [&_a[href^='/settings/workspace']]:after:bg-primary-accent [&_a[href^='/settings/workspace']]:after:content-['']";

/**
 * Whether an installed module has an update to install. It shares the module list with the pages: what one of
 * them has read is not asked again here, and only a missing list is fetched. Nothing is asked while ZTR updates.
 */
function useToolUpdates(ready: boolean): boolean {
  const list = useQuery({
    queryKey: actionKey('tools.list'),
    queryFn: () => api.run('tools.list', {}),
    enabled: ready,
    // Old is good enough here; a list that was changed since is marked so and read again.
    staleTime: Infinity,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  return ready && outdatedTools(list.data?.modules ?? []).some((t) => t.to !== null);
}

/**
 * The one level of Settings navigation: a row of page links, four sections. Keeps `?returnTo=` while
 * the person moves between them. A new version of ZTR or of a module puts a dot on Workspace, where both are installed;
 * not for a member, who can install neither.
 */
export function SettingsNav() {
  const pathname = usePathname() ?? '';
  const { returnTo } = useReturnTo();
  const updates = useUpdateState();
  const { role } = useSession();
  const mayUpdate = can(role, 'modules:manage');
  const newVersion = mayUpdate && updates.data?.state === 'available';
  const toolUpdates = useToolUpdates(mayUpdate && !updates.isPending && !isBusy(updates.data));
  const dot = newVersion || toolUpdates;
  const current = SETTINGS_SECTIONS.find((s) => s.id === sectionOf(pathname))!;
  // On a phone the sections are one line that scrolls sideways: show the current one (again when its dot makes it wider).
  const ref = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const tab = ref.current?.querySelector<HTMLElement>('[aria-current="page"]');
    const line = tab?.closest<HTMLElement>('[data-slot="navbar-scroll"]');
    if (tab && line) line.scrollLeft = tab.offsetLeft - (line.clientWidth - tab.offsetWidth) / 2;
  }, [current.id, dot]);
  return (
    <nav ref={ref} aria-label="Settings sections" data-testid="settings-nav" data-new-version={newVersion || undefined} className={dot ? WORKSPACE_DOT : undefined}>
      {newVersion ? <p className="sr-only">A new version of ZTR is available. See Workspace.</p> : null}
      {toolUpdates ? <p className="sr-only">Updates for modules are available. See Workspace.</p> : null}
      <Navbar>
        <NavbarMenu
          label="Settings sections"
          activePath={withReturnTo(current.path, returnTo)}
          items={SETTINGS_SECTIONS.map((s) => ({ title: s.title, path: withReturnTo(s.path, returnTo) }))}
        />
      </Navbar>
    </nav>
  );
}
