'use client';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';

/** Contains a rendering failure on the Dashboard to this screen, with a way to try again. */
export default function DashboardError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <Card role="alert">
      <CardContent className="flex flex-col items-start gap-3 py-8">
        <p className="text-sm">The dashboard could not be shown. Nothing was approved or sent.</p>
        <Button size="sm" variant="outline" onClick={() => reset()}>
          Try again
        </Button>
      </CardContent>
    </Card>
  );
}
