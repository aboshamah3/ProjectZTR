'use client';

import { usePathname } from 'next/navigation';
import { MAIN_MENU } from '@/config/menu.config';
import { isNavPathActive } from '@/lib/ztr/hubs';
import { Container } from '@/components/common/container';
import { Navbar } from '@/partials/navbar/navbar';
import { NavbarMenu } from '@/partials/navbar/navbar-menu';

/** The main menu under the header. A destination stays marked on every page under it. */
export function MainMenu() {
  const pathname = usePathname();
  const current = MAIN_MENU.find((item) => isNavPathActive(pathname, item.path));

  return (
    <Navbar className="pb-5 lg:pb-0">
      <Container>
        <nav aria-label="Main">
          <NavbarMenu items={MAIN_MENU} activePath={current?.path} tone="plain" />
        </nav>
      </Container>
    </Navbar>
  );
}
