import { z } from 'zod';

/** Longest warning text shown next to an inbox channel tab. */
export const INBOX_WARNING_MAX = 240;

/**
 * One conversation as every Inbox tab lists it. Channel tools return it from their `threads`
 * action; core adapts Email conversations to the same shape.
 */
export interface InboxThread {
  id: string;
  personId: string | null;
  title: string;
  preview: string;
  lastMessageAt: string;
  unread: boolean;
  canReply: { ok: true } | { ok: false; reason: string };
}

/** One message in a thread, oldest first in a `messages` page. */
export interface InboxMessage {
  id: string;
  direction: 'in' | 'out';
  at: string;
  body: string;
  state: 'received' | 'draft' | 'waiting_approval' | 'sent' | 'failed';
  note: string | null;
}

/**
 * A channel a tool declares in its manifest (`inbox.channels[]`). The Inbox hub renders one tab per
 * channel beside the core Email tab; every action it names must be declared in the manifest's
 * `actions[]`, and a read-only channel has no `reply` action.
 */
export const InboxChannel = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    title: z.string(),
    channel: z.enum(['whatsapp', 'telegram', 'voice', 'linkedin']),
    readOnly: z.boolean(),
    actions: z
      .object({
        /** { status?: 'needs_reply' | 'all'; personId?; cursor? } → { threads: InboxThread[]; nextCursor } */
        threads: z.string(),
        /** { threadId; cursor? } → { thread: InboxThread; messages: InboxMessage[]; nextCursor } */
        messages: z.string(),
        /** { threadId; body } | { threadId; templateId; variables } → dispatch result (may be approval_required) */
        reply: z.string().optional(),
        /** { threadId; personId; confirm?: boolean } → { linked: true } | { needsConfirm: { personIds: string[] } } */
        linkPerson: z.string().optional(),
        unlinkPerson: z.string().optional(),
      })
      .strict(),
    warning: z.string().max(INBOX_WARNING_MAX).optional(),
  })
  .strict();
export type InboxChannel = z.infer<typeof InboxChannel>;

/** The manifest's optional `inbox` block. */
export const InboxBlock = z.object({ channels: z.array(InboxChannel) }).strict();
export type InboxBlock = z.infer<typeof InboxBlock>;

/** The action IDs a channel references, keyed by the field that names them, in declaration order. */
export function inboxActionRefs(channel: InboxChannel): { field: keyof InboxChannel['actions']; id: string }[] {
  const a = channel.actions;
  const fields = ['threads', 'messages', 'reply', 'linkPerson', 'unlinkPerson'] as const;
  return fields.flatMap((field) => (a[field] === undefined ? [] : [{ field, id: a[field] }]));
}
