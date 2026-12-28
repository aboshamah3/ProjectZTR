'use client';

import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Ban, Copy, Pencil, Trash2 } from 'pulsoicon-react';
import { toast } from 'sonner';
import { TimelineEntry } from '@/components/hub/person-timeline';
import { useUiManifest } from '@/components/renderer/slot';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { api } from '@/lib/ztr/api';
import { actionKey } from '@/lib/ztr/query';
import { toolStateOf } from '@/lib/ztr/tool-state';
import { errorMessage, textOf, type PersonView } from './format';
import { doNotContactReason, linkLabel, REFRESH_MS, sourceLabel, VERIFICATION_LABEL, webHref } from './contacts-model';

/** Entries of recent history shown in the row; the rest opens in the history modal. */
const RECENT_HISTORY = 3;

/** `people.get` plus the saved lists the person is in (core adds `lists`). */
export type ContactView = PersonView & { lists?: { id: string; name: string }[] };

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-sm text-mono">{children}</dd>
    </div>
  );
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success('Email copied');
  } catch {
    toast.error('Could not copy; select the address instead');
  }
}

function Score({ personId }: { personId: string }) {
  const q = useQuery({
    queryKey: actionKey('scoring.get', { personId }),
    queryFn: () => api.runDynamic('scoring.get', { personId }) as Promise<{ scored?: boolean; fit?: number | null }>,
  });
  if (q.isPending) return <Skeleton className="h-4 w-10" />;
  if (q.isError || !q.data?.scored || typeof q.data.fit !== 'number') return <span className="text-muted-foreground">Not scored yet</span>;
  return <span>{Math.round(q.data.fit)}</span>;
}

function RecentHistory({ personId }: { personId: string }) {
  const q = useQuery({
    queryKey: actionKey('people.timeline', { personId, limit: RECENT_HISTORY }),
    queryFn: () => api.run('people.timeline', { personId, limit: RECENT_HISTORY }),
    refetchInterval: REFRESH_MS,
  });
  if (q.isPending) return <Skeleton className="h-16 w-full" />;
  if (q.isError) return <p className="text-sm text-destructive">{errorMessage(q.error, 'Could not load the history')}</p>;
  if (q.data.items.length === 0) return <p className="text-sm text-muted-foreground">Nothing has happened with this contact yet.</p>;
  return (
    <ul className="divide-y divide-border">
      {q.data.items.map((item) => (
        <TimelineEntry key={item.id} item={item} />
      ))}
    </ul>
  );
}

/**
 * The opened row of one contact: loaded only when the row opens (`people.get`), refreshed like the
 * table. Do-not-contact status first, then email (copyable), phone, links, company, lists, source,
 * score and verification, a short recent history, and the actions.
 */
export function ContactDetails({
  personId,
  canErase,
  onEdit,
  onSuppress,
  onErase,
  onHistory,
}: {
  personId: string;
  canErase: boolean;
  onEdit: (p: ContactView) => void;
  onSuppress: (p: ContactView) => void;
  onErase: (p: ContactView) => void;
  onHistory: (p: ContactView) => void;
}) {
  const manifest = useUiManifest();
  const scoring = manifest.data ? toolStateOf(manifest.data, 'scoring')?.state === 'active' : false;
  const person = useQuery({
    queryKey: actionKey('people.get', { personId }),
    queryFn: () => api.run('people.get', { personId }) as Promise<ContactView>,
    refetchInterval: REFRESH_MS,
  });

  if (person.isPending) {
    return (
      <div className="flex flex-col gap-3 p-5" aria-busy="true">
        <Skeleton className="h-5 w-1/3" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }
  if (person.isError) {
    return (
      <div className="p-5">
        <Alert variant="destructive" appearance="light">
          <AlertTitle>{errorMessage(person.error, 'Could not load this contact')}</AlertTitle>
          <AlertDescription>
            <Button size="sm" variant="outline" onClick={() => void person.refetch()}>
              Try again
            </Button>
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  const p = person.data;
  const erased = p.erasedAt !== null;
  const dnc = doNotContactReason((p as { nextAction?: unknown }).nextAction);
  const emails = p.contactPoints.filter((c) => c.kind === 'email');
  const phones = p.contactPoints.filter((c) => c.kind === 'phone');
  const org = p.organizations.find((o) => o.isPrimary) ?? p.organizations[0];
  const title = textOf(p.values.title) || org?.title || '';
  const links = [webHref(p.values.linkedin_url), webHref(p.values.domain ?? org?.domain)].filter((h): h is string => h !== null);
  const source = sourceLabel(p);
  const lists = p.lists ?? [];

  return (
    <div className="flex flex-col gap-5 p-5" data-testid="contact-details">
      {erased ? (
        <Alert variant="destructive" appearance="light">
          <AlertTitle>This contact was erased. Only a suppression record is kept.</AlertTitle>
        </Alert>
      ) : dnc !== null ? (
        <Alert variant="warning" appearance="light" data-testid="do-not-contact">
          <AlertTitle>Do not contact</AlertTitle>
          <AlertDescription>Nothing is sent to this contact: {dnc}.</AlertDescription>
        </Alert>
      ) : null}

      <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Field label={emails.length > 1 ? 'Emails' : 'Email'}>
          {emails.length === 0 ? (
            <span className="text-muted-foreground">No email</span>
          ) : (
            <ul className="flex flex-col gap-1">
              {emails.map((e) => (
                <li key={e.id} className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
                  <a href={`mailto:${e.value}`} className="min-w-0 max-w-full break-all font-medium hover:text-primary-accent">
                    {e.value}
                  </a>
                  <Button type="button" mode="icon" size="sm" variant="dim" aria-label={`Copy ${e.value}`} onClick={() => void copy(e.value)}>
                    <Copy className="size-3.5" animated={false} />
                  </Button>
                  <Badge variant={e.verificationState === 'valid' ? 'success' : e.verificationState === 'invalid' ? 'destructive' : e.verificationState === 'risky' ? 'warning' : 'secondary'} appearance="light" size="sm">
                    {VERIFICATION_LABEL[e.verificationState] ?? 'Not checked'}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
        </Field>
        <Field label="Phone">
          {phones.length === 0 ? (
            <span className="text-muted-foreground">No phone</span>
          ) : (
            <ul className="flex flex-col gap-1">
              {phones.map((ph) => (
                <li key={ph.id} dir="ltr" className="text-start">
                  <a href={`tel:${ph.value}`} className="hover:text-primary-accent">
                    {ph.value}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </Field>
        <Field label="Company">
          {org ? (
            <span dir="auto">
              {org.name}
              {title ? <span className="text-muted-foreground">, {title}</span> : null}
            </span>
          ) : title ? (
            <span dir="auto">{title}</span>
          ) : (
            <span className="text-muted-foreground">No company</span>
          )}
        </Field>
        <Field label="Links">
          {links.length === 0 ? (
            <span className="text-muted-foreground">None</span>
          ) : (
            <span className="flex flex-wrap gap-x-3 gap-y-1">
              {links.map((h) => (
                <a key={h} href={h} target="_blank" rel="noopener noreferrer" className="text-primary-accent hover:underline">
                  {linkLabel(h)}
                </a>
              ))}
            </span>
          )}
        </Field>
        <Field label="Lists">
          {lists.length === 0 ? <span className="text-muted-foreground">In no list</span> : <span dir="auto">{lists.map((l) => l.name).join(', ')}</span>}
        </Field>
        <Field label="Source">{source ?? <span className="text-muted-foreground">Not recorded</span>}</Field>
        {scoring && (
          <Field label="Score">
            <Score personId={p.id} />
          </Field>
        )}
      </dl>

      <section aria-label="Recent history" className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-sm font-medium text-mono">Recent history</h3>
          <Button type="button" variant="ghost" size="sm" onClick={() => onHistory(p)}>
            Full history
          </Button>
        </div>
        <RecentHistory personId={p.id} />
      </section>

      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={erased} onClick={() => onEdit(p)}>
          <Pencil animated={false} /> Edit
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={erased || dnc !== null} onClick={() => onSuppress(p)}>
          <Ban animated={false} /> Do not contact
        </Button>
        {canErase && (
          <Button type="button" size="sm" variant="outline" disabled={erased} onClick={() => onErase(p)}>
            <Trash2 animated={false} /> Erase
          </Button>
        )}
      </div>
    </div>
  );
}
