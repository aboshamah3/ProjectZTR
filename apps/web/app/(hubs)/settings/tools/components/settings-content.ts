import type { Panel } from '@ztr/sdk';
import { providerSettingsSchema, sharedSettingsSchema, type ConnectionView, type ProviderView } from '@/lib/ztr/connections';
import { panelWarnings } from '@/components/renderer/panel';
import type { ToolItem } from './catalog';
import { dialogPanel } from './dialog-panels';

type Schema = Record<string, unknown>;
type StatusPanel = Panel & { view: Extract<Panel['view'], { type: 'status' }> };

/** One kind of content of the settings dialog besides its fields: a table (with the form that adds to it) or a form. */
export interface SettingsTab {
  id: string;
  title: string;
  panels: Panel[];
}

/** What the settings dialog of one provider in one tool shows. Every setting is in it at most once. */
export interface SettingsContent {
  /** The settings only this provider reads. */
  own: Schema | null;
  /** The settings that apply whichever provider the tool uses. */
  shared: Schema | null;
  /** What the tool reports about itself, with its buttons ("Pull now"). */
  status: StatusPanel | null;
  tabs: SettingsTab[];
  /** Account or legal risk its panels declare. */
  warnings: string[];
  /** Whether there is anything to set or do: no Settings button otherwise. */
  available: boolean;
}

/** Panels that only repeat the Mailboxes card (its statuses, caps and Check buttons). */
const SHOWN_BY_MAILBOXES = new Set(['email-status', 'email-mailboxes']);

const propsOf = (schema: unknown): Schema => {
  const p = (schema as { properties?: unknown } | null | undefined)?.properties;
  return typeof p === 'object' && p !== null ? (p as Schema) : {};
};
export const settingKeys = (schema: unknown): string[] => Object.keys(propsOf(schema));

/**
 * A tool's own form over its settings schema (plus which provider, which the card already says). The
 * dialog draws those settings itself, per provider: showing the form too would show each one twice.
 * Its action is not used either: some fill what is missing with defaults, or replace the tool's
 * default connection with the provider they are given.
 */
function repeatsSettings(panel: Panel, settingsSchema: unknown): boolean {
  if (panel.view.type !== 'form' || !panel.view.schema) return false;
  const known = new Set([...settingKeys(settingsSchema), 'providerId']);
  const keys = settingKeys(panel.view.schema);
  return keys.length > 0 && keys.every((k) => known.has(k));
}

/** The tool's panels as tabs, in manifest order: a form right after a table adds to that table. */
function tabsOf(panels: readonly Panel[]): SettingsTab[] {
  const tabs: SettingsTab[] = [];
  for (const p of panels) {
    const last = tabs.at(-1);
    if (p.view.type === 'form' && last?.panels.length === 1 && last.panels[0]!.view.type === 'table') last.panels.push(p);
    else tabs.push({ id: p.id, title: p.title, panels: [p] });
  }
  return tabs;
}

/** An `enum` list of provider ids shows the providers' names. */
function withProviderNames(schema: Schema | null, brands: ToolItem['brands'], providers: readonly ProviderView[]): Schema | null {
  if (!schema) return null;
  const names = new Map([...brands.map((b) => [b.providerId, b.shortName ?? b.name] as const), ...providers.map((p) => [p.id, p.shortName ?? p.name] as const)]);
  const properties = Object.fromEntries(
    Object.entries(propsOf(schema)).map(([k, v]) => {
      const items = (v as { items?: { enum?: unknown } }).items;
      if (!Array.isArray(items?.enum) || !items.enum.every((x) => names.has(x as string))) return [k, v];
      return [k, { ...(v as Schema), items: { ...items, 'x-labels': Object.fromEntries(names) } }];
    }),
  );
  return { ...schema, properties };
}

function without(schema: Schema | null, key: string | null | undefined): Schema | null {
  if (!schema || !key || !(key in propsOf(schema))) return schema;
  const properties = Object.fromEntries(Object.entries(propsOf(schema)).filter(([k]) => k !== key));
  return Object.keys(properties).length > 0 ? { ...schema, properties } : null;
}

export function settingsContent(args: {
  tool: Pick<ToolItem, 'id' | 'settingsSchema' | 'providers' | 'brands'>;
  providerId: string;
  /** The tool's `settings.tool` and `settings.automations` panels. */
  panels: readonly Panel[];
  connections: readonly ConnectionView[];
  /** The tool runs: its panels read through its own actions, which core refuses otherwise. */
  toolActive: boolean;
  /** This provider's key is saved (or it needs none). */
  hasKey: boolean;
}): SettingsContent {
  const { tool, providerId, connections } = args;
  const provider = tool.providers.find((p) => p.id === providerId);
  const none: SettingsContent = { own: null, shared: null, status: null, tabs: [], warnings: panelWarnings(args.panels), available: false };
  if (!provider) return none;
  const connection = connections.find((c) => c.providerId === providerId) ?? null;
  const own = without(
    withProviderNames(providerSettingsSchema(tool.settingsSchema, provider, tool.id), tool.brands, tool.providers),
    // A provider's own address is typed next to its key until that key is saved.
    provider.needsKey && !args.hasKey ? provider.baseUrlSetting : null,
  );
  const shared = withProviderNames(sharedSettingsSchema(tool.settingsSchema, tool.providers, tool.id), tool.brands, tool.providers);
  // The tool's panels are about the tool as it runs, on its default provider: shown there once.
  const panels = args.toolActive && connection?.default ? args.panels.filter((p) => !SHOWN_BY_MAILBOXES.has(p.id) && !repeatsSettings(p, tool.settingsSchema)) : [];
  const status = panels.find((p): p is StatusPanel => p.view.type === 'status') ?? null;
  const tabs = tabsOf(panels.filter((p) => p.view.type !== 'status').map(dialogPanel));
  return {
    own,
    shared,
    status,
    tabs,
    warnings: none.warnings,
    available:
      own !== null ||
      // Settings for every provider show on the providers in use (on all of them while none is).
      (shared !== null && (connection !== null || connections.length === 0)) ||
      tabs.length > 0 ||
      (status?.view.actions?.length ?? 0) > 0,
  };
}
