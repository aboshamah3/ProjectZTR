import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { HOME_PATH } from '@/config/home';
import { NotFoundPicture } from './not-found-picture';

/** Any address the app does not know: says so in plain words and gives the way back to the Dashboard. */
export function PageNotFound() {
  return (
    <section className="grid grow place-content-center justify-items-center gap-2 px-5 py-16 text-center" data-testid="page-not-found">
      <NotFoundPicture className="mb-8 h-40" />
      <Badge variant="primary" appearance="outline" className="mb-1">
        Page not found
      </Badge>
      <h1 className="text-2xl font-semibold">We can&apos;t find this page</h1>
      <p className="text-secondary-foreground">
        The address may be old or mistyped.{' '}
        <Link href={HOME_PATH} className="font-medium text-primary-accent hover:underline">
          Go to the Dashboard
        </Link>
        .
      </p>
    </section>
  );
}
