'use client';

import { ContentLoader } from '@/components/common/content-loader';
import { usePanelSource, type PanelContext, type StatsView as StatsViewSpec } from '../context';
import { FormattedValue, PanelError } from '../format';

/** `StatsView`: a row of counters, each `output[item.key]` under its label. */
export function StatsView({ view, context }: { view: StatsViewSpec; context: PanelContext }) {
  const query = usePanelSource(view.source, context);
  if (query.isPending) return <ContentLoader className="py-4" />;
  if (query.isError) return <PanelError error={query.error} />;
  const out = query.data;
  const record = out !== null && typeof out === 'object' && !Array.isArray(out) ? (out as Record<string, unknown>) : {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(record, k) && record[k] !== null && record[k] !== undefined;
  if (!view.items.some((i) => has(i.key))) {
    return <p className="text-sm text-muted-foreground">Nothing to show yet</p>;
  }
  return (
    <div className="flex flex-wrap gap-x-8 gap-y-4">
      {view.items.map((item, i) => (
        <div key={i} className="flex flex-col gap-1">
          <span className="text-2xl font-semibold text-mono leading-none">
            {has(item.key) ? <FormattedValue value={record[item.key]} format={item.format} /> : '–'}
          </span>
          <span className="text-sm text-secondary-foreground">{item.label}</span>
        </div>
      ))}
    </div>
  );
}
