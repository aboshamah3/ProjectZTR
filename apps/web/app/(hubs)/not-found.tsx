import { PageNotFound } from '@/app/components/errors/page-not-found';

/** A page inside the signed-in area that calls `notFound()`: the same message, inside the app's frame. */
export default function HubsNotFound() {
  return <PageNotFound />;
}
