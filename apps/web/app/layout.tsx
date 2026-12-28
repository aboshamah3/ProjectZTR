import type { ReactNode } from 'react';
import { Suspense } from 'react';
import type { Metadata } from 'next';
import { Inter } from 'next/font/google';
import { BRAND } from '@ztr/sdk';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AuthProvider } from '@/providers/auth-provider';
import { I18nProvider } from '@/providers/i18n-provider';
import { QueryProvider } from '@/providers/query-provider';
import { ThemeProvider } from '@/providers/theme-provider';
import '@/css/styles.css';

/** The typeface of all text. The build downloads it, so the browser gets it from this server (licence in NOTICE). */
const inter = Inter({ subsets: ['latin'] });

/** A page gives its own name; the tab shows it with the product's name behind it. */
export const metadata: Metadata = { title: { default: BRAND.name, template: `%s | ${BRAND.name}` } };

/** What every page needs: the session, the data cache, the theme, tooltips and messages. */
function Shell({ children }: { children: ReactNode }) {
  return (
    <QueryProvider>
      <AuthProvider>
        <ThemeProvider>
          <I18nProvider>
            <TooltipProvider>
              {children}
              <Toaster />
            </TooltipProvider>
          </I18nProvider>
        </ThemeProvider>
      </AuthProvider>
    </QueryProvider>
  );
}

export default function RootLayout({ children }: { children: ReactNode }) {
  // The theme's class is on <html> before React starts, so React is told to accept the difference.
  return (
    <html lang="en" className="h-full" suppressHydrationWarning>
      <body className={`${inter.className} flex h-full bg-background text-base text-foreground antialiased`}>
        <Shell>
          <Suspense>{children}</Suspense>
        </Shell>
      </body>
    </html>
  );
}
