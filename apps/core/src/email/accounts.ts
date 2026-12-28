// Mailbox account helpers: stored connection settings, credential lookup and login checks.
// The password lives only in `credential`; connection settings (host, port, user) are not secret
// and sit in `channel_account.health.connection`.
import { eq } from 'drizzle-orm';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { getCredential } from '../credentials/broker.js';
import { notConfigured } from '../dispatch/transport.js';
import type { DnsReport } from './dns.js';

export type ChannelAccount = typeof schema.channelAccount.$inferSelect;

export interface Endpoint {
  host: string;
  port: number;
  secure: boolean;
}
export interface MailConnection {
  smtp: Endpoint;
  imap: Endpoint;
  username: string;
}
export interface MailboxHealth {
  connection: MailConnection;
  smtp?: 'ok' | 'failed';
  /** Set by the send path: the mail server could not be reached on the last send (Today shows it). */
  smtpSend?: 'ok' | 'unreachable' | 'not_configured';
  smtpUnreachableSince?: string | null;
  imap?: 'ok' | 'failed';
  dns?: DnsReport;
  checkedAt?: string;
  lastError?: string | null;
}

const TIMEOUT_MS = 10_000;

export function healthOf(account: Pick<ChannelAccount, 'health'>): MailboxHealth | null {
  const h = account.health as MailboxHealth | null;
  return h && typeof h === 'object' && h.connection ? h : null;
}

export function connectionOf(account: Pick<ChannelAccount, 'health' | 'address'>): MailConnection {
  const h = healthOf(account);
  if (!h) throw notConfigured(`mailbox ${account.address} has no stored connection settings`);
  return h.connection;
}

/** The mailbox password: credential `name`, or the one `account.credentialId` points at. */
export async function accountPassword(tx: Tx, account: Pick<ChannelAccount, 'credentialId' | 'address'>): Promise<string> {
  if (!account.credentialId) throw new ZtrError('auth_expired', `mailbox ${account.address} has no credential`);
  const [row] = await tx
    .select({ name: schema.credential.name })
    .from(schema.credential)
    .where(eq(schema.credential.id, account.credentialId));
  const value = row ? await getCredential(tx, row.name) : null;
  if (value === null) throw new ZtrError('auth_expired', `the credential for ${account.address} is missing`);
  return value;
}

/** Maps a nodemailer / socket error to a provider error code. */
export function mapSmtpError(err: unknown): ZtrError {
  if (err instanceof ZtrError) return err;
  const e = err as { code?: string; responseCode?: number; message?: string };
  const msg = e?.message ?? String(err);
  if (e?.code === 'EAUTH' || e?.responseCode === 535 || e?.responseCode === 534) {
    return new ZtrError('auth_expired', 'the mail server refused the login');
  }
  if (typeof e?.responseCode === 'number') {
    if (e.responseCode >= 500) return new ZtrError('blocked_by_policy', `the mail server refused the message (${e.responseCode})`);
    return new ZtrError('throttled', `the mail server asked to retry later (${e.responseCode})`);
  }
  return new ZtrError('unavailable', `cannot reach the mail server: ${msg}`);
}

export async function verifySmtp(c: MailConnection, address: string, password: string): Promise<void> {
  const t = nodemailer.createTransport({
    host: c.smtp.host,
    port: c.smtp.port,
    secure: c.smtp.secure,
    auth: { user: c.username || address, pass: password },
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
  });
  try {
    await t.verify();
  } catch (err) {
    throw mapSmtpError(err);
  } finally {
    t.close();
  }
}

export async function verifyImap(c: MailConnection, address: string, password: string): Promise<void> {
  const client = new ImapFlow({
    host: c.imap.host,
    port: c.imap.port,
    secure: c.imap.secure,
    auth: { user: c.username || address, pass: password },
    logger: false,
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
  });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.logout();
  } catch (err) {
    client.close();
    const e = err as { authenticationFailed?: boolean; message?: string };
    if (e?.authenticationFailed) throw new ZtrError('auth_expired', 'the IMAP server refused the login');
    throw new ZtrError('unavailable', `cannot reach the IMAP server: ${e?.message ?? String(err)}`);
  }
}

export const domainOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1).toLowerCase();
