'use client';

import type { ReactNode } from 'react';
import { ThemeProvider as NextThemes } from 'next-themes';

/** Light or dark: the computer's setting until the person chooses in the account menu. */
export function ThemeProvider({ children }: { children: ReactNode }) {
  return (
    // `storageKey` is where browsers already hold people's choice: another name would forget it.
    <NextThemes attribute="class" storageKey="nextjs-theme" disableTransitionOnChange>
      {children}
    </NextThemes>
  );
}
