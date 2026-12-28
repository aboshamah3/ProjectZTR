'use client';

import Link from 'next/link';
import { HOME_PATH } from '@/config/home';
import { cn } from '@/lib/utils';
import { LogoMark, Wordmark } from '@/components/brand/logo';
import { Container } from '@/components/common/container';
import { UserAvatar, UserDropdownMenu } from '@/partials/topbar/user-dropdown-menu';

/**
 * The logo, which leads home, and the account menu. While it is `sticky` it lies over the page; an
 * open dialog hides the page's scrollbar, so it then makes up for that width like the page does.
 */
export function Header({ sticky }: { sticky: boolean }) {
  return (
    <header
      className={cn(
        'flex h-(--header-height) shrink-0 items-center transition-[height]',
        sticky && 'fixed inset-x-0 top-0 z-10 bg-background/70 pe-[var(--removed-body-scroll-bar-size,0px)] shadow-xs backdrop-blur-md',
      )}
    >
      <Container className="flex items-center justify-between">
        <Link href={HOME_PATH} aria-label="Zero-to-Revenue, home" className="flex shrink-0 items-center gap-2">
          <LogoMark size={42} />
          <Wordmark size={20} />
        </Link>
        <UserDropdownMenu
          trigger={
            <button type="button" aria-label="Account menu" className="shrink-0 cursor-pointer rounded-full">
              <UserAvatar />
            </button>
          }
        />
      </Container>
    </header>
  );
}
