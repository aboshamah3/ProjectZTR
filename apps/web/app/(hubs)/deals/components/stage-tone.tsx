import { cn } from '@/lib/utils';
import type { Stage } from './deals-data';

/**
 * One colour per pipeline stage, used the same way everywhere a stage shows: the board column's dot
 * and top line, the stage badge and its menu, and the deal modal.
 *
 * Stages are data (renamed, added, reordered), so the colour comes from the stage's kind and order,
 * never its name: won is green, lost is red, and the open stages take, in pipeline order, grey, blue,
 * violet, amber, then cyan, pink and orange, and start again. The brand green is kept for won only,
 * so an open stage never reads as a finished one.
 */
export type StageTone = 'grey' | 'blue' | 'violet' | 'amber' | 'cyan' | 'pink' | 'orange' | 'green' | 'red';

/** The open stages' tones, in pipeline order. */
export const OPEN_STAGE_TONES: readonly StageTone[] = ['grey', 'blue', 'violet', 'amber', 'cyan', 'pink', 'orange'];

type StageLike = Pick<Stage, 'id' | 'kind'> & { position?: number };

/** The tone of `stage` within `stages` (the pipeline; order by `position`, else as given). */
export function stageTone(stage: StageLike, stages: readonly StageLike[]): StageTone {
  if (stage.kind === 'won') return 'green';
  if (stage.kind === 'lost') return 'red';
  const open = stages
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => s.kind === 'open')
    .sort((a, b) => (a.s.position ?? a.i) - (b.s.position ?? b.i) || a.i - b.i)
    .map(({ s }) => s.id);
  const index = Math.max(0, open.indexOf(stage.id));
  return OPEN_STAGE_TONES[index % OPEN_STAGE_TONES.length]!;
}

/**
 * Badge props (`appearance="light"`) per tone. Grey, violet, amber, green and red are the badge's
 * own light variants; blue, cyan, pink and orange have no variant, so they override the light secondary
 * badge's colours. Every pair keeps text at 4.5:1 or more on its own background, light and dark.
 */
export const STAGE_BADGE: Record<StageTone, { variant: 'secondary' | 'info' | 'warning' | 'success' | 'destructive'; className?: string }> = {
  grey: { variant: 'secondary' },
  blue: { variant: 'secondary', className: 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300' },
  violet: { variant: 'info' },
  amber: { variant: 'warning' },
  cyan: { variant: 'secondary', className: 'bg-cyan-100 text-cyan-800 dark:bg-cyan-950 dark:text-cyan-300' },
  pink: { variant: 'secondary', className: 'bg-pink-100 text-pink-800 dark:bg-pink-950 dark:text-pink-300' },
  orange: { variant: 'secondary', className: 'bg-orange-100 text-orange-800 dark:bg-orange-950 dark:text-orange-300' },
  green: { variant: 'success' },
  red: { variant: 'destructive' },
};

/** The solid colour of a tone, for the dot and the column's top line (decorative: the name is text). */
const STAGE_DOT: Record<StageTone, string> = {
  grey: 'bg-zinc-400 dark:bg-zinc-500',
  blue: 'bg-blue-500',
  violet: 'bg-violet-500',
  amber: 'bg-amber-500',
  cyan: 'bg-cyan-500',
  pink: 'bg-pink-500',
  orange: 'bg-orange-500',
  green: 'bg-green-500',
  red: 'bg-red-500',
};

export const STAGE_TOP_LINE: Record<StageTone, string> = {
  grey: 'border-t-zinc-400 dark:border-t-zinc-500',
  blue: 'border-t-blue-500',
  violet: 'border-t-violet-500',
  amber: 'border-t-amber-500',
  cyan: 'border-t-cyan-500',
  pink: 'border-t-pink-500',
  orange: 'border-t-orange-500',
  green: 'border-t-green-500',
  red: 'border-t-red-500',
};

/** A small round swatch of a stage's colour, beside its name. */
export function StageDot({ tone, className }: { tone: StageTone; className?: string }) {
  return <span aria-hidden data-tone={tone} data-testid="stage-dot" className={cn('inline-block size-2 shrink-0 rounded-full', STAGE_DOT[tone], className)} />;
}
