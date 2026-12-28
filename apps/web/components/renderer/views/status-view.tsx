'use client';

import { ContentLoader } from '@/components/common/content-loader';
import { Badge } from '@/components/ui/badge';
import { usePanelSource, type PanelContext, type StatusView as StatusViewSpec } from '../context';
import { PanelError, textOf } from '../format';
import { RowActionButton } from './table-view';

const own = (r: Record<string, unknown>, k: string) => (Object.prototype.hasOwnProperty.call(r, k) ? r[k] : undefined);

function variantOf(state: string): 'success' | 'warning' | 'destructive' | 'secondary' {
  const s = state.toLowerCase();
  if (['ok', 'healthy', 'active', 'ready', 'connected'].includes(s)) return 'success';
  if (['warn', 'warning', 'degraded', 'needs_key', 'paused', 'pending'].includes(s)) return 'warning';
  if (['error', 'failed', 'down', 'unhealthy', 'unavailable'].includes(s)) return 'destructive';
  return 'secondary';
}

/**
 * `StatusView`: a health card (state badge and message) with buttons. A button runs its
 * declared action (confirming non-read effects, as row actions do), then every cached read
 * action, this panel's source included, refetches.
 */
export function StatusView({ view, context }: { view: StatusViewSpec; context: PanelContext }) {
  const query = usePanelSource(view.source, context);
  if (query.isPending) return <ContentLoader className="py-4" />;
  if (query.isError) return <PanelError error={query.error} />;
  const out = query.data;
  const record = out !== null && typeof out === 'object' && !Array.isArray(out) ? (out as Record<string, unknown>) : {};
  const state = textOf(own(record, view.stateKey));
  const message = textOf(own(record, view.messageKey));
  if (state === '' && message === '') return <p className="text-sm text-muted-foreground">No status yet</p>;
  const actions = view.actions ?? [];
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2.5">
        {state !== '' ? (
          <Badge variant={variantOf(state)} appearance="light">
            {state}
          </Badge>
        ) : null}
        {message !== '' ? <span className="text-sm text-foreground break-words">{message}</span> : null}
      </div>
      {actions.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {actions.map((a, i) => (
            <RowActionButton key={i} action={a} row={{}} context={context} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
