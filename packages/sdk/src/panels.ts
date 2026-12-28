import { z } from 'zod';
import { refineSchemaAnnotations } from './options.js';

export const BusinessProfile = z.enum(['b2b-saas', 'b2b-agency-local', 'b2b-freelancer', 'b2b-other']);
export type BusinessProfile = z.infer<typeof BusinessProfile>;

const JsonSchemaObj = z.record(z.string(), z.unknown());
/** How a table column, detail field or counter value is shown. */
export const Format = z.enum(['text', 'badge', 'date', 'money', 'link']);

/** args values are literals or `$context.<name>` references resolved by the core. */
const Source = z
  .object({ action: z.string().min(1), args: z.record(z.string(), z.unknown()).optional() })
  .strict();

const RowAction = z
  .object({ label: z.string(), action: z.string().min(1), args: z.record(z.string(), z.unknown()) })
  .strict();

const TableView = z
  .object({
    type: z.literal('table'),
    source: Source,
    columns: z
      .array(z.object({ key: z.string(), label: z.string(), format: Format.optional() }).strict())
      .min(1),
    rowActions: z.array(RowAction).optional(),
  })
  .strict();

const DetailView = z
  .object({
    type: z.literal('detail'),
    source: Source,
    fields: z
      .array(z.object({ key: z.string(), label: z.string(), format: Format.optional() }).strict())
      .min(1),
  })
  .strict();

const FormView = z
  .object({
    type: z.literal('form'),
    action: z.string().min(1),
    /** Fields may carry `x-options` and `x-context` (see `options.ts`); they are validated here. */
    schema: JsonSchemaObj.superRefine(refineSchemaAnnotations('view.schema')).optional(),
    submitLabel: z.string(),
  })
  .strict();

const StatView = z
  .object({ type: z.literal('stat'), source: Source, valueKey: z.string(), label: z.string() })
  .strict();

/** A row of counters: `items[].key` read from the source output. */
const StatsView = z
  .object({
    type: z.literal('stats'),
    source: Source,
    items: z.array(z.object({ key: z.string(), label: z.string(), format: Format.optional() }).strict()).min(1),
  })
  .strict();

/** Per-step bars: `output[stepsKey]` is a list of rows with `labelKey` and a numeric `valueKey`. */
const FunnelView = z
  .object({
    type: z.literal('funnel'),
    source: Source,
    stepsKey: z.string(),
    labelKey: z.string(),
    valueKey: z.string(),
  })
  .strict();

/** Dated events: rows with `atKey`, `titleKey` and an optional `bodyKey`. */
const TimelineView = z
  .object({
    type: z.literal('timeline'),
    source: Source,
    atKey: z.string(),
    titleKey: z.string(),
    bodyKey: z.string().optional(),
  })
  .strict();

/** A health card: `output[stateKey]` and `output[messageKey]`, with buttons that call actions. */
const StatusView = z
  .object({
    type: z.literal('status'),
    source: Source,
    stateKey: z.string(),
    messageKey: z.string(),
    actions: z.array(RowAction).optional(),
  })
  .strict();

/**
 * Where a tool panel shows. Every slot sits inside a hub (Today, Prospecting, Contacts, Outreach,
 * Inbox, Deals, Settings); no tool adds a sidebar entry. `settings.tool` is the tool's own block on
 * Settings → Tools.
 */
export const PanelSlot = z.enum([
  'today.cards',
  'today.insights',
  'prospecting.source',
  'person.list.columns',
  'people.bulk_actions',
  'person.detail.tabs',
  'company.list.columns',
  'company.detail.sections',
  'campaign.detail.tabs',
  'outreach.tasks',
  'outreach.assets',
  'inbox.channel',
  'deal.detail.sections',
  'settings.tool',
  'settings.automations',
]);
export type PanelSlot = z.infer<typeof PanelSlot>;

/** Groups the person page's tabs: data about the person, outreach to them, deals with them. */
export const PanelGroup = z.enum(['data', 'outreach', 'deals']);

export const PANEL_WARNING_MAX = 240;

export const Panel = z
  .object({
    slot: PanelSlot,
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    title: z.string().min(1),
    /** Panels sharing `tab.id` render together under one tab titled `tab.title` (same slot). */
    tab: z
      .object({ id: z.string().regex(/^[a-z][a-z0-9-]*$/), title: z.string().min(1) })
      .strict()
      .optional(),
    /** Only on `person.detail.tabs`. */
    group: PanelGroup.optional(),
    /** Account or legal risk shown next to the panel. */
    warning: z.string().min(1).max(PANEL_WARNING_MAX).optional(),
    view: z.discriminatedUnion('type', [
      TableView,
      DetailView,
      FormView,
      StatView,
      StatsView,
      FunnelView,
      TimelineView,
      StatusView,
    ]),
  })
  .strict();
export type Panel = z.infer<typeof Panel>;

/** Every action id a panel calls. */
export function panelActionIds(p: Panel): string[] {
  const v = p.view;
  switch (v.type) {
    case 'table':
      return [v.source.action, ...(v.rowActions ?? []).map((a) => a.action)];
    case 'detail':
    case 'stat':
    case 'stats':
    case 'funnel':
    case 'timeline':
      return [v.source.action];
    case 'status':
      return [v.source.action, ...(v.actions ?? []).map((a) => a.action)];
    case 'form':
      return [v.action];
  }
}
