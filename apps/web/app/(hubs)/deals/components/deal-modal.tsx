'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Pencil, Trash2 } from 'pulsoicon-react';
import { Button } from '@/components/ui/button';
import DialogContent, { Dialog, DialogBody, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { useUiManifest } from '@/components/renderer/slot';
import { api } from '@/lib/ztr/api';
import { actionKey } from '@/lib/ztr/query';
import { DeleteDealDialog, EditDealDialog } from './deal-actions';
import { dealValue, formatDate, timeInStage } from './deal-card';
import { DealMeetings, formatWhen, splitMeetings, useDealMeetings } from './deal-meetings';
import { DealPayments, useDealLinks } from './deal-payments';
import { contactHref, REFRESH_MS, useDealWritesContext, useStages, type Deal } from './deals-data';
import { StageMenu } from './stage-menu';

/**
 * Whether a tool's parts show in the app: installed and `showsInUi` on core's side. Core's
 * `ui.manifest` carries a tool's panels exactly when both hold, each panel naming its `toolId`.
 */
function toolShown(manifest: unknown, toolId: string): boolean {
  const panels = (manifest as { panels?: unknown } | null | undefined)?.panels;
  if (panels === null || typeof panels !== 'object') return false;
  return Object.values(panels as Record<string, unknown>).some(
    (list) => Array.isArray(list) && list.some((p) => (p as { toolId?: unknown } | null)?.toolId === toolId),
  );
}

function useDeal(dealId: string | null) {
  const input = { dealId: dealId ?? '' };
  return useQuery({
    queryKey: actionKey('deals.get', input),
    queryFn: () => api.run('deals.get', input),
    enabled: dealId !== null,
    refetchInterval: REFRESH_MS,
  });
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-4 border-b border-border py-2.5 text-sm last:border-b-0">
      <dt className="shrink-0 text-secondary-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-end font-medium text-mono">{children}</dd>
    </div>
  );
}

function Body({ dealId, now, onClose }: { dealId: string; now: number; onClose: () => void }) {
  const got = useDeal(dealId);
  const writes = useDealWritesContext();
  const { stages } = useStages();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const manifest = useUiManifest();
  const bookingShown = toolShown(manifest.data, 'booking');
  const paymentsShown = toolShown(manifest.data, 'payments');
  const deal = got.data;
  const personId = deal?.person?.id ?? null;
  const meetings = useDealMeetings(personId, dealId, bookingShown);
  const links = useDealLinks(dealId, paymentsShown);

  if (got.isError && !deal) {
    const missing = (got.error as { code?: unknown } | null)?.code === 'not_found';
    return (
      <div className="flex flex-col items-start gap-3" role="alert">
        <p className="text-sm text-destructive">{missing ? 'This deal no longer exists.' : "Couldn't load the deal."}</p>
        {missing ? null : (
          <Button variant="outline" size="sm" onClick={() => void got.refetch()}>
            Try again
          </Button>
        )}
      </div>
    );
  }
  if (!deal) return <Skeleton className="h-64 w-full" data-testid="deal-modal-loading" />;

  const next = splitMeetings(meetings.meetings, now).upcoming[0];
  const last = deal.lastMessage;
  const name = deal.organization?.name ?? deal.title;
  const personName = deal.person ? (deal.person.displayName ?? deal.person.email ?? deal.person.phone ?? 'Unnamed contact') : null;
  // The board's and list's shape of this deal, for an optimistic move.
  const asListed: Deal = { ...deal, personName, organizationName: deal.organization?.name ?? null };
  const stageId = writes.moves.get(deal.id)?.to ?? deal.stageId;

  return (
    <div className="flex flex-col gap-6">
      <dl className="flex flex-col">
        <Field label="Stage">
          <StageMenu
            stages={stages.length > 0 ? stages : [{ ...deal.stage, position: 0 }]}
            stageId={stages.length > 0 ? stageId : deal.stage.id}
            canEdit={writes.canEdit && stages.length > 0}
            dealName={name}
            onChange={(to) => writes.move(asListed, to)}
          />
        </Field>
        <Field label="Contact">
          {deal.person ? (
            <Link href={contactHref(deal.person.id)} className="hover:text-primary hover:underline" dir="auto" data-testid="deal-modal-contact">
              {personName}
            </Link>
          ) : (
            'None'
          )}
        </Field>
        {deal.person?.email && deal.person.displayName ? <Field label="Email">{deal.person.email}</Field> : null}
        <Field label="Company">{deal.organization ? <span dir="auto">{deal.organization.name}</span> : 'None'}</Field>
        <Field label="Deal value">
          <span data-testid="deal-modal-value">{dealValue(deal)}</span>
        </Field>
        <Field label="Time in stage">{timeInStage(deal.updatedAt, now).long}</Field>
        {bookingShown && next ? <Field label="Next meeting">{formatWhen(next.startsAt)}</Field> : null}
        <Field label="Created">{formatDate(deal.createdAt)}</Field>
        {deal.closedAt ? <Field label="Closed">{formatDate(deal.closedAt)}</Field> : null}
      </dl>

      {deal.person ? (
        <section className="flex flex-col gap-1.5">
          <h3 className="text-sm font-semibold text-mono">Last message</h3>
          {last ? (
            <p className="text-sm">
              <span className="text-secondary-foreground">
                {last.direction === 'in' ? 'They wrote' : 'You wrote'} · {formatWhen(last.at)}
              </span>
              <span className="block break-words" dir="auto">
                {last.summary}
              </span>
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">No messages yet.</p>
          )}
        </section>
      ) : null}

      {bookingShown ? <DealMeetings meetings={meetings.meetings} loading={meetings.loading} error={meetings.error} now={now} /> : null}
      {paymentsShown ? <DealPayments links={links.links} loading={links.loading} error={links.error} /> : null}

      {writes.canEdit ? (
        <div className="flex flex-wrap items-center gap-2" data-testid="deal-modal-actions">
          <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
            <Pencil animated={false} aria-hidden />
            Edit
          </Button>
          <Button variant="outline" size="sm" className="text-destructive" onClick={() => setDeleting(true)}>
            <Trash2 animated={false} aria-hidden />
            Delete
          </Button>
          <EditDealDialog deal={deal} open={editing} onOpenChange={setEditing} />
          <DeleteDealDialog deal={deal} name={name} open={deleting} onOpenChange={setDeleting} onDeleted={onClose} />
        </div>
      ) : null}

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold text-mono">Recent activity</h3>
        {deal.timeline.length === 0 ? (
          <p className="text-sm text-muted-foreground">{deal.person ? 'Nothing yet.' : 'This deal has no contact, so it has no activity.'}</p>
        ) : (
          <ul className="flex flex-col gap-2" aria-label="Recent activity">
            {deal.timeline.map((t) => (
              <li key={t.id} className="flex items-start justify-between gap-3 text-sm">
                <span className="min-w-0 break-words" dir="auto">
                  {t.title}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">{formatWhen(t.at)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/**
 * The deal's details in the standard centered modal (`/deals?deal=<id>`). An owner or admin changes
 * the stage from its badge, edits the name and value, or deletes the deal; a member reads only.
 * Escape or the close button closes it; focus goes back to what opened it.
 */
export function DealModal({
  dealId,
  title,
  onClose,
  now = Date.now(),
}: {
  dealId: string | null;
  /** The card's heading, shown while the deal loads. */
  title?: string | undefined;
  onClose: () => void;
  now?: number;
}) {
  // Same query as the body (one request): the heading once it is loaded.
  const got = useDeal(dealId);
  const heading = got.data ? (got.data.organization?.name ?? got.data.title) : (title ?? 'Deal');
  const sub = got.data && got.data.organization && got.data.title !== got.data.organization.name ? got.data.title : null;
  // The modal has no Radix trigger (the URL opens it), so Radix alone would drop focus on the body
  // when it closes: remember what had focus when it opened and go back there.
  const opener = useRef<HTMLElement | null>(null);
  return (
    <Dialog open={dealId !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        className="max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto"
        data-testid="deal-modal"
        onOpenAutoFocus={() => {
          opener.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
        }}
        onCloseAutoFocus={(e) => {
          const el = opener.current;
          opener.current = null;
          if (el?.isConnected) {
            e.preventDefault();
            el.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle dir="auto" className="break-words">
            {heading}
          </DialogTitle>
          <DialogDescription className={sub ? undefined : 'sr-only'}>{sub ?? 'The deal, its contact and recent activity.'}</DialogDescription>
        </DialogHeader>
        <DialogBody>{dealId ? <Body dealId={dealId} now={now} onClose={onClose} /> : null}</DialogBody>
      </DialogContent>
    </Dialog>
  );
}
