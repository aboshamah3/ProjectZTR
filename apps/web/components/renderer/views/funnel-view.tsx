'use client';

import { ContentLoader } from '@/components/common/content-loader';
import { rowsOf, usePanelSource, type PanelContext, type FunnelView as FunnelViewSpec } from '../context';
import { PanelError, textOf } from '../format';

function stepsOf(output: unknown, key: string) {
  if (output === null || typeof output !== 'object' || Array.isArray(output)) return rowsOf(output);
  const o = output as Record<string, unknown>;
  return Object.prototype.hasOwnProperty.call(o, key) ? rowsOf(o[key]) : [];
}

/** `FunnelView`: one bar per step, scaled to the largest value. */
export function FunnelView({ view, context }: { view: FunnelViewSpec; context: PanelContext }) {
  const query = usePanelSource(view.source, context);
  if (query.isPending) return <ContentLoader className="py-4" />;
  if (query.isError) return <PanelError error={query.error} />;
  const steps = stepsOf(query.data, view.stepsKey).map((r) => {
    const raw = Object.prototype.hasOwnProperty.call(r, view.valueKey) ? Number(r[view.valueKey]) : 0;
    return {
      label: textOf(Object.prototype.hasOwnProperty.call(r, view.labelKey) ? r[view.labelKey] : ''),
      value: Number.isFinite(raw) && raw > 0 ? raw : 0,
    };
  });
  if (steps.length === 0) return <p className="text-sm text-muted-foreground">Nothing here yet</p>;
  const max = Math.max(...steps.map((s) => s.value), 1);
  return (
    <ol className="flex flex-col gap-3">
      {steps.map((s, i) => (
        <li key={i} className="flex flex-col gap-1">
          <div className="flex items-center justify-between text-sm">
            <span className="text-foreground">{s.label}</span>
            <span className="font-medium text-mono">{s.value}</span>
          </div>
          <div className="h-2 w-full rounded-full bg-muted" role="presentation">
            <div className="h-2 rounded-full bg-primary-accent" style={{ width: `${(s.value / max) * 100}%` }} />
          </div>
        </li>
      ))}
    </ol>
  );
}
