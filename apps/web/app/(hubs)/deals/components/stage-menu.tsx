'use client';

import { ChevronDown } from 'pulsoicon-react';
import { Badge } from '@/components/ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import type { Stage } from './deals-data';
import { STAGE_BADGE, StageDot, stageTone } from './stage-tone';

/**
 * A deal's stage as a badge that never wraps ("Meeting booked" stays on one line). For an editor
 * it is a button with a chevron: one click opens the stages inline, one more moves the deal.
 */
export function StageMenu({
  stages,
  stageId,
  canEdit,
  onChange,
  dealName,
  className,
}: {
  stages: Stage[];
  stageId: string;
  canEdit: boolean;
  onChange: (stageId: string) => void;
  /** For the button's accessible name ("Stage of Acme: New"). */
  dealName: string;
  className?: string;
}) {
  const stage = stages.find((s) => s.id === stageId);
  if (!stage) return null;
  const tone = stageTone(stage, stages);
  const { variant, className: toneClass } = STAGE_BADGE[tone];
  const badgeClass = cn('whitespace-nowrap', toneClass, className);
  if (!canEdit) {
    return (
      <Badge variant={variant} appearance="light" className={badgeClass} data-testid="stage-badge" data-tone={tone}>
        {stage.name}
      </Badge>
    );
  }
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Badge
          asChild
          variant={variant}
          appearance="light"
          data-tone={tone}
          className={cn(badgeClass, 'cursor-pointer gap-1 pe-1 hover:brightness-95 focus-visible:ring-2 focus-visible:ring-ring focus:ring-offset-0')}
        >
          <button type="button" aria-label={`Stage of ${dealName}: ${stage.name}. Change stage`} data-testid="stage-menu-trigger">
            {stage.name}
            <ChevronDown className="size-3 opacity-70" animated={false} aria-hidden />
          </button>
        </Badge>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-44">
        <DropdownMenuLabel className="text-xs text-muted-foreground">Move to stage</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={stage.id} onValueChange={(v) => (v !== stage.id ? onChange(v) : undefined)}>
          {stages.map((s) => (
            <DropdownMenuRadioItem key={s.id} value={s.id} className="gap-2 whitespace-nowrap">
              <StageDot tone={stageTone(s, stages)} />
              {s.name}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
