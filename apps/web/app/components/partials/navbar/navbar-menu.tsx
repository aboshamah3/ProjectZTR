'use client';

import type { KeyboardEvent } from 'react';
import Link from 'next/link';
import type { MenuLink } from '@/config/menu.config';
import { cn } from '@/lib/utils';
import { Menubar, MenubarMenu, MenubarTrigger } from '@/components/ui/menubar';

const TONES = {
  /** The main menu: the current page in full-strength text. All of it fits a narrow phone. */
  plain: 'max-sm:px-2 text-muted-foreground hover:text-foreground focus:text-foreground aria-[current=page]:border-foreground aria-[current=page]:text-foreground',
  /** Sections inside a page: the current one in the accent green. */
  accent:
    'text-secondary-foreground hover:text-primary-accent focus:text-primary-accent aria-[current=page]:border-primary-accent aria-[current=page]:text-primary-accent',
};

/** The menu bar takes Enter and Space for "open this entry's menu". These entries are links: follow them. */
function followLink(event: KeyboardEvent<HTMLAnchorElement>) {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  event.currentTarget.click();
}

/**
 * A row of page links, underlined where the person is. One stop for the Tab key; the arrow keys, Home
 * and End move inside it. It stays one line at any width: on a phone it scrolls sideways.
 */
export function NavbarMenu({
  items,
  activePath,
  label,
  tone = 'accent',
}: {
  items: readonly MenuLink[];
  /** The `path` of the item to mark. */
  activePath?: string;
  label?: string;
  tone?: keyof typeof TONES;
}) {
  return (
    <div
      data-slot="navbar-scroll"
      className={cn('relative overflow-x-auto [scrollbar-color:var(--color-input)_transparent] [scrollbar-width:thin]', tone === 'accent' && 'max-md:[scrollbar-width:none]')}
    >
      {/* `value=""`: no entry has a menu, so none is ever open. */}
      <Menubar value="" aria-label={label} className={cn('h-auto items-stretch border-none bg-transparent p-0', tone === 'accent' && 'gap-x-3')}>
        {items.map((item) => (
          <MenubarMenu key={item.path}>
            <MenubarTrigger
              asChild
              aria-haspopup={undefined}
              aria-expanded={undefined}
              className={cn('rounded-none border-b-2 border-transparent bg-transparent! py-3.5 whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset', TONES[tone])}
            >
              <Link href={item.path} aria-current={item.path === activePath ? 'page' : undefined} onKeyDown={followLink}>
                {item.title}
              </Link>
            </MenubarTrigger>
          </MenubarMenu>
        ))}
      </Menubar>
    </div>
  );
}
