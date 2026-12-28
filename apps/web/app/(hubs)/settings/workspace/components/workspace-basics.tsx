'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { PanelError } from '@/components/renderer/format';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { authClient } from '@/lib/ztr/auth-client';
import { can } from '@/lib/ztr/permissions';
import { useAction, useRunAction } from '@/lib/ztr/query';
import { useSession } from '@/providers/auth-provider';
import { errorText, formatDate, newKey } from '../../components/util';
import { validTimeZone } from '../../sending/components/rules';

interface Workspace {
  name: string | null;
  createdAt: string | null;
}

type FetchResult<T> = { data: T | null; error: { message?: string; statusText?: string } | null };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** The active workspace (Better Auth `organization/get-full-organization`). */
function useWorkspace() {
  const { activeWorkspaceId } = useSession();
  return useQuery({
    queryKey: ['workspace', activeWorkspaceId],
    enabled: activeWorkspaceId !== null,
    retry: false,
    queryFn: async (): Promise<Workspace> => {
      const r = (await authClient.$fetch('/organization/get-full-organization', {
        method: 'GET',
        query: { organizationId: activeWorkspaceId! },
      })) as FetchResult<unknown>;
      if (r.error) throw new Error(r.error.message ?? r.error.statusText ?? 'Could not load the workspace');
      const o = isObj(r.data) ? r.data : {};
      const created = o.createdAt;
      return {
        name: str(o.name),
        createdAt: typeof created === 'string' ? created : created instanceof Date ? created.toISOString() : null,
      };
    },
  });
}

const ROLE_TEXT: Record<string, string> = {
  owner: 'Owner: everything, including approvals, limits and ProjectZTR API keys.',
  admin: 'Admin: tools, keys, mailboxes and sending rules.',
  member: 'Member: works with contacts, deals and campaigns; changes wait for the owner’s approval.',
};

const TIME_ZONE_USE = 'Used for sending hours when a tool or a person has no time zone of its own, and for the day of your mailboxes.';

function TimeZoneForm({ saved }: { saved: string }) {
  const update = useRunAction('policy.settings.update');
  const [zone, setZone] = useState(saved);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setZone(saved), [saved]);

  function save(e: FormEvent) {
    e.preventDefault();
    if (!validTimeZone(zone)) {
      setError('Use a time zone name such as Europe/London or America/New_York.');
      return;
    }
    setError(null);
    update.mutate(
      { input: { timezone: zone.trim() }, idempotencyKey: newKey() },
      { onSuccess: () => toast.success('Time zone saved'), onError: (err) => setError(errorText(err)) },
    );
  }

  return (
    <form onSubmit={save} noValidate className="flex max-w-xl flex-col gap-1.5">
      <Label htmlFor="workspace-tz">Time zone</Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          id="workspace-tz"
          value={zone}
          placeholder="Europe/London"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'workspace-tz-error workspace-tz-use' : 'workspace-tz-use'}
          onChange={(e) => setZone(e.target.value)}
        />
        <Button type="submit" variant="outline" className="self-start" disabled={update.isPending}>
          Save time zone
        </Button>
      </div>
      {error ? (
        <p id="workspace-tz-error" role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <p id="workspace-tz-use" className="text-xs text-muted-foreground">
        {TIME_ZONE_USE}
      </p>
    </form>
  );
}

/** The workspace's time zone: everybody reads it, whoever holds `policy:manage` changes it. */
function TimeZone() {
  const { role, roleLoading } = useSession();
  const policy = useAction('policy.settings.get', {});
  if (policy.error) return <PanelError error={policy.error} title="Couldn't load the time zone" />;
  if (!policy.data || roleLoading) return <Skeleton className="h-16 w-full max-w-xl" />;
  if (can(role, 'policy:manage')) return <TimeZoneForm saved={policy.data.timezone} />;
  return (
    <div className="flex max-w-xl flex-col gap-1.5 text-sm" data-testid="workspace-time-zone">
      <p>
        <span className="text-muted-foreground">Time zone:</span> {policy.data.timezone}
      </p>
      <p className="text-xs text-muted-foreground">{TIME_ZONE_USE} Only the workspace owner or an admin can change it.</p>
    </div>
  );
}

export function WorkspaceBasics() {
  const { user, role } = useSession();
  const ws = useWorkspace();
  return (
    <div className="flex flex-col gap-5">
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]" data-testid="workspace-basics">
        <dt className="text-muted-foreground">Workspace</dt>
        <dd>{ws.isPending ? <Skeleton className="h-5 w-40" /> : (ws.data?.name ?? '—')}</dd>
        {ws.data?.createdAt ? (
          <>
            <dt className="text-muted-foreground">Created</dt>
            <dd>{formatDate(ws.data.createdAt)}</dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">Signed in as</dt>
        <dd className="break-words">{user?.email ?? '—'}</dd>
        <dt className="text-muted-foreground">Your role</dt>
        <dd>{role ? (ROLE_TEXT[role] ?? role) : '—'}</dd>
      </dl>
      <TimeZone />
    </div>
  );
}
