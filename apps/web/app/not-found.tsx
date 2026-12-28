import type { Metadata } from 'next';
import { PageNotFound } from '@/app/components/errors/page-not-found';

export const metadata: Metadata = { title: 'Page not found' };

/** Every address the app does not know (old or mistyped links), signed in or not. */
export default function NotFound() {
  return (
    <main className="flex min-h-full grow flex-col">
      <PageNotFound />
    </main>
  );
}
