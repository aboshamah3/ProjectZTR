import { LoaderCircleIcon } from 'pulsoicon-react';
import { cn } from '@/lib/utils';

/** In place of a part of the page that is still being read. */
export function ContentLoader({ className }: { className?: string }) {
  return (
    <div className={cn('flex w-full grow items-center justify-center gap-2.5 text-sm font-medium text-muted-foreground', className)}>
      <LoaderCircleIcon className="animate-spin opacity-50" animated={false} />
      <span>Loading...</span>
    </div>
  );
}
