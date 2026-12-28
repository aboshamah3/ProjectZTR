'use client';

import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { api } from '@/lib/ztr/api';
import type { ToolView } from '@/lib/ztr/connections';
import { useAction } from '@/lib/ztr/query';
import { errorText, newKey } from '@/app/(hubs)/settings/components/util';
import { ProviderCards } from './provider-cards';

/** The provider id of a `tool.<id>.<providerId>` credential name. */
function providerOf(toolId: string, credentialName: string | undefined): string | undefined {
  const prefix = `tool.${toolId}.`;
  return credentialName?.startsWith(prefix) ? credentialName.slice(prefix.length) : undefined;
}

const activeIds = (v: Pick<ToolView, 'connections'> | undefined) => new Set((v?.connections ?? []).filter((c) => c.state === 'active').map((c) => c.providerId));

/**
 * The tool's provider cards (the same `ProviderCards` as the tool page), loaded from `tools.status`.
 * `onConnected` runs once a connection that did not work before works now (Make default and
 * Disconnect leave the cards open).
 */
function ConnectCards({
  toolId,
  preferredId,
  onConnected,
}: {
  toolId: string;
  preferredId: string | undefined;
  onConnected: (view: ToolView, providerName: string) => void;
}) {
  const status = useAction('tools.status', { id: toolId });
  const s = status.data;
  // What worked when the cards opened: a change that adds nothing new keeps them open.
  const before = useRef<Set<string> | null>(null);
  if (s && before.current === null) before.current = activeIds(s);
  if (status.isError) return <p className="text-sm text-destructive">{errorText(status.error)}</p>;
  if (!s) return <Skeleton className="h-32 w-full" />;
  return (
    <ProviderCards
      toolId={toolId}
      providers={s.providers}
      connections={s.connections}
      recommendedProviderId={preferredId ?? s.recommendedProviderId}
      openProviderId={preferredId}
      newPermissions={s.newPermissions}
      onChange={(view) => {
        const known = before.current ?? new Set<string>();
        const fresh = (view.connections ?? []).find((c) => c.state === 'active' && !known.has(c.providerId));
        before.current = activeIds(view);
        if (fresh) onConnected(view, view.providers.find((p) => p.id === fresh.providerId)?.name ?? fresh.providerId);
      }}
    />
  );
}

/**
 * "Connect <provider>" in place: the tool's provider cards open where the person is, in
 * a dialog. One paste and one click: the key is
 * saved once for the vendor, the tool is connected and checked, and the cards answer in plain
 * words. As soon as a provider works the cards close, the page refetches and `onConnected` runs:
 * the person is back where they were, nothing navigates. Closing drops whatever was typed.
 * A provider without a key (`needsKey={false}`) is saved and checked in one click, no cards.
 */
export function ConnectInline({
  toolId,
  credentialName,
  provider,
  providerId,
  toolName,
  needsKey = true,
  onConnected,
  open: openProp,
  onOpenChange,
  trigger = true,
  label,
}: {
  toolId: string;
  /** `tool.<id>.<providerId>` of the provider to offer first (kept for callers; `providerId` wins). */
  credentialName?: string | undefined;
  /** Display name of the provider ("MillionVerifier"), for the button. */
  provider: string;
  /** The provider whose card comes first. Defaults to the last part of `credentialName`, else the recommended one. */
  providerId?: string | undefined;
  toolName?: string | undefined;
  /** Unused since the cards read the provider's key fields from `tools.status`; kept for callers. */
  credentialSchema?: unknown;
  /** Unused since each card has its own "Get a key"; kept for callers. */
  signupUrl?: string | null | undefined;
  needsKey?: boolean;
  /** Called once a provider is connected and works (Settings shows "Back to where you were"). */
  onConnected?: () => void;
  /** Controlled (the setup helper opens it from its own button). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** False: no button of its own, only the cards. */
  trigger?: boolean;
  /** The button's text; defaults to "Connect <provider>". */
  label?: string;
}) {
  const qc = useQueryClient();
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const setOpen = (v: boolean) => {
    setOpenState(v);
    onOpenChange?.(v);
  };
  const [busy, setBusy] = useState(false);
  const pid = providerId ?? providerOf(toolId, credentialName);
  const buttonText = label ?? `Connect ${provider}`;
  // Only for the dialog's title: one provider is named, several are the tool's.
  const status = useAction('tools.status', { id: toolId }, { enabled: open && needsKey });
  const several = (status.data?.providers.length ?? 0) > 1;
  const title = several ? `Connect ${toolName ?? status.data?.name ?? provider}` : `Connect ${status.data?.providers[0]?.name ?? provider}`;

  async function connected(_view: ToolView, name: string) {
    setOpen(false);
    toast.success(`${name} connected`);
    await qc.invalidateQueries({ queryKey: ['action'] });
    onConnected?.();
  }

  async function connectWithoutKey() {
    setBusy(true);
    try {
      await api.run('tools.configure', { id: toolId, ...(pid ? { providerId: pid } : {}) }, { idempotencyKey: newKey() });
      await qc.invalidateQueries({ queryKey: ['action'] });
      onConnected?.();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  if (!needsKey) {
    return (
      <div>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void connectWithoutKey()}>
          {busy ? 'Connecting...' : buttonText}
        </Button>
      </div>
    );
  }

  const cards = <ConnectCards toolId={toolId} preferredId={pid} onConnected={(v, n) => void connected(v, n)} />;

  return (
    <div>
      {trigger ? (
        <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
          {buttonText}
        </Button>
      ) : null}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className={several ? 'sm:max-w-3xl' : 'sm:max-w-md'}>
          <DialogHeader className="mb-4">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {`Paste a key and click Connect${toolName ? ` to use ${toolName}` : ''}. The key is stored encrypted and never shown again. You stay on this page.`}
            </DialogDescription>
          </DialogHeader>
          {open ? cards : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
