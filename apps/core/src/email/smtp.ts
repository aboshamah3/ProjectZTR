// SMTP transport (capability `message.send@1`). Only `dispatch/send.ts` calls `send` and `sendToOwner`.
// Error mapping: login refused -> auth_expired (and the mailbox is marked disconnected);
// connection problems before DATA -> unavailable; 4xx -> throttled; a 5xx refusal ->
// blocked_by_policy; a socket error once DATA was started -> outcome_unknown (never resend blindly).
import { and, eq } from 'drizzle-orm';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import { ZtrError } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import type { OwnerSendInput, Transport, TransportSendInput } from '../dispatch/transport.js';
import { loadSendingRule } from '../gate/sending-rules.js';
import { accountPassword, connectionOf, healthOf, mapSmtpError, type ChannelAccount } from './accounts.js';
import { buildHeaders } from './headers.js';
import { assertOwnerAddress, ownerMessage } from './owner-mail.js';

export interface SmtpTransportDeps {
  db: Db;
  /** Public base URL for unsubscribe links (`ZTR_BASE_URL`). */
  baseUrl: string;
}

const TIMEOUT_MS = 30_000;
const DISPATCH_ID = /^<([0-9a-f-]{36})@/i;

/** Logger that notes when the server's "354 go ahead" arrived: from then on the message may be accepted. */
function dataTracker() {
  const state = { dataStarted: false };
  const noop = () => undefined;
  const logger = {
    level: noop,
    trace: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    debug(e: { tnx?: string }, msg: unknown) {
      if (e?.tnx === 'server' && typeof msg === 'string' && msg.startsWith('354')) state.dataStarted = true;
    },
  };
  return { state, logger };
}

async function markDisconnected(deps: Pick<SmtpTransportDeps, 'db'>, account: ChannelAccount, why: string): Promise<void> {
  await withWorkspace(deps.db, account.workspaceId, async (tx) => {
    const [row] = await tx.select().from(schema.channelAccount).where(eq(schema.channelAccount.id, account.id)).for('update');
    if (!row) return;
    const health = { ...(healthOf(row) ?? {}), smtp: 'failed', lastError: why, checkedAt: new Date().toISOString() };
    await tx
      .update(schema.channelAccount)
      .set({ status: 'disconnected', health, updatedAt: new Date() })
      .where(eq(schema.channelAccount.id, account.id));
  });
}

/**
 * What the footer needs: the recipient's contact point and the dispatch purpose (for the unsubscribe
 * link), from the dispatch named in the Message-ID, else by the recipient address; and the postal address of the
 * `email` sending rule.
 */
export async function recipientContext(
  tx: Tx,
  i: Pick<TransportSendInput, 'messageId' | 'to'>,
): Promise<{ contactPointId: string | undefined; purpose: 'marketing' | 'service' | 'requested_reply'; postalAddress: string | null }> {
  let contactPointId: string | undefined;
  let purpose: 'marketing' | 'service' | 'requested_reply' = 'marketing';
  const m = DISPATCH_ID.exec(i.messageId);
  if (m) {
    const [d] = await tx
      .select({ cp: schema.dispatch.contactPointId, purpose: schema.dispatch.purpose })
      .from(schema.dispatch)
      .where(eq(schema.dispatch.id, m[1]!));
    if (d?.cp) {
      contactPointId = d.cp;
      purpose = d.purpose as typeof purpose;
    }
  }
  if (!contactPointId) {
    const [cp] = await tx
      .select({ id: schema.contactPoint.id })
      .from(schema.contactPoint)
      .where(and(eq(schema.contactPoint.kind, 'email'), eq(schema.contactPoint.valueCanonical, i.to.toLowerCase())));
    contactPointId = cp?.id;
  }
  const { postalAddress } = await loadSendingRule(tx, 'email');
  return { contactPointId, purpose, postalAddress };
}

/** Hands one message to the mailbox's SMTP server, with the error mapping above. Not exported: it checks no recipient. */
async function deliverSmtp(deps: Pick<SmtpTransportDeps, 'db'>, account: ChannelAccount, password: string, mail: SendMailOptions): Promise<void> {
  const conn = connectionOf(account);
  const track = dataTracker();
  const t = nodemailer.createTransport({
    debug: true,
    logger: track.logger,
    host: conn.smtp.host,
    port: conn.smtp.port,
    secure: conn.smtp.secure,
    auth: { user: conn.username || account.address, pass: password },
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
  });
  try {
    await t.sendMail(mail);
  } catch (err) {
    const e = err as { responseCode?: number };
    const mapped = mapSmtpError(err);
    if (mapped.code === 'auth_expired') {
      await markDisconnected(deps, account, 'the mail server refused the login');
      throw mapped;
    }
    // A reply code means the server answered; only silence/socket loss after DATA is unknown.
    if (e.responseCode === undefined && track.state.dataStarted) {
      throw new ZtrError('outcome_unknown', 'the connection dropped after the message body was sent');
    }
    throw mapped;
  } finally {
    t.close();
  }
}

/** Owner mail from an SMTP mailbox. The recipient is read from the database here, before any connection. */
export async function sendSmtpToOwner(deps: Pick<SmtpTransportDeps, 'db'>, i: OwnerSendInput): Promise<{ providerRef: string }> {
  const { account } = i;
  const { to, password } = await withWorkspace(deps.db, account.workspaceId, async (tx) => ({
    to: await assertOwnerAddress(tx, account.workspaceId, i.to),
    password: await accountPassword(tx, account),
  }));
  await deliverSmtp(deps, account, password, ownerMessage(account, to, i));
  return { providerRef: i.messageId };
}

export function createSmtpTransport(deps: SmtpTransportDeps): Transport {
  return {
    async send(i: TransportSendInput): Promise<{ providerRef: string }> {
      const account = i.account;
      const ctx = await withWorkspace(deps.db, account.workspaceId, async (tx) => ({
        password: await accountPassword(tx, account),
        ...(await recipientContext(tx, i)),
      }));
      if (!ctx.contactPointId) throw new ZtrError('not_found', 'the recipient contact point was not found');
      const built = buildHeaders({
        workspaceId: account.workspaceId,
        contactPointId: ctx.contactPointId,
        purpose: ctx.purpose,
        messageId: i.messageId,
        baseUrl: deps.baseUrl,
        text: i.text,
        html: i.html,
        postalAddress: ctx.postalAddress,
      });
      const { 'Message-ID': _id, ...extra } = { ...i.headers, ...built.headers };

      await deliverSmtp(deps, account, ctx.password, {
        from: account.displayName ? { name: account.displayName, address: account.address } : account.address,
        to: i.to,
        subject: i.subject,
        text: built.text,
        ...(built.html !== undefined ? { html: built.html } : {}),
        messageId: i.messageId,
        headers: extra,
      });
      return { providerRef: i.messageId };
    },

    sendToOwner: (i) => sendSmtpToOwner(deps, i),
  };
}
