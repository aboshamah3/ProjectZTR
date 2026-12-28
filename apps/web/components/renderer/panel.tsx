'use client';

import { Component, type ReactNode } from 'react';
import type { Panel } from '@ztr/sdk';
import { Card, CardContent, CardHeader, CardHeading, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import type { PanelContext } from './context';
import { PanelError } from './format';
import { DetailView } from './views/detail-view';
import { FormView } from './views/form-view';
import { FunnelView } from './views/funnel-view';
import { StatView } from './views/stat-view';
import { StatsView } from './views/stats-view';
import { StatusView } from './views/status-view';
import { TableView } from './views/table-view';
import { TimelineView } from './views/timeline-view';

/** Keeps one panel's render failure inside that panel. */
class PanelBoundary extends Component<{ children: ReactNode }, { error: unknown }> {
  state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error ?? new Error('render failed') };
  }

  render() {
    if (this.state.error !== null) return <PanelError error={this.state.error} />;
    return this.props.children;
  }
}

function PanelBody({ panel, context }: { panel: Panel; context: PanelContext }) {
  const view = panel.view;
  switch (view.type) {
    case 'table':
      return <TableView view={view} context={context} />;
    case 'detail':
      return <DetailView view={view} context={context} />;
    case 'form':
      return <FormView view={view} context={context} />;
    case 'stat':
      return <StatView view={view} context={context} />;
    case 'stats':
      return <StatsView view={view} context={context} />;
    case 'funnel':
      return <FunnelView view={view} context={context} />;
    case 'timeline':
      return <TimelineView view={view} context={context} />;
    case 'status':
      return <StatusView view={view} context={context} />;
    default:
      return <PanelError error={{ code: 'unsupported_view' }} title="This panel can't be shown" />;
  }
}

/**
 * A panel's account or legal risk (`panel.warning`), shown next to the panel or option it belongs
 * to. Every place that shows a panel, its tab or the button that turns its tool on uses this one
 * component, so a warning is never dropped by one page.
 */
export function PanelWarning({
  warning,
  className,
  testId = 'panel-warning',
}: {
  warning: string | undefined;
  className?: string;
  testId?: string;
}) {
  if (!warning) return null;
  // A span (block) so it may sit inside a tab trigger button as well as a card header.
  return (
    <span data-testid={testId} role="note" className={cn('block text-start text-xs font-normal text-warning', className)}>
      {warning}
    </span>
  );
}

/** The distinct warnings of a set of panels, in order. */
export function panelWarnings(panels: readonly Pick<Panel, 'warning'>[]): string[] {
  const out: string[] = [];
  for (const p of panels) if (p.warning && !out.includes(p.warning)) out.push(p.warning);
  return out;
}

/**
 * One tool panel in a card. Data comes only through
 * `api.runDynamic(panel.view.source.action, resolvedArgs)`; values render as text.
 * The panel's `warning` sits under its title unless the caller already shows it right above
 * (`showWarning={false}`, e.g. a tab title that carries it). `bare`: the panel's content only, where
 * the caller already draws the frame and the title (a dialog).
 */
export function PanelView({
  panel,
  context,
  showWarning = true,
  bare = false,
}: {
  panel: Panel;
  context: PanelContext;
  showWarning?: boolean;
  bare?: boolean;
}) {
  if (bare) {
    return (
      <div data-panel-id={panel.id} className="min-w-0">
        <PanelBoundary>
          <PanelBody panel={panel} context={context} />
        </PanelBoundary>
      </div>
    );
  }
  return (
    <Card data-panel-id={panel.id}>
      <CardHeader>
        <CardHeading className="flex flex-col gap-1">
          <CardTitle>{panel.title}</CardTitle>
          {showWarning ? <PanelWarning warning={panel.warning} /> : null}
        </CardHeading>
      </CardHeader>
      <CardContent>
        <PanelBoundary>
          <PanelBody panel={panel} context={context} />
        </PanelBoundary>
      </CardContent>
    </Card>
  );
}
