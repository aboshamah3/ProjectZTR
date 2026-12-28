'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { X } from 'pulsoicon-react';
import { Badge, BadgeButton } from '@/components/ui/badge';
import { sourceRunFrom } from './contacts-model';

/** The `sourceRun` filter a Contacts list takes from its URL (`?source=<toolId>&run=<runId>`), or null. */
export function useSourceRunParam(): { toolId: string; runId: string } | null {
  return sourceRunFrom(useSearchParams());
}

/**
 * "From this search": shown while a Contacts list is filtered to what one prospecting run saved.
 * Removing it drops `source` and `run` from the URL, which lifts the filter.
 */
export function SourceRunChip() {
  const search = useSearchParams();
  const pathname = usePathname() ?? '';
  const router = useRouter();
  if (sourceRunFrom(search) === null) return null;
  const clear = () => {
    const q = new URLSearchParams(search?.toString() ?? '');
    q.delete('source');
    q.delete('run');
    const rest = q.toString();
    router.replace(rest ? `${pathname}?${rest}` : pathname, { scroll: false });
  };
  return (
    <Badge variant="primary" appearance="light" size="md" data-testid="source-run-chip">
      From this search
      <BadgeButton asChild>
        <button type="button" aria-label="Remove the filter From this search" onClick={clear}>
          <X animated={false} />
        </button>
      </BadgeButton>
    </Badge>
  );
}
