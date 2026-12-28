import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** The page's left and right edges: 1320px at most, in the middle. Header, menu, page and footer share them. */
export function Container({ className, children }: { className?: string; children?: ReactNode }) {
  return (
    <div data-slot="container" className={cn('mx-auto w-full max-w-[1320px] px-4 lg:px-6', className)}>
      {children}
    </div>
  );
}
