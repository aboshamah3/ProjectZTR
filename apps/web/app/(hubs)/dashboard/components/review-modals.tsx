'use client';

import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import DialogContent, { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { api } from '@/lib/ztr/api';
import { actionKey } from '@/lib/ztr/query';
import { errorCode, formatWhen, type DetailOf } from './dashboard-data';
import { plainError } from '@/lib/ztr/errors';

/**
 * The project's standard centered modal (the shape of Deals' `deal-modal.tsx`). State opens it, so
 * it has no Radix trigger: it remembers what had focus when it opened and goes back there on close.
 * `onRequestClose` lets a form keep the modal open while it has unsaved changes.
 */
function Modal({
  title,
  description,
  testId,
  onRequestClose,
  children,
  footer,
}: {
  title: string;
  description: string;
  testId: string;
  onRequestClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  const opener = useRef<HTMLElement | null>(null);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onRequestClose())}>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] max-w-xl overflow-y-auto"
        data-testid={testId}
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
            {title}
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogBody>{children}</DialogBody>
        {footer ? <DialogFooter className="gap-2">{footer}</DialogFooter> : null}
      </DialogContent>
    </Dialog>
  );
}

/** Asks before throwing away typed text; shown inside the modal, never as a second dialog. */
function DiscardPrompt({ onDiscard, onKeep }: { onDiscard: () => void; onKeep: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/5 p-3 text-sm" role="alert">
      <span className="grow">Discard your changes?</span>
      <Button size="sm" variant="outline" onClick={onKeep}>
        Keep editing
      </Button>
      <Button size="sm" variant="destructive" onClick={onDiscard}>
        Discard
      </Button>
    </div>
  );
}

/** The whole conversation, read only (`inbox.conversations.get`). */
export function ThreadModal({ conversationId, title, onClose }: { conversationId: string; title: string; onClose: () => void }) {
  const input = { conversationId };
  const q = useQuery({ queryKey: actionKey('inbox.conversations.get', input), queryFn: () => api.run('inbox.conversations.get', input) });
  return (
    <Modal title={title} description="The whole conversation, oldest first. Nothing is sent from here." testId="thread-modal" onRequestClose={onClose}>
      {q.isPending ? <Skeleton className="h-40 w-full" /> : null}
      {q.isError && !q.data ? (
        <div className="flex items-center gap-3 text-sm" role="alert">
          <span className="text-destructive">{errorCode(q.error) === 'forbidden' ? 'Your role cannot read this conversation.' : "Couldn't load the conversation."}</span>
          {errorCode(q.error) === 'forbidden' ? null : (
            <Button size="sm" variant="outline" onClick={() => void q.refetch()}>
              Try again
            </Button>
          )}
        </div>
      ) : null}
      {q.data ? (
        <ol className="flex flex-col gap-3">
          {q.data.messages.map((m) => (
            <li key={m.id} className={`flex flex-col gap-1 rounded-md border border-border p-3 text-sm ${m.direction === 'in' ? 'bg-muted/40' : ''}`}>
              <span className="text-xs text-muted-foreground">
                {m.direction === 'in' ? 'They wrote' : 'You wrote'} · {formatWhen(String(m.at))}
              </span>
              {m.subject ? <span className="font-medium text-mono">{m.subject}</span> : null}
              <span className="whitespace-pre-wrap break-words" dir="auto">
                {m.bodyText ?? 'No text'}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
    </Modal>
  );
}

type MessageDetail = DetailOf<'message_approval'>;

/**
 * Edits a drafted message (`dispatch.edit_draft`). Saving voids the current approval and opens a
 * new one for the new version, so nothing is approved from here: the row shows the new copy to
 * approve once the list has refreshed.
 */
export function EditDraftModal({
  detail,
  recipientName,
  onClose,
  onSaved,
}: {
  detail: MessageDetail;
  recipientName: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const needsSubject = detail.channel === 'email' || detail.proposed.subject !== null;
  const [subject, setSubject] = useState(detail.proposed.subject ?? '');
  const [text, setText] = useState(detail.proposed.text ?? '');
  const [askDiscard, setAskDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const dirty = subject !== (detail.proposed.subject ?? '') || text !== (detail.proposed.text ?? '');
  const valid = text.trim() !== '' && (!needsSubject || subject.trim() !== '');

  const save = async () => {
    if (!detail.dispatchId || inFlight.current || !valid) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await api.run('dispatch.edit_draft', { dispatchId: detail.dispatchId, rendered: { subject: needsSubject ? subject : '(no subject)', text } });
      onSaved();
    } catch (e) {
      const code = errorCode(e);
      setError(code === 'conflict' || code === 'not_found' ? 'This message changed or was decided somewhere else. Close this and review the current version.' : plainError(e, 'Saving failed. Try again.'));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Edit the message to ${recipientName}`}
      description="Saving replaces the draft. You then approve the new version; the old one can no longer be sent."
      testId="edit-draft-modal"
      onRequestClose={() => (dirty && !busy ? setAskDiscard(true) : busy ? undefined : onClose())}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={() => (dirty ? setAskDiscard(true) : onClose())}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy || !valid || !dirty} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save changes'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {askDiscard ? <DiscardPrompt onDiscard={onClose} onKeep={() => setAskDiscard(false)} /> : null}
        {needsSubject ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="edit-subject">Subject</Label>
            <Input id="edit-subject" value={subject} maxLength={998} onChange={(e) => setSubject(e.target.value)} dir="auto" />
          </div>
        ) : null}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="edit-text">Message</Label>
          <Textarea id="edit-text" rows={12} value={text} onChange={(e) => setText(e.target.value)} dir="auto" />
        </div>
        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}

/**
 * Writes a reply to an unanswered message (`inbox.reply.draft`). The reply is saved as a draft that
 * waits for approval in this list; `onSaved` gets the id of that approval, or null when there is none.
 */
export function ReplyModal({
  conversationId,
  personName,
  onClose,
  onSaved,
}: {
  conversationId: string;
  personName: string;
  onClose: () => void;
  onSaved: (approvalId: string | null) => void;
}) {
  const [text, setText] = useState('');
  const [askDiscard, setAskDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  // A thread a sequencing tool delivered has no mailbox of its own; the person picks
  // one of the conversation's `replyFrom` mailboxes (the first by default).
  const convInput = { conversationId };
  const conv = useQuery({ queryKey: actionKey('inbox.conversations.get', convInput), queryFn: () => api.run('inbox.conversations.get', convInput) });
  const needsMailbox = conv.data ? conv.data.channelAccountId === null : false;
  const choices = needsMailbox ? (conv.data?.replyFrom ?? []) : [];
  const [picked, setPicked] = useState<string | null>(null);
  const mailboxId = needsMailbox ? (picked ?? choices[0]?.id ?? null) : null;
  const noMailbox = needsMailbox && choices.length === 0;
  // One key per modal: a retry after a timeout returns the same draft instead of a second one.
  const [idempotencyKey] = useState(() => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `reply-${Date.now()}-${Math.random()}`));
  const dirty = text.trim() !== '';

  const save = async () => {
    if (inFlight.current || !dirty || noMailbox) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const r = await api.run('inbox.reply.draft', { conversationId, text, ...(mailboxId ? { mailboxId } : {}) }, { idempotencyKey });
      onSaved(r.approvalId);
    } catch (e) {
      setError(plainError(e, 'Saving failed. Try again.'));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Reply to ${personName}`}
      description="Your reply is saved as a draft and waits for approval in Needs your review before it is sent."
      testId="reply-modal"
      onRequestClose={() => (dirty && !busy ? setAskDiscard(true) : busy ? undefined : onClose())}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={() => (dirty ? setAskDiscard(true) : onClose())}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy || !dirty || noMailbox} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save reply'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {askDiscard ? <DiscardPrompt onDiscard={onClose} onKeep={() => setAskDiscard(false)} /> : null}
        {needsMailbox ? (
          noMailbox ? (
            <p className="text-sm text-muted-foreground" role="note" data-testid="reply-no-mailbox">
              This reply came in through a sequencing tool. Connect a mailbox in Settings to answer it from here.
            </p>
          ) : (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="reply-from">Send from</Label>
              <select
                id="reply-from"
                className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                value={mailboxId ?? ''}
                onChange={(e) => setPicked(e.target.value)}
              >
                {choices.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.address}
                  </option>
                ))}
              </select>
            </div>
          )
        ) : null}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="reply-text">Your reply</Label>
          <Textarea id="reply-text" rows={10} value={text} onChange={(e) => setText(e.target.value)} dir="auto" />
        </div>
        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
