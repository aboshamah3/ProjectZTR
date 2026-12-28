/** The four Settings sections, in this order (one level of section navigation). */
export const SETTINGS_SECTIONS = [
  { id: 'tools', title: 'Tools & integrations', path: '/settings/tools' },
  { id: 'assistant', title: 'AI assistant', path: '/settings/assistant' },
  { id: 'sending', title: 'Sending & approvals', path: '/settings/sending' },
  { id: 'workspace', title: 'Workspace', path: '/settings/workspace' },
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id'];

/** The section a settings path belongs to; `/settings` itself opens on Tools & integrations. */
export function sectionOf(pathname: string | null | undefined): SettingsSectionId {
  const p = pathname ?? '';
  return SETTINGS_SECTIONS.find((s) => p === s.path || p.startsWith(`${s.path}/`))?.id ?? 'tools';
}
