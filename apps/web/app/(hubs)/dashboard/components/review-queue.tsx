'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { api } from '@/lib/ztr/api';
import { errorCode, PAGE_MAX, REVIEW_FIRST, useDecisions, useLinkedDecision, type Decision, type DecisionAction } from './dashboard-data';
import { plainError } from '@/lib/ztr/errors';
import { EditDraftModal, ReplyModal, ThreadModal } from './review-modals';
import { ReviewRow, type RowHandlers, type RowState } from './review-item';

const DONE: Partial<Record<DecisionAction['key'], string>> = {
  approve: 'Approved.',
  reject: 'Declined.',
  close: 'Conversation closed.',
  is_reply: 'Marked as a reply.',
  not_related: 'Marked as not related.',
  assign_deal: 'The meeting is linked to the deal.',
  done: 'Task marked done.',
  skip: 'Task skipped.',
  mark_sent: 'Marked as sent.',
  retry: 'Sending it again.',
  cancel: 'Message cancelled.',
  check: 'Connection checked.',
};

/** The item a link names: `?approval=<id>` or `?approvalId=<id>` (an approval), `?item=<decision id>`. */
function linkedItemId(search: { get(n: string): string | null } | null): string | null {
  const approval = search?.get('approval') ?? search?.get('approvalId');
  if (approval) return `approval:${approval}`;
  return search?.get('item') || null;
}

function without<T>(m: Record<string, T>, key: string): Record<string, T> {
  const next = { ...m };
  delete next[key];
  return next;
}

type ModalState = { type: 'thread'; conversationId: string; title: string } | { type: 'edit'; item: Decision } | { type: 'reply'; item: Decision } | null;

/**
 * "Needs your review": every decision waiting for a person, never limited to the date range. The
 * first three, then more inline. One row open at a time; a long thread, an edit or a reply opens one
 * standard modal. Deciding runs exactly the action and input the read gives the row (an approval
 * carries its `bindingHash`), once per click; then the queue and the activity refresh.
 */
export function ReviewQueue({ now = Date.now() }: { now?: number }) {
  const search = useSearchParams();
  const qc = useQueryClient();
  const [linkedId] = useState(() => linkedItemId(search));
  const wantsScroll = useRef(linkedId !== null || search?.get('tab') === 'approvals');
  const cardRef = useRef<HTMLDivElement | null>(null);

  const [limit, setLimit] = useState(REVIEW_FIRST);
  const [offset, setOffset] = useState(0);
  const q = useDecisions(limit, offset);
  const page = q.data;
  const inPage = !!linkedId && !!page?.items.some((i) => i.id === linkedId);
  const linked = useLinkedDecision(page && linkedId && !inPage ? linkedId : null);

  const [expanded, setExpanded] = useState<string | null>(linkedId);
  const [modal, setModal] = useState<ModalState>(null);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  /** An edit was saved: the row of that dispatch waits for its new approval before it can be approved. */
  const [edited, setEdited] = useState<{ dispatchId: string; oldApprovalId: string } | null>(null);
  const inFlight = useRef(new Set<string>());

  const refresh = useCallback(() => qc.invalidateQueries({ queryKey: ['action'] }), [qc]);

  // A link: bring the card into view once the row is there.
  useEffect(() => {
    if (!wantsScroll.current || !page) return;
    if (linkedId && !inPage && linked.isPending) return;
    wantsScroll.current = false;
    const row = linkedId ? Array.from(document.querySelectorAll<HTMLElement>('[data-item-id]')).find((e) => e.dataset.itemId === linkedId) : undefined;
    const el = row ?? cardRef.current;
    el?.scrollIntoView?.({ block: 'start' });
  }, [page, linkedId, inPage, linked.isPending]);

  // After an edit: open the row again once the new version (a new approval) has arrived.
  const visible = useMemo(() => {
    const rows = page?.items ?? [];
    const pinned = !inPage && linked.data ? [linked.data] : [];
    return [...pinned, ...rows];
  }, [page, inPage, linked.data]);
  useEffect(() => {
    if (!edited) return;
    const fresh = visible.find((i) => i.detail.kind === 'message_approval' && i.detail.dispatchId === edited.dispatchId && i.detail.approvalId !== edited.oldApprovalId);
    if (fresh) {
      setExpanded(fresh.id);
      setEdited(null);
    }
  }, [visible, edited]);

  const run = useCallback(
    (item: Decision, action: DecisionAction, extra?: Record<string, unknown>) => {
      // One request per decision: a second click (or a second button) while it runs does nothing.
      if (inFlight.current.has(item.id)) return;
      inFlight.current.add(item.id);
      setBusy((b) => ({ ...b, [item.id]: true }));
      setErrors((m) => without(m, item.id));
      setNotice(null);
      void api
        .runDynamic(action.actionId, { ...action.input, ...(extra ?? {}) })
        .then((out) => {
          const status = (out as { status?: unknown } | null)?.status;
          if (action.actionId === 'approvals.decide' && status === 'expired') setNotice('That approval had expired, so nothing ran. The list is up to date.');
          // A voided ticket (it changed since it was reviewed) ran nothing; never say "Approved".
          else if (action.actionId === 'approvals.decide' && status === 'void') setNotice('This changed since it was reviewed, so nothing ran. The list is up to date.');
          else if (action.actionId === 'approvals.decide' && action.key === 'approve' && typeof status === 'string' && status !== 'approved')
            setNotice('Nothing ran. The list is up to date.');
          else setNotice(DONE[action.key] ?? 'Done.');
          setExpanded((e) => (e === item.id ? null : e));
        })
        .catch((e: unknown) => {
          const code = errorCode(e);
          if (code === 'conflict' || code === 'not_found') {
            setNotice('This was already decided or changed somewhere else. The list is up to date.');
            setExpanded((x) => (x === item.id ? null : x));
          } else if (code === 'approval_required') {
            setNotice('This needs an approval first. It now waits in this list.');
          } else {
            setErrors((m) => ({ ...m, [item.id]: plainError(e, 'That did not work. Try again.') }));
          }
        })
        .finally(() => {
          inFlight.current.delete(item.id);
          setBusy((b) => without(b, item.id));
          void refresh();
        });
    },
    [refresh],
  );

  const handlers: RowHandlers = useMemo(
    () => ({
      run,
      openThread: (conversationId, title) => setModal({ type: 'thread', conversationId, title }),
      openEdit: (item) => setModal({ type: 'edit', item }),
      openReply: (item) => setModal({ type: 'reply', item }),
      collapse: () => setExpanded(null),
    }),
    [run],
  );

  const stateOf = (item: Decision): RowState => ({
    busy: !!busy[item.id],
    error: errors[item.id] ?? null,
    stale: !!edited && item.detail.kind === 'message_approval' && item.detail.dispatchId === edited.dispatchId && item.detail.approvalId === edited.oldApprovalId,
  });

  const total = page?.total ?? 0;
  const atMax = limit >= PAGE_MAX;
  const linkGone = linkedId !== null && page && !inPage && linked.isSuccess && linked.data === null;

  return (
    <div ref={cardRef} id="approvals" className="h-full min-w-0 scroll-mt-5">
    <Card className="h-full min-w-0" data-testid="review">
      <CardHeader>
        <div className="flex flex-col gap-1 py-1">
          <CardTitle className="flex items-center gap-2">
            Needs your review
            {page && total > 0 ? (
              <Badge variant="warning" appearance="light" size="sm" data-testid="review-total">
                {total}
              </Badge>
            ) : null}
          </CardTitle>
          <span className="text-xs text-muted-foreground">Pending now, whatever the date range</span>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div aria-live="polite" className="empty:hidden text-sm" data-testid="review-notice">
          {notice}
        </div>
        {linkGone ? <p className="text-sm text-muted-foreground">The item from your link no longer waits for a decision.</p> : null}
        {q.isPending ? <Skeleton className="h-40 w-full" data-testid="review-loading" /> : null}
        {q.isError && !page ? (
          <div className="flex items-center gap-3 text-sm" role="alert">
            <span className="text-destructive">Couldn&apos;t load what needs your review.</span>
            <Button size="sm" variant="outline" onClick={() => void q.refetch()}>
              Try again
            </Button>
          </div>
        ) : null}
        {page && visible.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground" data-testid="review-empty">
            Nothing needs your review right now.
          </p>
        ) : null}
        {visible.length > 0 ? (
          <ul className="flex flex-col" aria-label="Needs your review">
            {visible.map((item, n) => (
              <ReviewRow
                key={item.id}
                item={item}
                expanded={expanded === item.id}
                onToggle={() => setExpanded((e) => (e === item.id ? null : item.id))}
                state={stateOf(item)}
                h={handlers}
                note={n === 0 && !inPage && linked.data ? 'Opened from a link' : undefined}
                now={now}
              />
            ))}
          </ul>
        ) : null}
        {page && (page.nextOffset !== null || limit > REVIEW_FIRST) ? (
          <div className="flex flex-wrap items-center gap-2">
            {!atMax && page.nextOffset !== null ? (
              <Button size="sm" variant="outline" disabled={q.isFetching} onClick={() => setLimit(Math.min(PAGE_MAX, limit + 10))}>
                Show more ({total - page.items.length} more)
              </Button>
            ) : null}
            {atMax && (offset > 0 || page.nextOffset !== null) ? (
              <>
                <Button size="sm" variant="outline" disabled={offset === 0 || q.isFetching} onClick={() => setOffset(Math.max(0, offset - PAGE_MAX))}>
                  Previous
                </Button>
                <span className="text-xs text-muted-foreground">
                  {offset + 1}–{offset + page.items.length} of {total}
                </span>
                <Button size="sm" variant="outline" disabled={page.nextOffset === null || q.isFetching} onClick={() => setOffset(page.nextOffset ?? offset)}>
                  Next
                </Button>
              </>
            ) : null}
            {limit > REVIEW_FIRST ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setLimit(REVIEW_FIRST);
                  setOffset(0);
                }}
              >
                Show fewer
              </Button>
            ) : null}
          </div>
        ) : null}
      </CardContent>

      {modal?.type === 'thread' ? <ThreadModal conversationId={modal.conversationId} title={modal.title} onClose={() => setModal(null)} /> : null}
      {modal?.type === 'edit' && modal.item.detail.kind === 'message_approval' ? (
        <EditDraftModal
          detail={modal.item.detail}
          recipientName={modal.item.detail.recipient?.name ?? modal.item.detail.recipient?.address ?? 'this contact'}
          onClose={() => setModal(null)}
          onSaved={() => {
            const d = modal.item.detail as Extract<Decision['detail'], { kind: 'message_approval' }>;
            if (d.dispatchId) setEdited({ dispatchId: d.dispatchId, oldApprovalId: d.approvalId });
            setModal(null);
            setNotice('Your changes are saved. Review the new version before approving it.');
            void refresh();
          }}
        />
      ) : null}
      {modal?.type === 'reply' && modal.item.detail.kind === 'reply' ? (
        <ReplyModal
          conversationId={modal.item.detail.conversationId}
          personName={modal.item.detail.person?.name ?? 'this contact'}
          onClose={() => setModal(null)}
          onSaved={(approvalId) => {
            setModal(null);
            setExpanded(null);
            setNotice(approvalId ? 'Your reply is saved. Approve it in this list to send it.' : 'Your reply is saved and on its way.');
            void refresh();
          }}
        />
      ) : null}
    </Card>
    </div>
  );
}
