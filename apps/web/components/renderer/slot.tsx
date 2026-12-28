'use client';

import { useQuery } from '@tanstack/react-query';
import { Panel } from '@ztr/sdk';
import { api } from '@/lib/ztr/api';
import { actionKey } from '@/lib/ztr/query';
import type { PanelSlotName } from './context';

/** `ui.manifest`, cached; shared by every slot on the page. */
export function useUiManifest() {
  return useQuery<unknown, Error>({
    queryKey: actionKey('ui.manifest', {}),
    queryFn: () => api.runDynamic('ui.manifest', {}),
    staleTime: 60_000,
  });
}

type Entry = { ok: true; panel: Panel } | { ok: false; key: string };

/** The panel as the tool declared it: `raw` without the `toolId` core's ui.manifest adds. */
function withoutToolId(raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !('toolId' in raw)) return raw;
  const declared = { ...(raw as Record<string, unknown>) };
  delete declared.toolId;
  return declared;
}

/** Panels of one slot; each entry is re-validated against the SDK contract before it renders. */
export function slotPanels(manifest: unknown, name: PanelSlotName): Entry[] {
  const panels = (manifest as { panels?: unknown } | null | undefined)?.panels;
  if (panels === null || typeof panels !== 'object' || !Object.prototype.hasOwnProperty.call(panels, name)) return [];
  const list = (panels as Record<string, unknown>)[name];
  if (!Array.isArray(list)) return [];
  return list.map((raw, i): Entry => {
    // Core's ui.manifest adds `toolId` (who contributed the panel) to each declared panel; the
    // SDK `Panel` contract is strict, so it is taken off before the panel is validated.
    const parsed = Panel.safeParse(withoutToolId(raw));
    return parsed.success && parsed.data.slot === name ? { ok: true, panel: parsed.data } : { ok: false, key: `invalid-${i}` };
  });
}

function toolIdsOf(manifest: unknown, slot: PanelSlotName): (string | null)[] {
  const list = ((manifest as { panels?: Record<string, unknown> } | null | undefined)?.panels ?? {})[slot];
  if (!Array.isArray(list)) return [];
  return list.map((raw) => {
    const t = (raw as { toolId?: unknown } | null)?.toolId;
    return typeof t === 'string' ? t : null;
  });
}

/** The valid panels one tool put in `slot`, in manifest order. */
export function toolPanelsOf(manifest: unknown, slot: PanelSlotName, toolId: string): Panel[] {
  const toolIds = toolIdsOf(manifest, slot);
  return slotPanels(manifest, slot).flatMap((e, i) => (e.ok && toolIds[i] === toolId ? [e.panel] : []));
}
