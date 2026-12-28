'use client';

import { useState } from 'react';
import Link from 'next/link';
import {
  CalendarClock,
  ChevronDown,
  CircleDollarSign,
  ClipboardList,
  Mail,
  MessageSquareText,
  PlugZap,
  Reply,
  TriangleAlert,
  UserSearch,
  type PulsoIcon,
} from 'pulsoicon-react';
import { useQuery } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Skeleton } from '@/components/ui/skeleton';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { api } from '@/lib/ztr/api';
import { actionKey } from '@/lib/ztr/query';
import { cn } from '@/lib/utils';
import { channelLabel, formatAgo, formatCount, formatUsd, formatWhen, type Decision, type DecisionAction, type DetailOf } from './dashboard-data';

/** What the queue does for a row: run one of its own actions, or open one of the standard modals. */
export interface RowHandlers {
  run: (item: Decision, action: DecisionAction, extra?: Record<string, unknown>) => void;
  openThread: (conversationId: string, title: string) => void;
  openEdit: (item: Decision) => void;
  openReply: (item: Decision) => void;
  collapse: () => void;
}

export interface RowState {
  /** A decision for this row is in flight: its buttons are disabled. */
  busy: boolean;
  /** A short message about the last attempt (a failure next to the action). */
  error: string | null;
  /** The row shows a version being replaced (an edit was just saved): no approving until it refreshes. */
  stale: boolean;
}

const ICON: Record<Decision['kind'], PulsoIcon> = {
  message_approval: Mail,
  paid_approval: CircleDollarSign,
  action_approval: ClipboardList,
  reply: Reply,
  unmatched_reply: UserSearch,
  meeting_needs_deal: CalendarClock,
  held_message: TriangleAlert,
  manual_task: ClipboardList,
  blocking_connection: PlugZap,
};

/** The one clear action of a collapsed row: it opens the row (never sends, spends or approves). */
function openLabel(item: Decision): string {
  const d = item.detail;
  if ('redacted' in d && d.redacted) return 'Details';
  switch (d.kind) {
    case 'message_approval':
      return d.conversationId ? 'Review reply' : 'View draft';
    case 'paid_approval':
      return 'Review cost';
    case 'action_approval':
      return 'Review';
    case 'reply':
      return 'Read reply';
    case 'unmatched_reply':
      return 'Review match';
    case 'meeting_needs_deal':
      return 'Choose deal';
    case 'held_message':
      return 'Check message';
    case 'manual_task':
      return 'Review task';
    case 'blocking_connection':
      return 'Reconnect';
  }
}

/** The actions a person in the web app can run (an owner assistant's `approve_tool` is MCP only). */
const usable = (item: Decision) => item.actions.filter((a) => a.via === 'action');
const find = (item: Decision, key: DecisionAction['key']) => usable(item).find((a) => a.key === key);

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 border-b border-border py-2 text-sm last:border-b-0 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
      <dt className="shrink-0 text-secondary-foreground">{label}</dt>
      <dd className="min-w-0 whitespace-pre-line break-words font-medium text-mono sm:text-end" dir="auto">
        {children}
      </dd>
    </div>
  );
}

/** A message shown in full up to a few lines; longer ones open the conversation in a modal. */
function Quote({ label, text, more }: { label: string; text: string | null; more?: (() => void) | undefined }) {
  if (!text) return null;
  const long = text.length > 400 || text.split('\n').length > 6;
  return (
    <section className="flex flex-col gap-1.5">
      <h4 className="text-sm font-semibold text-mono">{label}</h4>
      <p className={cn('whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 p-3 text-sm', long && 'line-clamp-6')} dir="auto">
        {text}
      </p>
      {long && more ? (
        <Button size="sm" variant="ghost" className="self-start" onClick={more}>
          Show the whole conversation
        </Button>
      ) : null}
    </section>
  );
}

function ActionButton({
  item,
  action,
  state,
  h,
  variant = 'outline',
  extra,
  disabled,
}: {
  item: Decision;
  action: DecisionAction | undefined;
  state: RowState;
  h: RowHandlers;
  variant?: 'primary' | 'outline' | 'destructive' | 'ghost';
  extra?: Record<string, unknown>;
  disabled?: boolean;
}) {
  if (!action) return null;
  return (
    <Button size="sm" variant={variant} disabled={state.busy || disabled} onClick={() => h.run(item, action, extra)}>
      {action.label}
    </Button>
  );
}

function Buttons({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2 pt-1">{children}</div>;
}

/** A ticket the signed-in person requested: core refuses their decision, so the row says who decides. */
function OwnRequestNote({ item, d }: { item: Decision; d: { requestedByYou: boolean } }) {
  if (!d.requestedByYou || find(item, 'approve') || find(item, 'reject')) return null;
  return (
    <p className="text-sm text-muted-foreground" data-testid="own-request">
      You requested this, so someone else has to approve it.
    </p>
  );
}

function Redacted() {
  return <p className="text-sm text-muted-foreground">Only someone who may approve it can see what it contains.</p>;
}

function MessageApproval({ item, d, state, h }: { item: Decision; d: DetailOf<'message_approval'>; state: RowState; h: RowHandlers }) {
  if (d.redacted) return <Redacted />;
  const recipient = d.recipient?.name ?? d.recipient?.address ?? 'the recipient';
  const edit = find(item, 'edit');
  const approve = find(item, 'approve');
  const reject = find(item, 'reject');
  const sender = d.sender ? (d.sender.name && d.sender.address ? `${d.sender.name} (${d.sender.address})` : (d.sender.address ?? d.sender.name ?? null)) : null;
  return (
    <div className="flex flex-col gap-4">
      <dl className="flex flex-col">
        <Field label="To">
          {recipient}
          {d.recipient?.company ? <span className="font-normal text-muted-foreground"> · {d.recipient.company}</span> : null}
          {d.recipient?.address && d.recipient.name ? <span className="block font-normal text-muted-foreground">{d.recipient.address}</span> : null}
        </Field>
        {d.channel ? <Field label="Channel">{channelLabel(d.channel)}</Field> : null}
        {sender ? <Field label="From">{sender}</Field> : null}
        {d.maxMicros !== null ? <Field label="Most it can cost">{formatUsd(d.maxMicros)}</Field> : null}
        {d.expiresAt ? <Field label="Approval expires">{formatWhen(d.expiresAt)}</Field> : null}
      </dl>
      {d.inReplyTo ? (
        <Quote
          label={`Their message${d.inReplyTo.receivedAt ? ` · ${formatWhen(d.inReplyTo.receivedAt)}` : ''}`}
          text={d.inReplyTo.text}
          more={d.conversationId ? () => h.openThread(d.conversationId!, `Conversation with ${recipient}`) : undefined}
        />
      ) : null}
      <section className="flex flex-col gap-1.5" data-testid="proposed">
        <h4 className="text-sm font-semibold text-mono">{d.source === 'action' ? 'Proposed reply (drafted once approved)' : 'Proposed message'}</h4>
        {d.proposed.subject ? <p className="text-sm font-medium" dir="auto">{d.proposed.subject}</p> : null}
        <p className="whitespace-pre-wrap break-words rounded-md border border-border p-3 text-sm" dir="auto">
          {d.proposed.text ?? 'No text'}
        </p>
      </section>
      {state.stale ? <p className="text-sm text-muted-foreground" role="status">Loading the new version…</p> : null}
      <Buttons>
        {edit && d.dispatchId ? (
          <Button size="sm" variant="outline" disabled={state.busy || state.stale} onClick={() => h.openEdit(item)}>
            {edit.label}
          </Button>
        ) : null}
        {edit || approve ? (
          <Button size="sm" variant="ghost" disabled={state.busy} onClick={h.collapse}>
            Keep draft
          </Button>
        ) : null}
        <ActionButton item={item} action={reject} state={state} h={h} />
        <ActionButton item={item} action={approve} state={state} h={h} variant="primary" disabled={state.stale} />
      </Buttons>
      <OwnRequestNote item={item} d={d} />
    </div>
  );
}

function PaidApproval({ item, d, state, h }: { item: Decision; d: DetailOf<'paid_approval'>; state: RowState; h: RowHandlers }) {
  if (d.redacted) return <Redacted />;
  // No cost ceiling: core offers Approve only to a person (only a spending limit that is on
  // stops it then); an assistant is never offered it.
  const approve = find(item, 'approve');
  const reject = find(item, 'reject');
  return (
    <div className="flex flex-col gap-4">
      {d.costCeiling && d.maxMicros !== null ? (
        <div className="flex flex-wrap items-end justify-between gap-2 rounded-md border border-warning/30 bg-warning/5 p-4" data-testid="cost-ceiling">
          <div className="flex flex-col gap-0.5">
            <span className="text-sm font-medium text-secondary-foreground">Maximum cost</span>
            <span className="text-2xl font-semibold text-mono">{formatUsd(d.maxMicros)}</span>
          </div>
          <span className="text-sm font-medium text-secondary-foreground">One run only</span>
        </div>
      ) : (
        <p className="rounded-md border border-warning/40 bg-warning/5 p-3 text-sm" data-testid="no-ceiling" role="note">
          No maximum cost. Only a spending limit that is on can stop it.
        </p>
      )}
      <dl className="flex flex-col">
        {d.actionTitle ? <Field label="What">{d.actionTitle}</Field> : null}
        {d.provider.label ? <Field label="Provider">{d.provider.label}</Field> : null}
        {d.what ? <Field label="Audience and scope">{d.what}</Field> : null}
        {d.maxRecords !== null ? <Field label="Results">Up to {formatCount(d.maxRecords)}</Field> : null}
        <Field label="Currency">US dollars</Field>
        <Field label="Messages sent">None</Field>
        {d.expiresAt ? <Field label="Approval expires">{formatWhen(d.expiresAt)}</Field> : null}
      </dl>
      {d.costNote ? <p className="text-sm text-muted-foreground">{d.costNote}</p> : null}
      <p className="text-sm text-muted-foreground">This approval covers one run with these settings only.</p>
      <Buttons>
        <ActionButton item={item} action={reject} state={state} h={h} />
        <ActionButton item={item} action={approve} state={state} h={h} variant="primary" />
      </Buttons>
      <OwnRequestNote item={item} d={d} />
    </div>
  );
}

const plainKey = (k: string) => {
  const words = k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};
const plainValue = (v: unknown): string => (v === null || v === undefined ? 'None' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/**
 * What an approved action would run with, exactly as the ticket stores it (`approvals.get`, a read,
 * loaded only when opened): never a blind approve of something an assistant proposed.
 */
function ProposedInput({ approvalId }: { approvalId: string }) {
  const [open, setOpen] = useState(false);
  const input = { approvalId };
  const q = useQuery({ queryKey: actionKey('approvals.get', input), queryFn: () => api.run('approvals.get', input), enabled: open });
  const fields = q.data?.input && typeof q.data.input === 'object' && !Array.isArray(q.data.input) ? Object.entries(q.data.input as Record<string, unknown>) : [];
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <Button size="sm" variant="ghost" className="px-0">
          What exactly it will run
          <ChevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} animated={false} aria-hidden />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        {q.isPending && open ? <Skeleton className="h-16 w-full" /> : null}
        {q.isError ? (
          <p className="text-sm text-destructive" role="alert">
            Couldn&apos;t load the details.
          </p>
        ) : null}
        {q.data ? (
          fields.length ? (
            <dl className="flex flex-col" data-testid="proposed-input">
              {fields.map(([k, v]) => (
                <div key={k} className="flex min-w-0 flex-col gap-0.5 border-b border-border py-1.5 text-sm last:border-b-0 sm:flex-row sm:gap-4">
                  <dt className="shrink-0 text-secondary-foreground sm:w-40">{plainKey(k)}</dt>
                  <dd className="line-clamp-4 min-w-0 break-words" dir="auto">
                    {plainValue(v)}
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="text-sm text-muted-foreground">It runs with no further settings.</p>
          )
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  );
}

function ActionApproval({ item, d, state, h }: { item: Decision; d: DetailOf<'action_approval'>; state: RowState; h: RowHandlers }) {
  if (d.redacted) return <Redacted />;
  return (
    <div className="flex flex-col gap-4">
      <dl className="flex flex-col">
        <Field label="What">{d.title}</Field>
        {d.recipients !== null ? <Field label="Recipients">{formatCount(d.recipients)}</Field> : null}
        {d.maxMicros !== null ? <Field label="Most it can cost">{formatUsd(d.maxMicros)}</Field> : null}
        {d.sender ? <Field label="Sender">{d.sender}</Field> : null}
        {/* A campaign: how its first message reads, so nobody says yes to a number only. */}
        {d.message?.subject ? <Field label="Subject">{d.message.subject}</Field> : null}
        {d.message?.text ? <Field label="First message starts with">{d.message.text}</Field> : null}
        {d.basis ? <Field label="How the cost is worked out">{d.basis}</Field> : null}
        {d.expiresAt ? <Field label="Approval expires">{formatWhen(d.expiresAt)}</Field> : null}
      </dl>
      {d.costNote ? <p className="text-sm text-muted-foreground">{d.costNote}</p> : null}
      {d.actionId === 'campaigns.launches.submit' ? (
        <p className="text-sm text-muted-foreground" data-testid="launch-copy-note">
          The exact copy for each recipient is reviewed through your assistant before you approve.
        </p>
      ) : null}
      <ProposedInput approvalId={d.approvalId} />
      <Buttons>
        <ActionButton item={item} action={find(item, 'reject')} state={state} h={h} />
        <ActionButton item={item} action={find(item, 'approve')} state={state} h={h} variant="primary" />
      </Buttons>
      <OwnRequestNote item={item} d={d} />
    </div>
  );
}

function ReplyItem({ item, d, state, h }: { item: Decision; d: DetailOf<'reply'>; state: RowState; h: RowHandlers }) {
  const name = d.person?.name ?? d.person?.address ?? 'this contact';
  return (
    <div className="flex flex-col gap-4">
      <dl className="flex flex-col">
        <Field label="From">
          {name}
          {d.person?.company ? <span className="font-normal text-muted-foreground"> · {d.person.company}</span> : null}
        </Field>
        {d.subject ? <Field label="Subject">{d.subject}</Field> : null}
        {d.message?.receivedAt ? <Field label="Received">{formatWhen(d.message.receivedAt)}</Field> : null}
      </dl>
      {d.message ? <Quote label="Their message" text={d.message.text} more={() => h.openThread(d.conversationId, `Conversation with ${name}`)} /> : <p className="text-sm text-muted-foreground">Your role cannot read messages.</p>}
      <Buttons>
        {find(item, 'open') ? (
          <Button size="sm" variant="outline" disabled={state.busy} onClick={() => h.openThread(d.conversationId, `Conversation with ${name}`)}>
            Open conversation
          </Button>
        ) : null}
        <ActionButton item={item} action={find(item, 'close')} state={state} h={h} variant="ghost" />
        {find(item, 'reply') ? (
          <Button size="sm" variant="primary" disabled={state.busy} onClick={() => h.openReply(item)}>
            Write a reply
          </Button>
        ) : null}
      </Buttons>
    </div>
  );
}

function UnmatchedReply({ item, d, state, h }: { item: Decision; d: DetailOf<'unmatched_reply'>; state: RowState; h: RowHandlers }) {
  return (
    <div className="flex flex-col gap-4">
      <dl className="flex flex-col">
        {d.message?.from ? <Field label="Sent by">{d.message.from}</Field> : null}
        {d.subject ? <Field label="Subject">{d.subject}</Field> : null}
        {d.message?.receivedAt ? <Field label="Received">{formatWhen(d.message.receivedAt)}</Field> : null}
      </dl>
      {d.message ? <Quote label="The message" text={d.message.text} more={() => h.openThread(d.conversationId, 'The message')} /> : null}
      {d.candidates.length > 0 ? (
        <section className="flex flex-col gap-1.5">
          <h4 className="text-sm font-semibold text-mono">Possible match</h4>
          <ul className="flex flex-col gap-1 text-sm">
            {d.candidates.map((c) => (
              <li key={c.personId}>
                <span className="font-medium text-mono" dir="auto">
                  {c.name ?? 'A contact'}
                </span>
                <span className="block text-muted-foreground">{c.why}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {d.pausedEnrollments > 0 ? (
        <p className="text-sm text-muted-foreground">
          Outreach to this person is paused ({formatCount(d.pausedEnrollments)} {d.pausedEnrollments === 1 ? 'sequence' : 'sequences'}) until you decide.
        </p>
      ) : null}
      <Buttons>
        <Button size="sm" variant="ghost" disabled={state.busy} onClick={h.collapse}>
          Decide later
        </Button>
        <ActionButton item={item} action={find(item, 'not_related')} state={state} h={h} />
        <ActionButton item={item} action={find(item, 'is_reply')} state={state} h={h} variant="primary" />
      </Buttons>
    </div>
  );
}

function MeetingNeedsDeal({ item, d, state, h }: { item: Decision; d: DetailOf<'meeting_needs_deal'>; state: RowState; h: RowHandlers }) {
  const [dealId, setDealId] = useState<string>('');
  const assign = find(item, 'assign_deal');
  return (
    <div className="flex flex-col gap-4">
      <dl className="flex flex-col">
        {d.attendee ? <Field label="With">{d.attendee}</Field> : null}
        <Field label="Meeting">{formatWhen(d.startsAt)}</Field>
      </dl>
      {d.candidates.length > 0 ? (
        <fieldset className="flex flex-col gap-2">
          <legend className="pb-1.5 text-sm font-semibold text-mono">Which deal is it for?</legend>
          <RadioGroup value={dealId} onValueChange={setDealId} aria-label="Deal">
            {d.candidates.map((c) => (
              <div key={c.dealId} className="flex items-center gap-2">
                <RadioGroupItem value={c.dealId} id={`deal-${item.id}-${c.dealId}`} />
                <Label htmlFor={`deal-${item.id}-${c.dealId}`} className="font-normal" dir="auto">
                  {c.title}
                </Label>
              </div>
            ))}
          </RadioGroup>
        </fieldset>
      ) : null}
      <Buttons>
        <Button size="sm" variant="ghost" disabled={state.busy} onClick={h.collapse}>
          Decide later
        </Button>
        {assign ? (
          <Button size="sm" variant="primary" disabled={state.busy || !dealId} onClick={() => h.run(item, assign, { dealId })}>
            Link to this deal
          </Button>
        ) : null}
      </Buttons>
    </div>
  );
}

function HeldMessage({ item, d, state, h }: { item: Decision; d: DetailOf<'held_message'>; state: RowState; h: RowHandlers }) {
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm">{d.reason}</p>
      <dl className="flex flex-col">
        {d.recipient ? (
          <Field label="To">
            {d.recipient.name ?? d.recipient.address ?? 'A contact'}
            {d.recipient.address && d.recipient.name ? <span className="block font-normal text-muted-foreground">{d.recipient.address}</span> : null}
          </Field>
        ) : null}
        {d.channel ? <Field label="Channel">{channelLabel(d.channel)}</Field> : null}
        {d.subject ? <Field label="Subject">{d.subject}</Field> : null}
      </dl>
      <Quote label="The message" text={d.text} />
      <Buttons>
        <ActionButton item={item} action={find(item, 'cancel')} state={state} h={h} variant="ghost" />
        <ActionButton item={item} action={find(item, 'mark_sent')} state={state} h={h} />
        <ActionButton item={item} action={find(item, 'retry')} state={state} h={h} variant="primary" />
      </Buttons>
    </div>
  );
}

const TASK_NAME: Record<string, string> = { invite: 'Send a LinkedIn invite', message: 'Send a LinkedIn message', callback: 'Call back', follow_up: 'Follow up' };

function ManualTask({ item, d, state, h }: { item: Decision; d: DetailOf<'manual_task'>; state: RowState; h: RowHandlers }) {
  return (
    <div className="flex flex-col gap-4">
      <dl className="flex flex-col">
        <Field label="Person">
          {d.person ? (
            <Link href={`/contacts?person=${encodeURIComponent(d.person.id)}`} className="hover:text-primary-accent">
              {d.person.name ?? 'A contact'}
            </Link>
          ) : (
            'A contact'
          )}
          {d.person?.company ? <span className="font-normal text-muted-foreground"> · {d.person.company}</span> : null}
        </Field>
        <Field label="Task">{TASK_NAME[d.task] ?? d.task.replace(/[_-]/g, ' ')}</Field>
        <Field label="Due">{formatWhen(d.dueAt)}</Field>
      </dl>
      {d.note ? <Quote label="Note" text={d.note} /> : null}
      <Buttons>
        <ActionButton item={item} action={find(item, 'skip')} state={state} h={h} />
        <ActionButton item={item} action={find(item, 'done')} state={state} h={h} variant="primary" />
      </Buttons>
    </div>
  );
}

/** The Settings row of a failing connection: a tool's own row, or the mailboxes row. */
function settingsHref(d: DetailOf<'blocking_connection'>): string {
  if (d.settings.toolId) return `/settings/tools/${encodeURIComponent(d.settings.toolId)}`;
  return '/settings/tools/mailboxes';
}

function BlockingConnection({ item, d, state, h }: { item: Decision; d: DetailOf<'blocking_connection'>; state: RowState; h: RowHandlers }) {
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm">{d.problem}.</p>
      <section className="flex flex-col gap-1.5">
        <h4 className="text-sm font-semibold text-mono">What it stops</h4>
        <ul className="list-disc ps-5 text-sm">
          {d.affects.map((a) => (
            <li key={a} dir="auto">
              {a}
            </li>
          ))}
        </ul>
      </section>
      <Buttons>
        <ActionButton item={item} action={find(item, 'check')} state={state} h={h} />
        <Button size="sm" variant="primary" asChild>
          <Link href={settingsHref(d)}>Open in Settings</Link>
        </Button>
      </Buttons>
    </div>
  );
}

function Detail({ item, state, h }: { item: Decision; state: RowState; h: RowHandlers }) {
  const d = item.detail;
  switch (d.kind) {
    case 'message_approval':
      return <MessageApproval item={item} d={d} state={state} h={h} />;
    case 'paid_approval':
      return <PaidApproval item={item} d={d} state={state} h={h} />;
    case 'action_approval':
      return <ActionApproval item={item} d={d} state={state} h={h} />;
    case 'reply':
      return <ReplyItem item={item} d={d} state={state} h={h} />;
    case 'unmatched_reply':
      return <UnmatchedReply item={item} d={d} state={state} h={h} />;
    case 'meeting_needs_deal':
      return <MeetingNeedsDeal item={item} d={d} state={state} h={h} />;
    case 'held_message':
      return <HeldMessage item={item} d={d} state={state} h={h} />;
    case 'manual_task':
      return <ManualTask item={item} d={d} state={state} h={h} />;
    case 'blocking_connection':
      return <BlockingConnection item={item} d={d} state={state} h={h} />;
  }
}

const domId = (id: string) => `review-${id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;

/**
 * One pending decision. Collapsed: an icon, the title and subtitle the read gives, how long it has
 * waited and one button that opens it (`aria-expanded`). Open: the detail and the item's own actions.
 * Opening never sends, spends or approves.
 */
export function ReviewRow({
  item,
  expanded,
  onToggle,
  state,
  h,
  note,
  now,
}: {
  item: Decision;
  expanded: boolean;
  onToggle: () => void;
  state: RowState;
  h: RowHandlers;
  /** Shown above the title (an item opened from a link). */
  note?: string;
  now: number;
}) {
  const Icon = ICON[item.kind] ?? MessageSquareText;
  const panelId = `${domId(item.id)}-panel`;
  return (
    <li className="flex flex-col border-b border-border py-3 last:border-b-0" data-testid="review-item" data-item-id={item.id} id={domId(item.id)}>
      <div className="flex min-w-0 items-start gap-3">
        <div aria-hidden className={cn('flex size-9 shrink-0 items-center justify-center rounded-md', item.urgent ? 'bg-primary/10 text-primary' : 'bg-accent/60 text-secondary-foreground')}>
          <Icon className="size-4" animated={false} />
        </div>
        <div className="flex min-w-0 grow flex-col gap-0.5">
          {note ? (
            <Badge variant="info" appearance="light" size="sm" className="self-start">
              {note}
            </Badge>
          ) : null}
          <span className="break-words text-sm font-semibold text-mono" dir="auto">
            {item.title}
          </span>
          <span className="break-words text-xs text-muted-foreground" dir="auto">
            {item.subtitle}
            {item.subtitle ? ' · ' : ''}
            {formatAgo(item.since, now)}
          </span>
        </div>
        <Button
          size="sm"
          variant={item.urgent && !expanded ? 'primary' : 'outline'}
          className="shrink-0"
          aria-expanded={expanded}
          aria-controls={expanded ? panelId : undefined}
          onClick={onToggle}
          data-testid="review-toggle"
        >
          {expanded ? 'Close' : openLabel(item)}
          <ChevronDown className={cn('size-3.5 transition-transform', expanded && 'rotate-180')} animated={false} aria-hidden />
        </Button>
      </div>
      {expanded ? (
        <div id={panelId} className="mt-3 min-w-0 sm:ps-12" data-testid="review-detail">
          <Detail item={item} state={state} h={h} />
          {state.error ? (
            <p className="mt-3 text-sm text-destructive" role="alert">
              {state.error}
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
