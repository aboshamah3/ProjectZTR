'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Container } from '@/components/common/container';
import { Toolbar } from '@/components/common/toolbar';
import { cn } from '@/lib/utils';

/** A section of a hub (Contacts → People, Companies, Lists): a link tab. */
export interface HubTab {
  id: string;
  title: string;
  href: string;
  /** Account or legal risk, shown under the tab title. */
  warning?: string;
  /** The tool that contributes this section, when one does. */
  toolId?: string;
}

/** `href`'s path is the current page, or (for a section with sub-pages) one of its parents. */
function isCurrent(pathname: string, href: string): boolean {
  const path = href.split('?')[0]!;
  return pathname === path || pathname.startsWith(`${path}/`);
}

/**
 * The frame of a hub page: its title, exactly one primary button (or none), the hub's section
 * tabs, then the page. Later phases put purpose-built screens into the same frame.
 */
export function HubFrame({
  title,
  primaryAction,
  tabs = [],
  children,
}: {
  title: ReactNode;
  /** The page's one primary button. */
  primaryAction?: ReactNode;
  tabs?: readonly HubTab[];
  children?: ReactNode;
}) {
  const pathname = usePathname() ?? '';
  return (
    // The same edges as the header, the main menu and the footer.
    <Container>
      <div className="flex flex-col gap-5">
        <Toolbar title={title} actions={primaryAction} />
        {tabs.length > 0 && (
          <nav aria-label="Sections" className="flex flex-wrap items-end gap-1 border-b border-border">
            {tabs.map((t) => {
              const current = isCurrent(pathname, t.href);
              return (
                <Link
                  key={t.id}
                  href={t.href}
                  aria-current={current ? 'page' : undefined}
                  data-active={current || undefined}
                  className={cn(
                    'flex flex-col px-3 py-2.5 text-sm text-secondary-foreground border-b-2 border-transparent -mb-px',
                    'hover:text-primary-accent data-[active=true]:text-primary-accent data-[active=true]:border-primary-accent',
                  )}
                >
                  <span className="font-medium">{t.title}</span>
                  {t.warning ? <span className="max-w-64 text-xs text-warning">{t.warning}</span> : null}
                </Link>
              );
            })}
          </nav>
        )}
        {children}
      </div>
    </Container>
  );
}
