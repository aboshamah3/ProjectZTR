import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** The line a row of page links stands on, with the space below it. */
export function Navbar({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('mb-5 border-b border-border lg:mb-10', className)}>{children}</div>;
}
