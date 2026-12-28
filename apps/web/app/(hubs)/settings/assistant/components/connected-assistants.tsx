'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { authClient } from '@/lib/ztr/auth-client';
import { useRunAction } from '@/lib/ztr/query';
import { formatDate } from '../../components/util';

interface Consent {
  id: string;
  clientId: string;
  scopes: string[];
  createdAt: string | null;
  updatedAt: string | null;
}

type FetchResult<T> = { data: T | null; error: { message?: string } | null };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const dateOf = (v: unknown): string | null => (typeof v === 'string' ? v : v instanceof Date ? v.toISOString() : null);

/** The person's OAuth consents (the assistants they allowed), with each client's name. */
async function loadConsents(): Promise<(Consent & { name: string })[]> {
  const r = (await authClient.$fetch('/oauth2/get-consents', { method: 'GET' })) as FetchResult<unknown>;
  if (r.error) throw new Error('consents not loaded');
  if (!Array.isArray(r.data)) return [];
  const consents: Consent[] = r.data.flatMap((c) =>
    isObj(c) && typeof c.id === 'string' && typeof c.clientId === 'string'
      ? [
          {
            id: c.id,
            clientId: c.clientId,
            scopes: Array.isArray(c.scopes) ? c.scopes.filter((s): s is string => typeof s === 'string') : [],
            createdAt: dateOf(c.createdAt),
            updatedAt: dateOf(c.updatedAt),
          },
        ]
      : [],
  );
  return Promise.all(
    consents.map(async (c) => {
      const p = (await authClient
        .$fetch('/oauth2/public-client', { method: 'GET', query: { client_id: c.clientId } })
        .catch(() => ({ data: null, error: null }))) as FetchResult<unknown>;
      const name = isObj(p.data) && typeof p.data.client_name === 'string' && p.data.client_name.trim() ? p.data.client_name : 'An AI assistant';
      return { ...c, name };
    }),
  );
}

/**
 * The assistants this person allowed (their OAuth consents), when there are any. Real
 * authorization data only: nothing shows until an assistant has signed in and been allowed, but a
 * list that did not load says so, since it may hold one the person wants to disconnect.
 */
export function ConnectedAssistants() {
  const q = useQuery({ queryKey: ['oauth-consents'], queryFn: loadConsents, retry: false });
  const qc = useQueryClient();
  const revoke = useRunAction('assistants.revoke');
  const [confirm, setConfirm] = useState<(Consent & { name: string }) | null>(null);
  const disconnect = (c: Consent & { name: string }) =>
    revoke.mutate(
      { input: { clientId: c.clientId } },
      {
        onSuccess: () => {
          toast.success(`${c.name} is disconnected.`);
          void qc.invalidateQueries({ queryKey: ['oauth-consents'] });
        },
        onError: (e) => toast.error(e.message || 'Could not disconnect the assistant.'),
      },
    );
  if (q.isError && q.data === undefined) {
    return (
      <div className="flex flex-wrap items-center gap-3 text-sm" role="alert">
        <span className="text-destructive">Couldn&apos;t load the assistants you allowed.</span>
        <Button size="sm" variant="outline" onClick={() => void q.refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  if (!q.data || q.data.length === 0) return null;
  return (
    <details className="text-sm" data-testid="connected-assistants">
      <summary className="cursor-pointer font-medium text-secondary-foreground">
        Assistants you allowed ({q.data.length})
      </summary>
      <ul className="mt-3 flex flex-col divide-y divide-border rounded-md border border-border">
        {q.data.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <span className="font-medium">{c.name}</span>
            <span className="flex items-center gap-3">
              <span className="text-xs text-muted-foreground">
                Allowed {formatDate(c.createdAt)}
                {c.updatedAt && c.updatedAt !== c.createdAt ? ` · renewed ${formatDate(c.updatedAt)}` : ''}
              </span>
              <Button size="sm" variant="outline" disabled={revoke.isPending} onClick={() => setConfirm(c)}>
                Disconnect
              </Button>
            </span>
          </li>
        ))}
      </ul>
      <AlertDialog open={confirm !== null} onOpenChange={(o) => (o ? null : setConfirm(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect {confirm?.name ?? 'this assistant'}?</AlertDialogTitle>
            <AlertDialogDescription>
              It loses access to this workspace right away. To use it again, connect it and allow it again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirm) disconnect(confirm);
                setConfirm(null);
              }}
            >
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </details>
  );
}
