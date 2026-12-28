'use client';

import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Alert, AlertContent, AlertDescription, AlertIcon, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Info, Key } from 'pulsoicon-react';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { authClient } from '@/lib/ztr/auth-client';
import { useSession } from '@/providers/auth-provider';
import { errorText, formatDate } from '../../components/util';

/** Core's workspace key configuration (`apps/core/src/auth/auth.config.ts`). */
const CONFIG_ID = 'workspace';

export interface ApiKeyRow {
  id: string;
  name: string | null;
  start: string | null;
  createdAt: string | null;
  metadata: Record<string, unknown> | null;
}

/**
 * Roles core lets manage workspace keys: Better Auth grants `apiKey:*` to the workspace
 * owner only (no role lists `apiKey`), so other roles get a 403 from every key endpoint.
 */
const KEY_MANAGER_ROLES: readonly string[] = ['owner'];

const OPERATOR_WARNING =
  'An operator key acts as you, the owner: it can change settings, connect tools and approve outbound messages. Give it only to an assistant you trust and keep it secret.';

type FetchResult<T> = { data: T | null; error: { message?: string; statusText?: string } | null };

async function call<T>(path: string, init: { method: 'GET' | 'POST'; query?: Record<string, string>; body?: unknown }): Promise<T> {
  const r = (await authClient.$fetch(path, init as never)) as FetchResult<T>;
  if (r.error) throw new Error(r.error.message ?? r.error.statusText ?? 'The request failed');
  return r.data as T;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function toRow(v: unknown): ApiKeyRow | null {
  if (!isObj(v) || typeof v.id !== 'string') return null;
  return {
    id: v.id,
    name: typeof v.name === 'string' ? v.name : null,
    start: typeof v.start === 'string' ? v.start : null,
    createdAt: typeof v.createdAt === 'string' ? v.createdAt : v.createdAt instanceof Date ? v.createdAt.toISOString() : null,
    metadata: isObj(v.metadata) ? v.metadata : null,
  };
}

/** Workspace API keys through Better Auth's api-key endpoints. A new key is shown once, never stored. */
export function ApiKeys() {
  const { activeWorkspaceId, role, roleLoading } = useSession();
  const qc = useQueryClient();
  const queryKey = ['api-keys', activeWorkspaceId] as const;
  const canManage = role !== null && KEY_MANAGER_ROLES.includes(role);
  const keys = useQuery({
    queryKey,
    enabled: activeWorkspaceId !== null && canManage,
    queryFn: async () => {
      const out = await call<unknown>('/api-key/list', { method: 'GET', query: { configId: CONFIG_ID, organizationId: activeWorkspaceId! } });
      const list = Array.isArray(out) ? out : isObj(out) && Array.isArray(out.apiKeys) ? out.apiKeys : [];
      return list.map(toRow).filter((r): r is ApiKeyRow => r !== null);
    },
  });

  const [name, setName] = useState('');
  const [operator, setOperator] = useState(false);
  const [created, setCreated] = useState<{ name: string; key: string } | null>(null);
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  const isOwner = role === 'owner';

  const create = useMutation({
    mutationFn: async () =>
      call<{ key?: unknown; name?: unknown }>('/api-key/create', {
        method: 'POST',
        body: {
          configId: CONFIG_ID,
          organizationId: activeWorkspaceId,
          name: name.trim(),
          // Core sets the key's role (and checks operator) from your membership; it never
          // takes a role from the request.
          metadata: { operator: isOwner && operator },
        },
      }),
    onSuccess: (r) => {
      if (typeof r?.key === 'string') setCreated({ name: name.trim(), key: r.key });
      setName('');
      setOperator(false);
      void qc.invalidateQueries({ queryKey });
    },
    onError: (e) => toast.error(errorText(e, 'Could not create the key')),
  });

  const remove = useMutation({
    mutationFn: async (keyId: string) => call<unknown>('/api-key/delete', { method: 'POST', body: { configId: CONFIG_ID, keyId } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey }),
    onError: (e) => toast.error(errorText(e, 'Could not delete the key')),
  });

  async function copyKey(key: string) {
    if (!(await copyToClipboard(key))) toast.error('Could not copy; select the key instead');
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    setCreated(null);
    create.mutate();
  }

  return (
    <div className="flex flex-col gap-5" data-testid="api-keys">
        <p className="text-sm text-secondary-foreground">
          Keys that let your own scripts, the ztr command line or an assistant reach ProjectZTR. They are not the keys of outside services
          (Apollo, Apify and others): those are under Tools &amp; integrations.
        </p>
        {roleLoading ? <Skeleton className="h-16 w-full" data-testid="api-keys-loading" /> : null}
        {!canManage && !roleLoading ? (
          <p className="text-sm text-muted-foreground" data-testid="api-keys-owner-only">
            Only the workspace owner can create and manage API keys. Ask the owner for a key.
          </p>
        ) : null}
        {canManage && created ? (
          <Alert variant="success" appearance="light">
            <AlertIcon>
              <Key animated={false} />
            </AlertIcon>
            <AlertContent>
              <AlertTitle>Copy the key for “{created.name}” now</AlertTitle>
              <AlertDescription>
                <span className="block">It is shown only once. If you lose it, delete it and create a new one.</span>
                <code className="mt-2 block break-all rounded bg-muted px-2 py-1 font-mono text-sm" data-testid="new-api-key">
                  {created.key}
                </code>
                <span className="mt-2 flex gap-2">
                  <Button size="sm" variant="outline" type="button" onClick={() => void copyKey(created.key)}>
                    {isCopied ? 'Copied' : 'Copy key'}
                  </Button>
                  <Button size="sm" variant="ghost" type="button" onClick={() => setCreated(null)}>
                    Done
                  </Button>
                </span>
              </AlertDescription>
            </AlertContent>
          </Alert>
        ) : null}

        {canManage ? (
          <form onSubmit={submit} className="flex flex-col gap-4 rounded-lg border border-border p-4" aria-label="Create an API key">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="key-name">Key name</Label>
              <Input id="key-name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} />
            </div>
            {isOwner ? (
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-3">
                  <Switch id="key-operator" checked={operator} onCheckedChange={setOperator} />
                  <Label htmlFor="key-operator">Operator key</Label>
                </div>
                {operator ? (
                  <Alert variant="warning" appearance="light">
                    <AlertIcon>
                      <Info animated={false} />
                    </AlertIcon>
                    <AlertContent>
                      <AlertDescription>{OPERATOR_WARNING}</AlertDescription>
                    </AlertContent>
                  </Alert>
                ) : null}
              </div>
            ) : null}
            <div>
              <Button type="submit" variant="primary" disabled={create.isPending || name.trim() === '' || activeWorkspaceId === null}>
                Create key
              </Button>
            </div>
          </form>
        ) : null}

        {keys.error ? <p className="text-sm text-destructive">{errorText(keys.error, 'Could not load keys')}</p> : null}
        {keys.data && keys.data.length > 0 ? (
          <Table aria-label="API keys">
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Starts with</TableHead>
                <TableHead>Created</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {keys.data.map((k) => (
                <TableRow key={k.id}>
                  <TableCell>
                    {k.name ?? 'Unnamed key'}{' '}
                    {k.metadata?.operator === true ? (
                      <Badge variant="warning" appearance="light" size="sm">
                        operator
                      </Badge>
                    ) : null}
                  </TableCell>
                  <TableCell className="font-mono text-xs">{k.start ? `${k.start}…` : '—'}</TableCell>
                  <TableCell>{formatDate(k.createdAt)}</TableCell>
                  <TableCell className="text-end">
                    <Button size="sm" variant="outline" disabled={remove.isPending} onClick={() => remove.mutate(k.id)}>
                      Delete
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : keys.isSuccess ? (
          <p className="text-sm text-muted-foreground">No API keys yet.</p>
        ) : null}
    </div>
  );
}
