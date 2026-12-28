// The test mail (`mailboxes.send_test`): one short mail from a connected mailbox to the workspace owner's
// own sign-in address, so a beginner sees that the mailbox works. The recipient is read here, from the
// membership, and is never an input.
//
// It is mail to the owner about their own workspace, not outreach: there is no person, so the person rules
// of the gate do not apply. The mailbox rules do, under the channel_account row lock, as for `sendOwnerMail`
// (dispatch/send.ts): the `email` tool is on, the mailbox is healthy, its domain passes the DNS check and
// its daily cap has room. The mail is stored as a dispatch without a person, so every cap count sees it.
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, isNull, like, sql } from 'drizzle-orm';
import { BRAND, ZtrError, type Principal } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { messageIdFor, notConfigured, providerFor, type OwnerSendInput } from '../dispatch/transport.js';
import { countAccountSends } from '../gate/caps.js';
import { capDayStart, loadPolicySettings } from '../gate/gate.js';
import { GATE_REASONS, type GateReason } from '../gate/reasons.js';
import { domainOf, type ChannelAccount } from './accounts.js';
import { dnsBlocksSending, dnsProblems, type DnsReport } from './dns.js';
import { sendGmailToOwner, type GmailDeps } from './gmail.js';
import { sendGraphToOwner, type GraphDeps } from './graph.js';
import { sendSmtpToOwner } from './smtp.js';
import { emailToolAvailability } from './tool.js';

/** The call made again within this time answers with the mail of the first one. */
const REPEAT_MS = 60_000;

export interface TestSendDeps {
  db: Db;
  google?: GmailDeps['google'];
  microsoft?: GraphDeps['microsoft'];
  fetch?: typeof fetch;
}

/** The sign-in address of the owner: the caller's when they are an owner, else the first owner's. */
async function ownerAddress(tx: Tx, principal: Principal): Promise<string> {
  const u = schema.user;
  const m = schema.member;
  const [row] = await tx
    .select({ email: u.email })
    .from(m)
    .innerJoin(u, eq(u.id, m.userId))
    .where(and(eq(m.organizationId, principal.workspaceId), eq(m.role, 'owner')))
    .orderBy(desc(sql`${m.userId} = ${principal.userId ?? ''}`), asc(m.createdAt))
    .limit(1);
  if (!row?.email) throw new ZtrError('not_found', 'this workspace has no owner with a sign-in address');
  return row.email;
}

/** Why the mailbox may not send, with the sentence for the person, or null. Missing mail records come before "paused": they are why it was paused. */
function notReady(a: ChannelAccount): { code: GateReason; message: string; plain: string } | null {
  const unhealthy = (message: string) => ({ code: 'account_unhealthy' as const, message, plain: GATE_REASONS.account_unhealthy.plain });
  if (a.status === 'disconnected') return unhealthy('the mailbox is disconnected');
  if (a.status === 'needs_reauth') return unhealthy('the mailbox must be reconnected');
  const health = a.health as { smtp?: string; dns?: DnsReport } | null | undefined;
  if (health?.dns && dnsBlocksSending(health.dns)) {
    const plain = dnsProblems(domainOf(a.address), health.dns).filter((p) => p.blocks).map((p) => p.plain).join(' ');
    return { code: 'dns_failed', message: "the mailbox's domain fails its DNS check", plain };
  }
  if (a.status === 'paused') return unhealthy('the mailbox is paused');
  if (health?.smtp === 'failed') return unhealthy('the mailbox failed its last SMTP check');
  return null;
}

const mailText = (address: string) => ({
  subject: `Your mailbox works: a test from ${BRAND.name}`,
  text: [
    'Hello,',
    `this is a test. It was sent from ${address} through ${BRAND.name}, so this mailbox can send email.`,
    'Did you find it in your spam folder? Then mark it as "not spam", and check the mail settings of your domain before you write to other people.',
    'Only you got this message.',
  ].join('\n\n'),
});

/** Checks the mailbox and takes its place under the daily cap, in one transaction; or finds the mail that just went to `to`. */
async function reserve(deps: TestSendDeps, workspaceId: string, mailboxId: string, to: string, now: Date) {
  return withWorkspace(deps.db, workspaceId, async (tx) => {
    const ca = schema.channelAccount;
    const [account] = await tx.select().from(ca).where(eq(ca.id, mailboxId)).for('update');
    if (!account) throw new ZtrError('not_found', `mailbox "${mailboxId}" not found`);
    const d = schema.dispatch;
    const [last] = await tx
      .select({ id: d.id, rendered: d.rendered })
      .from(d)
      .where(and(eq(d.channelAccountId, account.id), like(d.operationId, 'mailbox-test:%'), eq(d.state, 'accepted'), isNull(d.holdReason), gt(d.updatedAt, new Date(now.getTime() - REPEAT_MS))))
      .orderBy(desc(d.updatedAt))
      .limit(1);
    if (last && (last.rendered as { to?: unknown } | null)?.to === to) return { account, repeatOf: last.id };
    const tool = await emailToolAvailability(tx);
    if (!tool.ok) throw notConfigured(tool.message);
    const refusal = notReady(account);
    if (refusal) throw new ZtrError('blocked_by_policy', refusal.message, { reason: refusal.code, plain: refusal.plain });
    const sent = await countAccountSends(tx, account.id, capDayStart(now, await loadPolicySettings(tx)));
    if (sent >= account.dailyCap) {
      throw new ZtrError('blocked_by_policy', `the mailbox reached its daily cap (${account.dailyCap})`, { reason: 'account_cap', plain: GATE_REASONS.account_cap.plain });
    }
    // `accepted` from the start: no worker picks it up, and a crash after the send still counts it.
    const id = randomUUID();
    const mail = mailText(account.address);
    await tx.insert(schema.dispatch).values({
      id,
      workspaceId,
      operationId: `mailbox-test:${id}`,
      state: 'accepted',
      channelAccountId: account.id,
      purpose: 'service',
      provider: providerFor(account),
      rendered: { ...mail, to },
      updatedAt: now,
    });
    return { account, dispatchId: id, mail };
  });
}

/** Nobody knows whether it was sent: it stays counted, but the next call does not answer with it. */
const markUnknown = (deps: TestSendDeps, workspaceId: string, dispatchId: string, now: Date) =>
  withWorkspace(deps.db, workspaceId, (tx) => tx.update(schema.dispatch).set({ holdReason: 'test mail: outcome_unknown', updatedAt: now }).where(eq(schema.dispatch.id, dispatchId)));

/** Nothing was sent: gives the place under the cap back. The sending code records a refused sign-in on the mailbox. */
async function release(deps: TestSendDeps, account: ChannelAccount, dispatchId: string, err: ZtrError, now: Date): Promise<void> {
  await withWorkspace(deps.db, account.workspaceId, async (tx) => {
    const d = schema.dispatch;
    await tx.update(d).set({ state: 'failed', holdReason: `test mail: ${err.code}`, updatedAt: now }).where(eq(d.id, dispatchId));
  });
}

/** The owner's address is read and checked once more in there, before a connection opens. */
const sendToOwner = (deps: TestSendDeps, i: OwnerSendInput) =>
  i.account.kind === 'smtp_imap' ? sendSmtpToOwner(deps, i) : i.account.kind === 'gmail' ? sendGmailToOwner(deps, i) : sendGraphToOwner(deps, i);

/**
 * Sends the test mail from mailbox `mailboxId`. `tx` only reads the owner's address; the reservation is
 * its own transaction, committed before the mail leaves. An unknown outcome stays counted. Called again within
 * a minute it sends nothing and answers with the mail of the first call (`repeated`).
 */
export async function sendTestMail(
  deps: TestSendDeps,
  ctx: { tx: Tx; principal: Principal; now: Date },
  mailboxId: string,
): Promise<{ sentTo: string; messageId: string; address: string; repeated: boolean }> {
  const to = await ownerAddress(ctx.tx, ctx.principal);
  const place = await reserve(deps, ctx.principal.workspaceId, mailboxId, to, ctx.now);
  const { account } = place;
  if ('repeatOf' in place) return { sentTo: to, messageId: messageIdFor(place.repeatOf!, account.address), address: account.address, repeated: true };
  const { dispatchId, mail } = place;
  const messageId = messageIdFor(dispatchId, account.address);
  try {
    await sendToOwner(deps, { account, to, ...mail, messageId });
  } catch (err) {
    const e = err instanceof ZtrError ? err : new ZtrError('unavailable', 'the test mail could not be sent');
    if (e.code === 'outcome_unknown') {
      await markUnknown(deps, account.workspaceId, dispatchId, ctx.now);
      throw new ZtrError('outcome_unknown', 'the mail provider did not say whether the test mail went out; look for it in your inbox');
    }
    await release(deps, account, dispatchId, e, ctx.now);
    throw e;
  }
  return { sentTo: to, messageId, address: account.address, repeated: false };
}
