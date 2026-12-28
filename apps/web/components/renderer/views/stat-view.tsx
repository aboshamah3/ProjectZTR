'use client';

import { ContentLoader } from '@/components/common/content-loader';
import { usePanelSource, type PanelContext, type StatView as StatViewSpec } from '../context';
import { PanelError, textOf } from '../format';

/** `StatView`: one value (`output[valueKey]`) with its label. */
export function StatView({ view, context }: { view: StatViewSpec; context: PanelContext }) {
  const query = usePanelSource(view.source, context);
  if (query.isPending) return <ContentLoader className="py-4" />;
  if (query.isError) return <PanelError error={query.error} />;
  const out = query.data;
  const value =
    out !== null && typeof out === 'object' && Object.prototype.hasOwnProperty.call(out, view.valueKey)
      ? (out as Record<string, unknown>)[view.valueKey]
      : undefined;
  const text = textOf(value);
  return (
    <div className="flex flex-col gap-1">
      <span className="text-2xl font-semibold text-mono leading-none">{text === '' ? '–' : text}</span>
      <span className="text-sm text-secondary-foreground">{view.label}</span>
    </div>
  );
}
