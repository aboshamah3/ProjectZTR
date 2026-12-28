'use client';

import { Suspense } from 'react';
import { DashboardPage } from './components/dashboard-view';

/**
 * Dashboard (home): results for a date range, what needs a decision now and the latest activity.
 * `?approval=<id>` opens that pending decision; `?tab=approvals` (core's link) scrolls to the queue.
 */
export default function Page() {
  return (
    <Suspense fallback={null}>
      <DashboardPage />
    </Suspense>
  );
}
