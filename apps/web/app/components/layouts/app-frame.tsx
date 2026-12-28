'use client';

import { useSyncExternalStore, type ReactNode } from 'react';
import { SetupHelper } from '@/components/hub/setup-helper';
import { Container } from '@/components/common/container';
import { Footer } from './footer';
import { Header } from './header';
import { MainMenu } from './main-menu';

/** How far the page scrolls, in pixels, before the header stays on screen. */
const STICKY_AFTER = 200;

function onScroll(changed: () => void) {
  window.addEventListener('scroll', changed, { passive: true });
  return () => window.removeEventListener('scroll', changed);
}

/**
 * What every signed-in page sits in: the header, the main menu, the page and the footer, all on the
 * same 1320px edges (`Container`). The setup helper has its own line above the page.
 *
 * The header is 100px high. Once the page is scrolled it stays on screen at 60px, and the frame keeps
 * its old place free so the page does not jump. A page that has a sticky bar of its own puts it below
 * the header with `in-data-[sticky-header=on]:top-(--header-height)`.
 */
export function AppFrame({ children }: { children: ReactNode }) {
  const sticky = useSyncExternalStore(
    onScroll,
    () => window.scrollY > STICKY_AFTER,
    () => false,
  );

  return (
    <div
      data-sticky-header={sticky ? 'on' : undefined}
      className="flex min-w-0 grow flex-col [--header-height:100px] data-[sticky-header=on]:pt-[100px] data-[sticky-header=on]:[--header-height:60px]"
    >
      <Header sticky={sticky} />
      <MainMenu />
      <main className="min-w-0 grow">
        <Container className="flex justify-end pb-3 empty:hidden">
          <SetupHelper />
        </Container>
        {children}
      </main>
      <Footer />
    </div>
  );
}
