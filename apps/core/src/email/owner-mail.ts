// Mail to a workspace owner about their own workspace (notifications, the test mail): the one rule about who may get
// it, and the message itself. It is not outreach: no contact is looked up or made, and it carries no unsubscribe link
// and no postal address. The normal `send` of the transports refuses anyone who is not a contact, with no way around
// it; `Transport.sendToOwner` is the separate entry, and `assertOwnerAddress` is its only door.
import { and, eq, sql } from 'drizzle-orm';
import type { SendMailOptions } from 'nodemailer';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import type { ChannelAccount } from './accounts.js';

/** `details.reason` of the refusal, and its sentence. */
export const NOT_OWNER_ADDRESS = 'not_owner_address' as const;
export const NOT_OWNER_ADDRESS_MESSAGE = 'notification email goes only to the sign-in address of an owner of this workspace';

/** One plain address: no list, no display name, no quotes, no line break, whatever a sign-in address may hold. */
const PLAIN_ADDRESS = /^[^\s@,;:<>()[\]"\\\p{Cc}]+@[^\s@,;:<>()[\]"\\\p{Cc}]+$/u;

export function isNotOwnerAddress(err: unknown): err is ZtrError {
  return err instanceof ZtrError && (err.details as { reason?: unknown } | undefined)?.reason === NOT_OWNER_ADDRESS;
}

/**
 * The current sign-in address of the owner of `workspaceId` that `to` names (compared trimmed, in lower case), read
 * from the database now. Null for anything else: a member or admin, a mailbox, a contact, an owner of another
 * workspace. Mail goes to the returned address, never to `to`.
 */
export async function ownerSignInAddress(tx: Tx, workspaceId: string, to: string): Promise<string | null> {
  const wanted = /[\r\n]/.test(to) ? '' : to.trim().toLowerCase();
  if (PLAIN_ADDRESS.test(wanted)) {
    const u = schema.user;
    const m = schema.member;
    const [row] = await tx
      .select({ email: u.email })
      .from(m)
      .innerJoin(u, eq(u.id, m.userId))
      .where(and(eq(m.organizationId, workspaceId), eq(m.role, 'owner'), sql`lower(trim(${u.email})) = ${wanted}`))
      .limit(1);
    const address = row?.email.trim();
    if (address && PLAIN_ADDRESS.test(address)) return address;
  }
  return null;
}

/** `ownerSignInAddress`, or `forbidden` with the reason `not_owner_address`. */
export async function assertOwnerAddress(tx: Tx, workspaceId: string, to: string): Promise<string> {
  const address = await ownerSignInAddress(tx, workspaceId, to);
  if (!address) throw new ZtrError('forbidden', NOT_OWNER_ADDRESS_MESSAGE, { reason: NOT_OWNER_ADDRESS });
  return address;
}

/** The message, with the recipient as one address object, never a string to parse. */
export function ownerMessage(account: ChannelAccount, to: string, m: { subject: string; text: string; messageId: string }): SendMailOptions {
  return {
    from: account.displayName ? { name: account.displayName, address: account.address } : account.address,
    to: { name: '', address: to },
    subject: m.subject,
    text: m.text,
    messageId: m.messageId,
    headers: { 'Auto-Submitted': 'auto-generated' },
  };
}
