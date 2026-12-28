'use client';

import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { api } from '@/lib/ztr/api';
import { useAction } from '@/lib/ztr/query';
import { errorText, newKey } from '../../../components/util';
import { DELIVERABILITY_TOOL, warmupVerified } from './warmup-verified';

/** The email-deliverability tool's provider, when it is installed: id and title. */
export function useWarmupProvider(): { id: string | null; title: string } | null {
  const tools = useAction('tools.list', {});
  const installed = tools.data?.modules.some((m) => m.id === DELIVERABILITY_TOOL && m.state !== 'available') ?? false;
  const status = useAction('tools.status', { id: DELIVERABILITY_TOOL }, { enabled: installed });
  if (!installed || !status.data) return null;
  const id = status.data.providerId ?? status.data.recommendedProviderId;
  const p = status.data.providers.find((x) => x.id === id);
  return { id, title: p?.name ?? id ?? 'the warm-up provider' };
}

/**
 * One mailbox's warm-up row. The toggle exists only for a provider that is switched here
 * (`WARMUP_VERIFIED`); starting warm-up sends mail, so it waits for an approval like any outbound.
 * Otherwise the row says where warm-up is managed.
 */
export function WarmupRow({ mailboxId, provider }: { mailboxId: string; provider: { id: string | null; title: string } }) {
  const qc = useQueryClient();
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!warmupVerified(provider.id)) {
    return (
      <p className="text-sm text-secondary-foreground" data-testid="warmup-row">
        Warm-up is managed in {provider.title}&apos;s dashboard
      </p>
    );
  }
  async function toggle(next: boolean) {
    setBusy(true);
    try {
      await api.runDynamic(next ? 'deliverability.warmup.start' : 'deliverability.warmup.stop', { mailboxId }, { idempotencyKey: newKey() });
      setOn(next);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
      await qc.invalidateQueries({ queryKey: ['action'] });
    }
  }
  return (
    <div className="flex items-center gap-3" data-testid="warmup-row">
      <Switch id={`warmup-${mailboxId}`} checked={on} disabled={busy} onCheckedChange={(v) => void toggle(v)} />
      <Label htmlFor={`warmup-${mailboxId}`}>Warm-up with {provider.title}</Label>
    </div>
  );
}
