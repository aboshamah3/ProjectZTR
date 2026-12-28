// The steps that connect a person's own mailbox without a developer account: install the
// `email` tool, a secure link for the app password with its mail servers, connect, the missing mail
// records in plain words, turn the mailbox on again, and a test mail to the owner. Pure functions; the
// resolver decides which one comes now. Arguments follow the rule of candidates.ts: ids, fixed names,
// and server names that look like server names, never other text somebody typed. The words are in guide/steps.ts.
import { dnsProblems, type DnsReport } from '../email/dns.js';
import { makeStep, type Call, type Step } from './candidates.js';
import { PLACEHOLDER } from './placeholder.js';

export const EMAIL_TOOL = 'email';
/** The credential the app password is saved under, unless the caller names another (a second mailbox). */
export const MAILBOX_CREDENTIAL = 'mailbox-password';
export const APP_PASSWORD_URL = 'https://myaccount.google.com/apppasswords';

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
const hostOf = (v: string | null | undefined): string | null => (v && HOST.test(v.trim()) ? v.trim() : null);

const setup = (operation: string, args: Record<string, unknown> = {}): Call => ({ tool: 'setup', arguments: { operation, ...args } });
const tools = (operation: string, args: Record<string, unknown> = {}): Call => ({ tool: 'manage_tools', arguments: { operation, ...args } });

const needs = { price: 'Free. You use the mailbox you already have.', account: null, signupUrl: null };

/** Installs the `email` tool; without it no mailbox sends. */
export const installEmailStep = (): Step => makeStep('install_email', tools('install', { id: EMAIL_TOOL }), 'The email tool lets a connected mailbox send. It needs no key of its own.', { needs });

/** A secure link for the app password. The two mail servers are typed with it, and the password only ever goes to them. */
export const mailboxPasswordLinkStep = (credentialName: string = MAILBOX_CREDENTIAL): Step =>
  makeStep(
    'mailbox_password',
    tools('key_link', {
      credentialName,
      kind: 'smtp_imap',
      label: 'App password of your mailbox',
      fields: [
        { name: 'password', label: 'App password (not your normal password)', secret: true },
        { name: 'smtp_host', label: 'Server for sending mail, SMTP (Gmail: smtp.gmail.com)', secret: false },
        { name: 'imap_host', label: 'Server for reading mail, IMAP (Gmail: imap.gmail.com)', secret: false },
      ],
    }),
    `Make the call first: it returns the one-time link, valid for 15 minutes. Give the person the link with the question; manage_tools key_link_status with credentialName ${credentialName} says when the password is saved. The password is bound to the two servers entered with it. Microsoft 365 does not accept a password for reading mail, so such a mailbox needs the Microsoft sign-in instead.`,
    {
      needs,
      slots: { url: APP_PASSWORD_URL },
      human: { reason: 'the person makes an app password and enters it, with the two mail servers, on the page behind the link', where: 'secure_link' },
    },
  );

export interface MailboxConnectFacts {
  credentialName?: string;
  /** The servers saved with the password (credential meta `smtp_host`, `imap_host`). */
  smtpHost: string | null;
  imapHost: string | null;
}

/** Connects the mailbox with the saved password. The person's answer fills the address. */
export function mailboxConnectStep(f: MailboxConnectFacts): Step {
  const smtp = hostOf(f.smtpHost);
  const imap = hostOf(f.imapHost);
  return makeStep(
    'mailbox_connect',
    setup('mailbox_connect', {
      address: PLACEHOLDER.mailbox,
      smtp: { host: smtp ?? PLACEHOLDER.smtpServer, port: 465, secure: true },
      imap: { host: imap ?? PLACEHOLDER.imapServer, port: 993, secure: true },
      credentialName: f.credentialName ?? MAILBOX_CREDENTIAL,
    }),
    'Signs in to both servers and checks the mail records of the domain. 465 and 993 with secure true are the usual ports; if the sending server cannot be reached, use port 587 with secure false. The servers must be the ones entered with the password.',
    { needs, fill: ['address', ...(smtp ? [] : ['smtp.host']), ...(imap ? [] : ['imap.host'])] },
  );
}

/** What is missing in the domain's mail records, in plain words. Null when nothing stops the mailbox from sending. */
export function mailRecordsStep(m: { mailboxId: string; domain: string; dns: Pick<DnsReport, 'mx' | 'spf' | 'dmarc'> }): Step | null {
  const domain = hostOf(m.domain) ?? 'your domain';
  const blocking = dnsProblems(domain, m.dns).filter((p) => p.blocks);
  if (blocking.length === 0) return null;
  const records = blocking.map((p) => p.record.toUpperCase()).join(' and ');
  return makeStep(
    'mail_records',
    setup('mailbox_check', { id: m.mailboxId }),
    `The mailbox is connected but paused: ${domain} has no ${records} record. Make the call after the person has added what is missing; new records can take some hours to show.`,
    {
      needs,
      slots: { domain, records, problems: blocking.map((p) => p.plain).join(' ') },
      human: { reason: `the person adds the ${records} record where the domain is managed`, where: 'chat' },
    },
  );
}

/** Turns a paused mailbox on. A mailbox paused for missing records stays paused after the check passes. */
export const mailboxResumeStep = (mailboxId: string): Step =>
  makeStep('mailbox_resume', setup('mailbox_resume', { id: mailboxId }), 'The mailbox is paused, and its last check found nothing that stops it from sending.', { needs });

/** Checks a mailbox that is disconnected or whose server did not answer. */
export const mailboxCheckStep = (mailboxId: string): Step =>
  makeStep(
    'mailbox_check',
    setup('mailbox_check', { id: mailboxId }),
    'The mailbox is connected but does not work. The check says what is wrong. A new app password goes in through manage_tools key_link with the credential name the mailbox uses, then setup mailbox_connect.',
    { needs },
  );

/** One short mail to the owner's own sign-in address; the call has no recipient to choose. */
export const mailboxSendTestStep = (mailboxId: string): Step =>
  makeStep(
    'mailbox_test',
    setup('mailbox_test', { id: mailboxId }),
    "Sends one short mail to the workspace owner's sign-in address and nowhere else. It counts toward the mailbox's daily limit.",
    { needs },
  );

/** Google or Microsoft sign-in. Null unless `mailboxes.oauth_info` says the app is configured (`clientConfigured`). */
export function mailboxSigninStep(provider: 'google' | 'microsoft', clientConfigured: boolean): Step | null {
  if (!clientConfigured) return null;
  const name = provider === 'google' ? 'Google' : 'Microsoft';
  return makeStep('mailbox_signin', tools('mailbox_signin', { provider }), `The ${name} app of this workspace is set up, so a sign-in link works. Make the call first: it returns the link, valid for 10 minutes. Give it to the person with the question.`, {
    needs,
    slots: { provider: name },
    human: { reason: 'the person signs in to the mailbox in their browser', where: 'provider_signin' },
  });
}
