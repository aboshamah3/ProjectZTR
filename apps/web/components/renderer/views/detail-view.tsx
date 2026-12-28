'use client';

import { ContentLoader } from '@/components/common/content-loader';
import { usePanelSource, type DetailView as DetailViewSpec, type PanelContext } from '../context';
import { FormattedValue, PanelError } from '../format';

/** The record a detail source returns: the object itself, or its `item`. */
function recordOf(output: unknown): Record<string, unknown> {
  if (output === null || typeof output !== 'object' || Array.isArray(output)) return {};
  const o = output as Record<string, unknown>;
  const item = o.item;
  return item !== null && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : o;
}

/** `DetailView`: labelled fields of one record, values as text in their format. */
export function DetailView({ view, context }: { view: DetailViewSpec; context: PanelContext }) {
  const query = usePanelSource(view.source, context);
  if (query.isPending) return <ContentLoader className="py-6" />;
  if (query.isError) return <PanelError error={query.error} />;
  const record = recordOf(query.data);
  return (
    <dl className="grid grid-cols-1 gap-x-5 gap-y-3 sm:grid-cols-[minmax(8rem,auto)_1fr] text-sm">
      {view.fields.map((f, i) => (
        <div key={i} className="contents">
          <dt className="text-muted-foreground">{f.label}</dt>
          <dd className="text-foreground break-words">
            <FormattedValue
              value={Object.prototype.hasOwnProperty.call(record, f.key) ? record[f.key] : undefined}
              format={f.format}
            />
          </dd>
        </div>
      ))}
    </dl>
  );
}
