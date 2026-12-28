// Built-in tools: features that live in the core (no package, no download) but are published
// as manifest entries so `tools.list`, `system.describe` and the Tools screen show them as
// `active`. They cannot be installed, paused or uninstalled; the core always provides them.
import { ManifestV1, ZtrError } from '@ztr/sdk';

const base = {
  manifestVersion: 1,
  version: '1.0.0',
  coreApi: '^2.0.0',
  kind: 'embedded',
  license: 'Apache-2.0',
  provides: [],
  providers: [{ id: 'builtin', name: 'Built into the core', mode: 'code', auth: { type: 'none' }, egress: [] }],
  entry: 'builtin',
  risk: 'low',
  actions: [],
  ui: [],
  wizard: { recommendedFor: [] },
} as const;

/** Each entry's provider card in Settings → Tools: its short name and one line (always included). */
const entries = [
  {
    id: 'crm',
    name: 'CRM',
    summary: 'The Dashboard, contacts, replies and deals over the core records.',
    card: { shortName: 'Built-in CRM', tagline: 'Keep contacts, replies and deals together' },
  },
  {
    id: 'csv-import',
    name: 'CSV and manual import',
    summary: 'Import people from CSV or by hand, with a source-rights attestation.',
    card: { shortName: 'CSV import', tagline: 'Add contacts from a spreadsheet or by hand' },
  },
  {
    id: 'inbound-capture',
    name: 'Inbound capture',
    summary: 'Native form endpoint and first-party tracking script for inbound leads.',
    card: { shortName: 'Inbound forms', tagline: 'Capture leads from your website forms' },
  },
] as const;

/** Built-in manifests, validated against the SDK manifest schema at load. */
export const BUILTIN_MANIFESTS: readonly ManifestV1[] = entries.map(({ card, ...e }) =>
  ManifestV1.parse({ ...base, ...e, providers: [{ ...base.providers[0], ...card, listPrice: { model: 'included' } }] }),
);

const IDS = new Set(BUILTIN_MANIFESTS.map((m) => m.id));

export const isBuiltinTool = (id: string): boolean => IDS.has(id);

export const BUILTIN_MESSAGE = 'built into the core';

/** Throws `invalid_input` for a built-in tool id (it cannot be changed through `tools.*`). */
export function assertNotBuiltin(id: string): void {
  if (IDS.has(id)) throw new ZtrError('invalid_input', `tool "${id}" is ${BUILTIN_MESSAGE}`, { toolId: id });
}
