'use client';

import { useMemo } from 'react';
import { useQueries } from '@tanstack/react-query';
import type { Stage } from '@ztr/sdk';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { api } from '@/lib/ztr/api';
import { actionKey } from '@/lib/ztr/query';

export const STAGE_LABELS: Record<Stage, string> = {
  found: 'Found',
  ready: 'Ready',
  in_outreach: 'In outreach',
  replied: 'Replied',
  booked: 'Booked',
  won: 'Won',
};

const STAGE_VARIANT: Record<Stage, NonNullable<BadgeProps['variant']>> = {
  found: 'secondary',
  ready: 'info',
  in_outreach: 'primary',
  replied: 'warning',
  booked: 'success',
  won: 'success',
};

/** The stage as a plain badge. Renders nothing while the stage is unknown. */
export function StageBadge({ stage, className }: { stage: Stage | null | undefined; className?: string }) {
  if (!stage || !(stage in STAGE_LABELS)) return null;
  return (
    <Badge variant={STAGE_VARIANT[stage]} appearance="light" className={cn('whitespace-nowrap', className)} data-stage={stage}>
      {STAGE_LABELS[stage]}
    </Badge>
  );
}

const MAX_IDS = 500;

/**
 * Stages for every person a list renders, with one `people.stages` call per list (per 500 IDs),
 * never one per row. Missing and empty IDs are skipped.
 */
export function useStages(personIds: readonly (string | null | undefined)[]): Map<string, Stage> {
  const chunks = useMemo(() => {
    const ids = Array.from(new Set(personIds.filter((x): x is string => typeof x === 'string' && x !== ''))).sort();
    const out: string[][] = [];
    for (let i = 0; i < ids.length; i += MAX_IDS) out.push(ids.slice(i, i + MAX_IDS));
    return out;
  }, [personIds]);
  return useQueries({
    queries: chunks.map((personIds) => ({
      queryKey: actionKey('people.stages', { personIds }),
      queryFn: () => api.run('people.stages', { personIds }),
    })),
    combine: combineStages,
  });
}

function combineStages(results: { data?: { stages: { personId: string; stage: Stage }[] } }[]): Map<string, Stage> {
  const m = new Map<string, Stage>();
  for (const r of results) for (const s of r.data?.stages ?? []) m.set(s.personId, s.stage);
  return m;
}
