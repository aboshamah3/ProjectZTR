'use client';

import { useId, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { JsonSchema, Panel } from '@ztr/sdk';
import { usePanelSource, type StatusView } from '@/components/renderer/context';
import { PanelError, textOf } from '@/components/renderer/format';
import { PanelView, PanelWarning } from '@/components/renderer/panel';
import { SchemaForm } from '@/components/renderer/schema-form';
import { PanelFormHost } from '@/components/renderer/views/form-view';
import { RowActionButton } from '@/components/renderer/views/table-view';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { connectionOf, plainReason, saveToolSettings, withDefaultLimits, type ToolView } from '@/lib/ztr/connections';
import { useAction } from '@/lib/ztr/query';
import { cn } from '@/lib/utils';
import { errorText } from '../../components/util';
import type { ToolItem } from './catalog';
import { DiscardDialog } from './discard-dialog';
import { settingKeys, type SettingsContent, type SettingsTab } from './settings-content';
import { ToolLogo } from './tool-logo';

/** What a tool says about itself in one line ("2 of 3 sending accounts ready"), with its buttons. */
export function StatusLine({ view, toolId, actions = false }: { view: StatusView; toolId: string; actions?: boolean }) {
  const query = usePanelSource(view.source, { toolId });
  if (query.isPending) return <Skeleton className="h-5 w-2/3" />;
  const record = typeof query.data === 'object' && query.data !== null ? (query.data as Record<string, unknown>) : {};
  const message = query.isError ? '' : textOf(record[view.messageKey]);
  const buttons = actions ? (view.actions ?? []) : [];
  if (message === '' && buttons.length === 0) return null;
  return (
    <div className="flex flex-col gap-2.5 text-sm text-secondary-foreground sm:flex-row sm:items-center sm:justify-between" data-testid="tool-status-line">
      {message !== '' ? <p className="min-w-0">{message}</p> : null}
      {buttons.length > 0 ? (
        <div className="flex shrink-0 flex-wrap gap-1.5">
          {buttons.map((a) => (
            <RowActionButton key={a.action} action={a} row={{}} context={{ toolId }} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** What the CRM field mapping form starts from: each contact field's property as it syncs now. */
function mappingValue(out: unknown): Record<string, unknown> {
  const list = (out as { mappings?: { localField: string; remoteField: string; direction: string }[] } | null)?.mappings ?? [];
  // One direction for all; a field the CRM only gives stays pull-only whatever is chosen.
  const direction = list.find((m) => m.direction !== 'pull')?.direction ?? 'both';
  return { ...Object.fromEntries(list.map((m) => [m.localField, m.remoteField])), direction };
}
const MAPPING_PANEL = 'crm-sync-mapping';
const MAPPING_SOURCE = { action: 'crm_sync.mappings.list' };

function MappingForm({ panel, toolId, host }: { panel: Panel; toolId: string; host: FormHost }) {
  const now = usePanelSource(MAPPING_SOURCE, { toolId });
  if (now.isPending) return <Skeleton className="h-64 w-full" />;
  if (now.isError) return <PanelError error={now.error} />;
  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm text-secondary-foreground">
        The CRM property each contact field syncs with. Empty one to stop syncing it; empty all of them to go back to the standard mapping.
      </p>
      <PanelFormHost.Provider value={{ ...host, value: mappingValue(now.data) }}>
        <PanelView panel={panel} context={{ toolId }} bare />
      </PanelFormHost.Provider>
    </div>
  );
}

type FormHost = { id: string; onSaved: () => void; onPending: (pending: boolean) => void; onDirtyChange: (dirty: boolean) => void };

/** A tab whose only content is a form is saved from the dialog's footer. */
const isFormTab = (t: SettingsTab) => t.panels.length === 1 && t.panels[0]!.view.type === 'form';

function TabPanels({ tab, toolId, host }: { tab: SettingsTab; toolId: string; host: FormHost }) {
  const [first, ...rest] = tab.panels;
  if (first?.id === MAPPING_PANEL) return <MappingForm panel={first} toolId={toolId} host={host} />;
  if (isFormTab(tab)) {
    return (
      <PanelFormHost.Provider value={host}>
        <PanelView panel={first!} context={{ toolId }} bare />
      </PanelFormHost.Provider>
    );
  }
  return (
    <div className="flex flex-col gap-6">
      <PanelView panel={first!} context={{ toolId }} bare />
      {rest.map((p) => (
        <section key={p.id} className="flex flex-col gap-4 border-t border-border pt-5" aria-label={p.title}>
          <h3 className="text-sm font-semibold text-mono">{p.title}</h3>
          <PanelView panel={p} context={{ toolId }} bare />
        </section>
      ))}
    </div>
  );
}

const FIELDS = 'fields';

/**
 * The settings of one provider in one tool, in a dialog (the whole screen on a phone): only what this
 * provider reads, then what applies to every provider of the tool, each setting once; other kinds of
 * content (field mapping, templates, rules) are tabs. The header and the footer stay; the body scrolls.
 */
export function ToolSettingsDialog({
  open,
  onOpenChange,
  tool,
  providerId,
  name,
  logo,
  content,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tool: ToolItem;
  providerId: string;
  /** The provider as its card names it. */
  name: string;
  logo: string | null;
  content: SettingsContent;
  onSaved?: ((view: ToolView) => void) | undefined;
}) {
  const formId = useId();
  const qc = useQueryClient();
  // Saved values come only with tools.status.
  const status = useAction('tools.status', { id: tool.id }, { enabled: open });
  const hasFields = content.own !== null || content.shared !== null;
  const tabs = [...(hasFields ? [{ id: FIELDS, title: 'Settings', panels: [] as Panel[] }] : []), ...content.tabs];
  const [tabId, setTabId] = useState<string | null>(null);
  const tab = tabs.find((t) => t.id === tabId) ?? tabs[0] ?? null;
  // The tabs with unsaved changes. A ref, not state: Escape right after a change must already see it.
  const dirty = useRef<Record<string, boolean>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const own = withDefaultLimits(content.own, status.data?.connections);

  const mark = (id: string, on: boolean) => {
    dirty.current[id] = on;
  };
  const close = () => {
    setAsking(false);
    dirty.current = {};
    setError(null);
    setTabId(null);
    onOpenChange(false);
  };
  const askToClose = () => {
    if (pending) return;
    if (Object.values(dirty.current).some(Boolean)) setAsking(true);
    else close();
  };

  async function save(values: Record<string, unknown>) {
    const wrong = wrongRange([content.own, content.shared], values);
    setError(wrong);
    if (wrong || !status.data) return;
    setPending(true);
    try {
      const view = await saveToolSettings({ toolId: tool.id, providerId, connections: status.data.connections, own, shared: content.shared, values });
      const c = view ? connectionOf(view.connections, providerId) : null;
      if (view === null) toast.success('Nothing to save: no setting changed.');
      else if (c?.state === 'failed') toast.warning(`Settings saved, but ${name} does not work yet. ${plainReason(c.message, name, 'dialog').title}`);
      else toast.success(`${name} settings saved`);
      if (view) onSaved?.(view);
      close();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setPending(false);
      void qc.invalidateQueries({ queryKey: ['action'] });
    }
  }

  const connections = status.data?.connections;
  const checkedAt = connectionOf(connections, providerId)?.checkedAt;
  const settingsAt = (c: { settings?: unknown } | undefined | null) => (c?.settings ?? {}) as Record<string, unknown>;
  const ownKeys = settingKeys(content.own);
  const sharedKeys = settingKeys(content.shared);
  const pick = (from: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((k) => k in from).map((k) => [k, from[k]]));
  const several = tool.providers.length > 1;
  const props = (s: Record<string, unknown> | null) => (s?.properties ?? {}) as Record<string, unknown>;
  const schema = {
    type: 'object',
    properties: { ...props(own), ...props(content.shared) },
    required: [content.own, content.shared].flatMap((s) => (s?.required as string[] | undefined) ?? []),
  } as JsonSchema;

  const fields = status.isError ? (
    <PanelError error={status.error} title="Couldn't load these settings" />
  ) : !connections ? (
    <Skeleton className="h-40 w-full" />
  ) : (
    <SchemaForm
      id={`${formId}-${FIELDS}`}
      hideSubmit
      submitLabel="Save"
      schema={schema}
      value={{
        ...pick(settingsAt(connectionOf(connections, providerId)), ownKeys),
        // Tools read these from the default provider's connection.
        ...pick(settingsAt(connections.find((c) => c.default) ?? connectionOf(connections, providerId)), sharedKeys),
      }}
      {...(several
        ? {
            groups: [
              ...(ownKeys.length > 0 ? [{ title: `Only for ${name}`, keys: ownKeys }] : []),
              ...(sharedKeys.length > 0 ? [{ title: `Applies to all ${tool.name} providers`, keys: sharedKeys }] : []),
            ],
          }
        : {})}
      optionsScope={{ toolId: tool.id, providerId, ...(checkedAt ? { connectionRev: checkedAt } : {}) }}
      vendorLabel={name}
      pending={pending}
      onDirtyChange={(d) => mark(FIELDS, d)}
      onSubmit={save}
    />
  );

  const submits = tab && (tab.id === FIELDS || isFormTab(tab)) ? `${formId}-${tab.id}` : null;
  const wide = content.tabs.some((t) => t.panels.some((p) => p.view.type === 'table'));
  const bodyOf = (t: SettingsTab) =>
    t.id === FIELDS ? (
      fields
    ) : (
      // A form below a table keeps its text to itself; typing in it is enough to ask before closing.
      <div {...(isFormTab(t) ? {} : { onChange: () => mark(t.id, true), onSubmit: () => mark(t.id, false) })}>
        <TabPanels
          tab={t}
          toolId={tool.id}
          host={{
            id: `${formId}-${t.id}`,
            onPending: setPending,
            onDirtyChange: (d) => mark(t.id, d),
            onSaved: () => {
              toast.success(`${t.title} saved`);
              close();
            },
          }}
        />
      </div>
    );

  return (
    <>
      <Dialog open={open} onOpenChange={(o) => (o ? onOpenChange(true) : askToClose())}>
        <DialogContent
          data-testid={`settings-dialog-${tool.id}`}
          className={cn(
            'gap-0 overflow-hidden p-0',
            'max-sm:inset-0 max-sm:h-dvh max-sm:max-h-none max-sm:max-w-none max-sm:translate-none max-sm:border-0',
            'sm:max-h-[85dvh]',
            wide ? 'sm:max-w-[min(60rem,calc(100vw-3rem))]' : 'sm:max-w-xl',
          )}
        >
          <Tabs value={tab?.id ?? ''} onValueChange={setTabId} className="flex min-h-0 flex-1 flex-col">
            <header className={cn('flex shrink-0 items-center gap-3 px-5 pt-5 sm:px-6', tabs.length > 1 ? 'pb-3' : 'border-b border-border pb-5')}>
              <ToolLogo name={name} logo={logo} size="card" />
              <div className="flex min-w-0 flex-col gap-1 pe-8">
                <DialogTitle className="truncate leading-tight">{name} settings</DialogTitle>
                <DialogDescription className="truncate">For {tool.name}</DialogDescription>
              </div>
            </header>
            {tabs.length > 1 ? (
              <TabsList variant="line" className="shrink-0 gap-6 overflow-x-auto px-5 [scrollbar-width:none] sm:px-6">
                {tabs.map((t) => (
                  <TabsTrigger key={t.id} value={t.id}>
                    {t.title}
                  </TabsTrigger>
                ))}
              </TabsList>
            ) : null}
            <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6" data-testid="settings-dialog-body">
              {content.warnings.map((w) => (
                <PanelWarning key={w} warning={w} className="text-sm" />
              ))}
              {content.status ? (
                <div className="rounded-lg bg-muted/60 px-4 py-3">
                  <StatusLine view={content.status.view} toolId={tool.id} actions />
                </div>
              ) : null}
              {tabs.length > 1
                ? tabs.map((t) => (
                    // Kept while hidden: another tab never drops what was typed here.
                    <TabsContent key={t.id} value={t.id} forceMount className="mt-0 data-[state=inactive]:hidden">
                      {bodyOf(t)}
                    </TabsContent>
                  ))
                : tab
                  ? bodyOf(tab)
                  : null}
            </div>
          </Tabs>
          <footer className="flex shrink-0 flex-col gap-3 border-t border-border px-5 py-4 sm:flex-row sm:items-center sm:justify-end sm:px-6">
            {error ? (
              <p className="min-w-0 flex-1 text-sm text-destructive" role="alert">
                {error}
              </p>
            ) : null}
            <div className="flex shrink-0 justify-end gap-2.5 max-sm:*:flex-1">
              <Button variant="outline" onClick={askToClose} disabled={pending}>
                {submits ? 'Cancel' : 'Close'}
              </Button>
              {submits ? (
                <Button type="submit" form={submits} disabled={pending || (tab?.id === FIELDS && !connections)}>
                  {pending ? 'Saving...' : 'Save'}
                </Button>
              ) : null}
            </div>
          </footer>
        </DialogContent>
      </Dialog>
      <DiscardDialog open={asking} text="These settings have changes that are not saved. Closing throws them away." onKeep={() => setAsking(false)} onDiscard={close} />
    </>
  );
}

/** "Send until must be later than Send from.": a pair of settings `<x>Start…` / `<x>End…` in the wrong order. */
export function wrongRange(schemas: readonly (Record<string, unknown> | null)[], values: Record<string, unknown>): string | null {
  for (const s of schemas) {
    const props = (s?.properties ?? {}) as Record<string, { title?: string; default?: unknown }>;
    for (const start of Object.keys(props).filter((k) => /Start(?=[A-Z]|$)/.test(k))) {
      const end = start.replace(/Start(?=[A-Z]|$)/, 'End');
      if (!props[end]) continue;
      const a = values[start] ?? props[start]!.default;
      const b = values[end] ?? props[end]!.default;
      if ((typeof a === 'number' && typeof b === 'number' && a >= b) || (typeof a === 'string' && typeof b === 'string' && a >= b)) {
        return `"${props[end]!.title ?? end}" must be later than "${props[start]!.title ?? start}".`;
      }
    }
  }
  return null;
}
