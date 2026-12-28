import { Suspense, type ReactNode } from 'react';
import Link from 'next/link';
import { Logo } from '@/components/brand/logo';
import { ScreenLoader } from '@/components/common/screen-loader';
import { Card, CardContent } from '@/components/ui/card';

/** A soft light in the brand colour, low on the right of the brand panel. */
const GLOW =
  'bg-[radial-gradient(60%_50%_at_80%_100%,color-mix(in_oklab,var(--primary)_18%,transparent),transparent)]';

/**
 * The frame of the pages a person sees before the workspace: first run, sign-in, consent and pairing. The page
 * stands in a card with the brand panel beside it, or above it on a phone. The panel comes second in the markup,
 * so that the Tab key starts in the page.
 */
export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="grid grow lg:grid-cols-2">
      <main className="grid grid-cols-1 place-items-center p-8 lg:p-10">
        <Card className="w-full max-w-100">
          <CardContent className="p-6">
            {/* Sign-in and consent read the page's address, which is known only in the browser. */}
            <Suspense fallback={<ScreenLoader />}>{children}</Suspense>
          </CardContent>
        </Card>
      </main>
      <aside
        className={`flex flex-col items-start gap-4 bg-muted p-8 max-lg:order-first lg:m-5 lg:rounded-xl lg:border lg:p-16 ${GLOW}`}
      >
        <Link href="/" aria-label="Zero-to-Revenue, home">
          <Logo size={32} />
        </Link>
        <div className="space-y-3">
          <h2 className="text-2xl font-semibold text-mono">Your workspace</h2>
          <p className="font-medium text-secondary-foreground">
            Find the right people, reach them and close the deal, from one place.
          </p>
        </div>
      </aside>
    </div>
  );
}
