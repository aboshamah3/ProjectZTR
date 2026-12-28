'use client';

import { Suspense } from 'react';
import { DealsPage } from './components/deals-view';

/**
 * Deals hub, read only: the board or list of deals and a deal's read-only modal
 * (`/deals?deal=<id>`). Deals are created, moved and closed through the connected assistant.
 */
export default function Page() {
  return (
    <Suspense fallback={null}>
      <DealsPage />
    </Suspense>
  );
}
