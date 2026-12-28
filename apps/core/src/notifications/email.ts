// Email notifications: sent to the owner through `sendOwnerMail` (dispatch/send.ts), which picks
// the oldest connected mailbox that is not paused or unhealthy, whose DNS passes and whose daily cap has room, under
// the mailbox's row lock, and counts the mail toward that cap. This is a message to the owner about their own
// workspace, not outreach to a person, so the person-level part of the dispatch gate does not apply. That is why it
// reaches only the current sign-in address of an owner of the workspace, checked at every send and by
// `notifications.destinations.add` (`not_owner_address` otherwise, email/owner-mail.ts). An older destination with
// another address stays and fails with that reason. The address is verified by a 6-digit code
// (stored hashed; 5 wrong tries lock the destination until it is added again). The code goes out as a `verify`
// delivery through the delivery worker; once sent, its body is wiped.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { sendOwnerMail } from '../dispatch/send.js';
import { QUEUES } from '../jobs/queues.js';
import type { EnqueueInTx } from '../registry/execute.js';
import { DeliveryError, type Channel } from './channel.js';
import { codeMatches, getDestination, hashCode, newDigitCode, pendingCode, setPendingCode } from './store.js';

export const EMAIL_MAX_TRIES = 5;
export const EMAIL_CODE_TTL_MS = 24 * 60 * 60_000;

/** Stores a new code's hash and queues the email that carries it. Returns the code (for tests; actions drop it). */
export async function startEmailVerify(tx: Tx, destinationId: string, now: Date, enqueue: EnqueueInTx): Promise<string> {
  const d = await getDestination(tx, destinationId, true);
  if (!d || d.channel !== 'email') throw new ZtrError('not_found', 'no email notification destination with that id');
  const code = newDigitCode();
  await setPendingCode(tx, destinationId, { codeHash: hashCode(destinationId, code), expiresAt: new Date(now.getTime() + EMAIL_CODE_TTL_MS).toISOString(), tries: 0 });
  const [row] = await tx
    .insert(schema.notificationDelivery)
    .values({
      workspaceId: d.workspaceId,
      destinationId,
      eventId: randomUUID(),
      kind: 'verify',
      category: 'connection',
      title: 'Your notification code',
      body: `Your code to turn on email notifications is ${code}. It is valid for 24 hours.`,
    })
    .returning({ id: schema.notificationDelivery.id });
  await enqueue(tx, QUEUES.notifyDeliver, { workspaceId: d.workspaceId, deliveryId: row!.id });
  return code;
}

/** Checks a code. A wrong one counts a try (never thrown, so the count commits); 5 wrong tries lock. */
export async function verifyEmailCode(
  tx: Tx,
  destinationId: string,
  code: string,
  now: Date,
): Promise<{ verified: boolean; triesLeft: number; locked: boolean }> {
  const d = await getDestination(tx, destinationId, true);
  if (!d || d.channel !== 'email') throw new ZtrError('not_found', 'no email notification destination with that id');
  if (d.verifiedAt) return { verified: true, triesLeft: EMAIL_MAX_TRIES, locked: false };
  const p = pendingCode(d);
  if (!p) throw new ZtrError('invalid_input', 'no code is waiting for this destination');
  if (p.locked || p.tries >= EMAIL_MAX_TRIES) return { verified: false, triesLeft: 0, locked: true };
  if (new Date(p.expiresAt).getTime() <= now.getTime()) throw new ZtrError('invalid_input', 'the code expired; add the address again for a new one');
  if (codeMatches(destinationId, code, p)) {
    await tx
      .update(schema.notificationDestination)
      .set({ verify: null, verifiedAt: now, updatedAt: now })
      .where(eq(schema.notificationDestination.id, destinationId));
    return { verified: true, triesLeft: EMAIL_MAX_TRIES, locked: false };
  }
  const tries = p.tries + 1;
  const locked = tries >= EMAIL_MAX_TRIES;
  await setPendingCode(tx, destinationId, { ...p, tries, ...(locked ? { locked: true } : {}) });
  return { verified: false, triesLeft: EMAIL_MAX_TRIES - tries, locked };
}

export const emailChannel: Channel = {
  async deliver(dest, msg, deps) {
    const to = (dest.address as { to?: unknown } | null)?.to;
    if (typeof to !== 'string' || !to) throw new DeliveryError('the email destination has no address');
    const r = await sendOwnerMail(
      { db: deps.db, ...(deps.transport ? { transport: deps.transport } : {}) },
      {
        workspaceId: dest.workspaceId,
        deliveryId: msg.id,
        to,
        subject: msg.title,
        text: `${msg.body}\n\n(Sent by ProjectZTR notifications.)`,
      },
    );
    if (r.status === 'sent') return 'sent';
    if (r.status === 'uncertain') return 'uncertain';
    // Refused (not an owner's address, no mailbox ready, DNS failing, daily cap reached) or not accepted: the worker retries, then fails it.
    throw new DeliveryError(r.reason);
  },
};
