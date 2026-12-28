'use client';

import { ContentLoader } from '@/components/common/content-loader';
import { rowsOf, usePanelSource, type PanelContext, type TimelineView as TimelineViewSpec } from '../context';
import { FormattedValue, PanelError, textOf } from '../format';

const own = (r: Record<string, unknown>, k: string) => (Object.prototype.hasOwnProperty.call(r, k) ? r[k] : undefined);

/** `TimelineView`: dated events, newest as delivered by the source. */
export function TimelineView({ view, context }: { view: TimelineViewSpec; context: PanelContext }) {
  const query = usePanelSource(view.source, context);
  if (query.isPending) return <ContentLoader className="py-4" />;
  if (query.isError) return <PanelError error={query.error} />;
  const events = rowsOf(query.data);
  if (events.length === 0) return <p className="text-sm text-muted-foreground">Nothing here yet</p>;
  return (
    <ol className="flex flex-col gap-4 border-s border-border ps-4">
      {events.map((e, i) => {
        const body = view.bodyKey === undefined ? '' : textOf(own(e, view.bodyKey));
        return (
          <li key={i} className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">
              <FormattedValue value={own(e, view.atKey)} format="date" />
            </span>
            <span className="text-sm font-medium text-foreground">{textOf(own(e, view.titleKey))}</span>
            {body !== '' ? <span className="text-sm text-secondary-foreground whitespace-pre-wrap break-words">{body}</span> : null}
          </li>
        );
      })}
    </ol>
  );
}
