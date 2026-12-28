// Connecting an SMTP/IMAP mailbox: the one path a mailbox password takes to a mail server, shared by
// `mailboxes.connect` (a password somebody saved) and `mailboxes.connect_bought` (a password core fetches
// from the mailbox provider the mailbox was bought from).
import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { HTTP_STATUS, ZtrError, type ActionCtx, type ErrorCode, type ProviderCtx } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { getCredential, putCredential } from '../credentials/broker.js';
import { emitEvent } from '../registry/events.js';
import { MAILBOX_PASSWORD_PASS } from '../tools/router.js';
import { isWebSession } from '../usage/limits.js';
import { domainOf, healthOf, verifyImap, verifySmtp, type ChannelAccount, type Endpoint, type MailboxHealth } from './accounts.js';
import { checkDomainDns, dnsBlocksSending, type DnsResolver } from './dns.js';

export interface ConnectDeps {
  /** Resolver for the DNS checks (tests inject one). */
  dnsResolver?: DnsResolver;
  /** Resolver for the SMTP/IMAP host check (tests inject one). */
  lookup?: MailLookup;
}

export interface ConnectInput {
  address: string;
  displayName?: string | undefined;
  smtp: Endpoint;
  imap: Endpoint;
  /** Login name when it differs from the address. */
  username?: string | undefined;
  credentialName: string;
  /** Store the mailbox paused although its DNS records would let it send. */
  keepPaused?: boolean;
}

// SR-13 (partial): mail hosts that are never a mail server. Link-local covers the cloud metadata
// endpoints (169.254.169.254, fe80::/10); also unspecified, multicast and reserved ranges.
// Loopback and private ranges stay allowed (self-hosted mail on the LAN): owner decision.
const neverMailHost = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) {
  neverMailHost.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [['::', 128], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]] as const) {
  neverMailHost.addSubnet(net, bits, 'ipv6');
}
function isNeverMailAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped?.[1]) return neverMailHost.check(mapped[1], 'ipv4');
  const kind = isIP(address);
  return kind === 4 ? neverMailHost.check(address, 'ipv4') : kind === 6 ? neverMailHost.check(address.toLowerCase(), 'ipv6') : false;
}
export type MailLookup = (host: string) => Promise<Array<{ address: string }>>;
const defaultMailLookup: MailLookup = (host) => dnsLookup(host, { all: true, verbatim: true });

/** Refuses a mail host that resolves to a link-local, unspecified or multicast address. */
async function assertMailHost(host: string, lookup: MailLookup = defaultMailLookup): Promise<void> {
  const bare = host.trim().replace(/^\[(.*)\]$/, '$1');
  let addresses: string[];
  if (isIP(bare)) addresses = [bare];
  else {
    try {
      addresses = (await lookup(bare)).map((a) => a.address);
    } catch {
      return; // unresolvable: the login check reports it as unreachable, as before
    }
  }
  if (addresses.some(isNeverMailAddress)) {
    throw new ZtrError('forbidden', `mail host "${host}" resolves to an address that is never a mail server`);
  }
}

const sameHost = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Checks the saved password against its rules, both logins and the domain DNS, then stores the mailbox. */
export async function connectSmtpMailbox(ctx: ActionCtx, input: ConnectInput, deps: ConnectDeps): Promise<ChannelAccount> {
  const address = input.address.trim().toLowerCase();
  const [cred] = await ctx.tx
    .select({ id: schema.credential.id, kind: schema.credential.kind, meta: schema.credential.meta })
    .from(schema.credential)
    .where(eq(schema.credential.name, input.credentialName));
  if (!cred) throw new ZtrError('not_found', `credential "${input.credentialName}" not found`);
  // SR-2: only a mailbox password is ever sent as a mail login; an API key or AI key is not.
  if (cred.kind !== 'smtp_imap') {
    throw new ZtrError('forbidden', `credential "${input.credentialName}" is not a mailbox password (kind smtp_imap)`, {
      hint: 'enter the mailbox password through secrets.request_link with kind smtp_imap',
    });
  }
  // SR-2: a password already used by a mailbox is bound to that mailbox's servers; it is never
  // sent to another host. A new host needs a new password entered through a secure link.
  let boundByMailbox = false;
  for (const used of await ctx.tx
    .select()
    .from(schema.channelAccount)
    .where(eq(schema.channelAccount.credentialId, cred.id))) {
    const prev = healthOf(used)?.connection;
    if (prev) boundByMailbox = true;
    if (prev && (!sameHost(prev.smtp.host, input.smtp.host) || !sameHost(prev.imap.host, input.imap.host))) {
      throw new ZtrError('forbidden', `credential "${input.credentialName}" is bound to the servers of mailbox ${used.address}`, {
        hint: 'enter a new password through secrets.request_link for a different mail server',
      });
    }
  }
  // From first use, the password goes only to the hosts given by whoever entered it.
  // Hosts stored with the password (a secure link's smtp_host / imap_host fields, or credentials.set
  // meta) bind it; a password a person entered without hosts is connected by a person (web app),
  // never sent by an assistant to a server the assistant picked.
  if (!boundByMailbox) {
    const hosts = mailHostsOf(cred.meta);
    if ((hosts.smtp && !sameHost(hosts.smtp, input.smtp.host)) || (hosts.imap && !sameHost(hosts.imap, input.imap.host))) {
      throw new ZtrError('forbidden', `credential "${input.credentialName}" is bound to the mail servers entered with it`, {
        hint: 'use the smtp_host and imap_host entered with the password, or enter a new password through secrets.request_link',
      });
    }
    if ((!hosts.smtp || !hosts.imap) && !isWebSession(ctx.principal) && !(await savedBy(ctx.tx, input.credentialName, ctx.principal.id))) {
      throw new ZtrError('forbidden', `credential "${input.credentialName}" was entered without its mail servers`, {
        hint: 'ask the person to enter the password again through secrets.request_link with the fields smtp_host and imap_host, or to connect the mailbox in the web app',
      });
    }
  }
  await assertMailHost(input.smtp.host, deps.lookup);
  await assertMailHost(input.imap.host, deps.lookup);
  const password = await getCredential(ctx.tx, input.credentialName);
  if (password === null) throw new ZtrError('not_found', `credential "${input.credentialName}" not found`);
  const connection = { smtp: input.smtp, imap: input.imap, username: input.username ?? address };
  await verifySmtp(connection, address, password);
  await verifyImap(connection, address, password);
  const dns = await checkDomainDns(domainOf(address), deps.dnsResolver);
  const health: MailboxHealth = {
    connection,
    smtp: 'ok',
    imap: 'ok',
    dns,
    checkedAt: ctx.now().toISOString(),
    lastError: null,
  };
  const status = dnsBlocksSending(dns) || input.keepPaused ? ('paused' as const) : ('active' as const);
  const values = {
    displayName: input.displayName ?? null,
    status,
    health,
    credentialId: cred.id,
    updatedAt: new Date(),
  };
  const [row] = await ctx.tx
    .insert(schema.channelAccount)
    .values({ workspaceId: ctx.workspaceId, address, ...values })
    .onConflictDoUpdate({ target: [schema.channelAccount.workspaceId, schema.channelAccount.address], set: values })
    .returning();
  await emitEvent(ctx.tx, ctx.workspaceId, {
    type: 'mailbox.connected',
    actor: ctx.principal.id,
    entityType: 'channel_account',
    entityId: row!.id,
    payload: { id: row!.id, address, status, dnsIssues: dns.issues.length },
  });
  return row!;
}

/** The mail hosts stored with a mailbox password (`smtp_host` / `imap_host`, or camelCase), if any. */
function mailHostsOf(meta: unknown): { smtp: string | null; imap: string | null } {
  const m = (meta && typeof meta === 'object' ? meta : {}) as Record<string, unknown>;
  const str = (...keys: string[]) => {
    for (const k of keys) if (typeof m[k] === 'string' && (m[k] as string).trim() !== '') return (m[k] as string).trim();
    return null;
  };
  return { smtp: str('smtp_host', 'smtpHost'), imap: str('imap_host', 'imapHost') };
}

/** Whether the newest save of `credentialName` was made by `principalId` itself (it then knew the password). */
async function savedBy(tx: Tx, credentialName: string, principalId: string): Promise<boolean> {
  const e = schema.event;
  const [last] = await tx
    .select({ actor: e.actor })
    .from(e)
    .where(and(eq(e.type, 'credential.set'), eq(e.entityId, credentialName)))
    .orderBy(desc(e.occurredAt))
    .limit(1);
  return last?.actor === principalId;
}

// ---- a bought mailbox ------------------------------------------------------------------------------

const Server = z.object({ host: z.string().min(1).max(253), port: z.number().int().min(1).max(65_535), secure: z.boolean() });
const Handover = z.discriminatedUnion('signIn', [
  z.object({
    signIn: z.literal('password'),
    address: z.string().email().max(320),
    password: z.string().min(1).max(1024),
    username: z.string().min(1).max(320).optional(),
    smtp: Server,
    imap: Server,
  }),
  z.object({ signIn: z.literal('microsoft'), address: z.string().email().max(320) }),
]);

/** Microsoft's own mail servers: no password login there, whatever the provider says. */
const MICROSOFT_HOST = /(^|\.)(office365\.com|outlook\.com)$/i;

/** One credential per bought address: the readable part is cut, the hash keeps two addresses apart. */
function boughtCredentialName(address: string): string {
  const slug = address.replace(/[^a-z0-9._-]+/g, '-').slice(0, 60);
  return `mailbox.bought.${slug}.${createHash('sha256').update(address).digest('hex').slice(0, 12)}`;
}

/**
 * Asks the provider for the login. Its answer may hold the password in any form, an error text included,
 * so nothing of a failure but its code goes further.
 */
async function fetchLogin(ctx: ActionCtx, providerId: string, reference: string): Promise<z.infer<typeof Handover>> {
  const provider = await ctx.capability('mailbox.provision@1', { providerId });
  let answer: unknown;
  try {
    answer = await provider.credentials(MAILBOX_PASSWORD_PASS as unknown as ProviderCtx, { reference });
  } catch (err) {
    const raw = (err as { code?: unknown } | null)?.code;
    const code: ErrorCode = typeof raw === 'string' && Object.prototype.hasOwnProperty.call(HTTP_STATUS, raw) ? (raw as ErrorCode) : 'unavailable';
    if (code === 'not_found') throw new ZtrError(code, 'the mailbox provider knows no mailbox with this reference');
    if (code === 'conflict') throw new ZtrError(code, 'this mailbox is not ready yet: try again when its order says it is ready');
    throw new ZtrError(code, 'the mailbox provider did not hand over the login of this mailbox; check the provider under Settings, Tools & integrations and try again');
  }
  const parsed = Handover.safeParse(answer);
  if (!parsed.success) throw new ZtrError('unavailable', 'the mailbox provider answered without a complete login for this mailbox');
  return parsed.data;
}

/** `err`, unless its text repeats the password (some mail servers echo what they refuse). */
function withoutPassword(err: unknown, username: string, password: string): unknown {
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  const forms = [password, JSON.stringify(password).slice(1, -1), encodeURIComponent(password), b64(password), b64(`\0${username}\0${password}`)];
  const e = err as { code?: unknown; message?: unknown; details?: unknown } | null;
  const text = `${String(e?.message ?? err)} ${JSON.stringify(e?.details ?? null)}`;
  if (!forms.some((f) => text.includes(f))) return err;
  return new ZtrError(err instanceof ZtrError ? err.code : 'unavailable', 'the mail server refused the connection');
}

/** `mailboxes.connect_bought`: no key is typed here, so it also works when assistants may not enter keys. */
export async function connectBoughtMailbox(
  ctx: ActionCtx,
  input: { providerId: string; reference: string; displayName?: string | undefined },
  deps: ConnectDeps,
): Promise<ChannelAccount> {
  const login = await fetchLogin(ctx, input.providerId, input.reference);
  if (login.signIn === 'microsoft' || MICROSOFT_HOST.test(login.smtp.host) || MICROSOFT_HOST.test(login.imap.host)) {
    throw new ZtrError('conflict', 'this is a Microsoft mailbox: connect it with the Microsoft sign-in instead (Settings, Tools & integrations, Mailboxes)', {
      reason: 'microsoft_sign_in',
      hint: 'use mailboxes.oauth_start with provider microsoft: the person signs in with the mailbox',
    });
  }
  const address = login.address.trim().toLowerCase();
  const credentialName = boughtCredentialName(address);
  const t = schema.channelAccount;
  const [existing] = await ctx.tx.select().from(t).where(eq(t.address, address)).for('update');
  const before = existing ? healthOf(existing) : null;
  if (existing && !(await connectedAsBought(ctx.tx, existing, credentialName, login))) {
    // A provider's answer never takes over a mailbox that was connected with its own password or sign-in.
    throw new ZtrError('conflict', 'a mailbox with this address is already connected in another way; it was left as it is', { reason: 'already_connected' });
  }

  await putCredential(ctx.tx, {
    name: credentialName,
    kind: 'smtp_imap',
    value: login.password,
    meta: { smtp_host: login.smtp.host, imap_host: login.imap.host, provider: input.providerId },
  });
  await emitEvent(ctx.tx, ctx.workspaceId, {
    type: 'credential.set',
    actor: ctx.principal.id,
    entityType: 'credential',
    entityId: credentialName,
    payload: { name: credentialName, kind: 'smtp_imap', via: ctx.principal.via },
  });
  try {
    return await connectSmtpMailbox(
      ctx,
      {
        address,
        displayName: input.displayName ?? existing?.displayName ?? undefined,
        smtp: login.smtp,
        imap: login.imap,
        ...(login.username !== undefined ? { username: login.username } : {}),
        credentialName,
        // Repeating the call does not undo a pause; one that only waited for the DNS records does end.
        keepPaused: existing?.status === 'paused' && !(before?.dns && dnsBlocksSending(before.dns)),
      },
      deps,
    );
  } catch (err) {
    throw withoutPassword(err, login.username ?? address, login.password);
  }
}

/** Whether `account` came from an earlier call of this action (its credential may be deleted since). */
async function connectedAsBought(tx: Tx, account: ChannelAccount, credentialName: string, login: { smtp: Endpoint; imap: Endpoint }): Promise<boolean> {
  if (account.kind !== 'smtp_imap') return false;
  const c = schema.credential;
  const [cred] = account.credentialId ? await tx.select({ name: c.name }).from(c).where(eq(c.id, account.credentialId)) : [];
  if (cred) return cred.name === credentialName;
  const prev = healthOf(account)?.connection;
  return prev !== undefined && sameHost(prev.smtp.host, login.smtp.host) && sameHost(prev.imap.host, login.imap.host);
}
