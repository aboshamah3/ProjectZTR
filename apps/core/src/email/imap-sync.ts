// IMAP sync: fetches new mail by UID, threads it, classifies it by rules and
// applies the effects. The UID cursor lives in `channel_account.imap_cursor`; the unique
// `(workspace_id, rfc_message_id)` makes a re-sync idempotent.
//
// Bounded: a batch is listed as headers and sizes only; a
// message's body is downloaded, one at a time, only when its headers tie it to a thread (or it is
// a delivery report) and it is at most MAX_MESSAGE_BYTES. Each message is handled in its own
// `withWorkspace` transaction that also advances the cursor, so a crash never skips or
// double-applies a message and a failure on one message does not re-fetch the ones before it. No
// database transaction is held open across IMAP network I/O.
import { and, eq, inArray } from 'drizzle-orm';
import { ImapFlow } from 'imapflow';
import { simpleParser, type ParsedMail } from 'mailparser';
import type { PgBoss } from 'pg-boss';
import { ZtrError } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { QUEUES } from '../jobs/queues.js';
import { assertWorkspacePayload } from '../jobs/boss.js';
import { personAliases, recordPermission, type Purpose } from '../permission/ledger.js';
import { suppress } from '../permission/suppression.js';
import { stopOutreachFor, transition } from '../campaigns/enrollment.js';
import { accountPassword, connectionOf, type ChannelAccount } from './accounts.js';
import { classifyByRules, isDeliveryReport, type RuleClass } from './classify-rules.js';
import { matchThread, senderCanonical, type ThreadMatch } from './threading.js';
import { accountHealthCheck } from './health.js';
import { gmailCheck, gmailSync, type GmailDeps, type GoogleEndpoints } from './gmail.js';
import { graphCheck, graphSync, type GraphDeps, type MicrosoftEndpoints } from './graph.js';

export interface MailDeps {
  db: Db;
  clock?: { now(): Date };
  /** Opens the mailbox (tests pass a stub); defaults to an imapflow connection. */
  openImap?: OpenImap;
}

export interface ImapCursor {
  uidValidity: string;
  lastUid: number;
}

export interface SyncResult {
  fetched: number;
  matched: number;
  unmatched: number;
}

/** Most messages handled per sync run; the rest wait for the next run. */
export const SYNC_BATCH = 200;
/** A message larger than this is never downloaded; the cursor moves past it. */
export const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
export const OOO_DELAY_MS = 3 * 24 * 3600 * 1000;
const TIMEOUT_MS = 15_000;

const nowOf = (deps: Pick<MailDeps, 'clock'>) => deps.clock?.now() ?? new Date();

function cursorOf(v: unknown): ImapCursor | null {
  const c = v as Partial<ImapCursor> | null;
  return c && typeof c.uidValidity === 'string' && typeof c.lastUid === 'number' ? (c as ImapCursor) : null;
}

/** What a batch listing returns per message: never the body. */
export interface MessageHead {
  uid: number;
  size: number;
  headers: Buffer;
}

/** An open INBOX: list UIDs, read headers and sizes, download one message. */
export interface ImapSession {
  uidValidity: string;
  /** UIDs above `after`, ascending. */
  uidsAfter(after: number): Promise<number[]>;
  heads(uids: number[]): Promise<MessageHead[]>;
  /** One message's full source, or null when it is gone. */
  source(uid: number): Promise<Buffer | null>;
  close(): Promise<void>;
}

export type OpenImap = (account: ChannelAccount, password: string) => Promise<ImapSession>;

/** The imapflow session: logs in and holds the INBOX lock until `close`. */
export const openImapflow: OpenImap = async (account, password) => {
  const c = connectionOf(account);
  const client = new ImapFlow({
    host: c.imap.host,
    port: c.imap.port,
    secure: c.imap.secure,
    auth: { user: c.username || account.address, pass: password },
    logger: false,
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
  });
  client.on('error', () => undefined);
  try {
    await client.connect();
  } catch (err) {
    client.close();
    const e = err as { authenticationFailed?: boolean; message?: string };
    if (e?.authenticationFailed) throw new ZtrError('auth_expired', 'the IMAP server refused the login');
    throw new ZtrError('unavailable', `cannot reach the IMAP server: ${e?.message ?? String(err)}`);
  }
  let lock: { release(): void };
  try {
    lock = await client.getMailboxLock('INBOX');
  } catch (err) {
    await client.logout().catch(() => client.close());
    throw err;
  }
  const mb = client.mailbox;
  const uidValidity = String(mb && typeof mb === 'object' ? mb.uidValidity : '0');
  const exists = mb && typeof mb === 'object' ? mb.exists : 0;
  return {
    uidValidity,
    async uidsAfter(after) {
      if (!exists) return [];
      const uids: number[] = [];
      for await (const m of client.fetch(`${after + 1}:*`, { uid: true }, { uid: true })) {
        // `n:*` also returns the highest message when n is above it: filter by the cursor.
        if (m.uid > after) uids.push(m.uid);
      }
      return uids.sort((a, b) => a - b);
    },
    async heads(uids) {
      const out: MessageHead[] = [];
      if (uids.length === 0) return out;
      for await (const m of client.fetch(uids.join(','), { uid: true, size: true, headers: true }, { uid: true })) {
        out.push({ uid: m.uid, size: typeof m.size === 'number' ? m.size : 0, headers: m.headers ?? Buffer.alloc(0) });
      }
      return out.sort((a, b) => a.uid - b.uid);
    },
    async source(uid) {
      const m = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
      return m && m.source ? m.source : null;
    },
    async close() {
      lock.release();
      await client.logout().catch(() => client.close());
    },
  };
};

/** Whether a message's headers tie it to a known thread, or it is a delivery report (whose ids sit in the body). */
async function relevantHead(tx: Tx, head: ParsedMail, now: Date): Promise<boolean> {
  if (isDeliveryReport(head)) return true;
  return (await matchThread(tx, head, { now })).kind !== 'none';
}

/**
 * Syncs one mailbox. Disconnected accounts are skipped (the health check owns reconnection).
 * Throws `auth_expired` / `unavailable` when the IMAP login fails.
 */
export async function syncMailbox(deps: MailDeps, workspaceId: string, channelAccountId: string): Promise<SyncResult> {
  const loaded = await withWorkspace(deps.db, workspaceId, async (tx) => {
    const [account] = await tx.select().from(schema.channelAccount).where(eq(schema.channelAccount.id, channelAccountId));
    if (!account) throw new ZtrError('not_found', `channel account "${channelAccountId}" not found`);
    if (account.status === 'disconnected' || account.status === 'needs_reauth') return null;
    return { account, password: await accountPassword(tx, account) };
  });
  const result: SyncResult = { fetched: 0, matched: 0, unmatched: 0 };
  if (!loaded) return result;

  const session = await (deps.openImap ?? openImapflow)(loaded.account, loaded.password);
  const { uidValidity } = session;
  let handled = 0;
  try {
    const cursor = cursorOf(loaded.account.imapCursor);
    const after = cursor && cursor.uidValidity === uidValidity ? cursor.lastUid : 0;
    const take = (await session.uidsAfter(after)).slice(0, SYNC_BATCH);
    const heads = await session.heads(take);
    const advance = (tx: Tx, uid: number) =>
      tx
        .update(schema.channelAccount)
        .set({ imapCursor: { uidValidity, lastUid: uid } satisfies ImapCursor })
        .where(eq(schema.channelAccount.id, channelAccountId));
    for (const h of heads) {
      handled++;
      result.fetched++;
      let source: Buffer | null = null;
      if (h.size <= MAX_MESSAGE_BYTES) {
        const head = await simpleParser(h.headers);
        const relevant = await withWorkspace(deps.db, workspaceId, (tx) => relevantHead(tx, head, nowOf(deps)));
        if (relevant) source = await session.source(h.uid);
      }
      if (source && source.length > MAX_MESSAGE_BYTES) source = null;
      const mail = source ? await simpleParser(source) : null;
      const kind = await withWorkspace(deps.db, workspaceId, async (tx) => {
        const k = mail ? await ingestMail(tx, deps, loaded.account, mail, `imap:${channelAccountId}:${uidValidity}:${h.uid}`) : 'none';
        await advance(tx, h.uid);
        return k;
      });
      if (kind === 'none') result.unmatched++;
      else result.matched++;
    }
  } finally {
    await session.close();
  }
  await withWorkspace(deps.db, workspaceId, async (tx) => {
    const set: Partial<ChannelAccount> = { lastSyncedAt: nowOf(deps) };
    // An empty mailbox (or a new UIDVALIDITY with nothing in it) still records where we are.
    const cur = cursorOf(loaded.account.imapCursor);
    if (handled === 0 && (!cur || cur.uidValidity !== uidValidity)) set.imapCursor = { uidValidity, lastUid: 0 };
    await tx.update(schema.channelAccount).set(set).where(eq(schema.channelAccount.id, channelAccountId));
  });
  return result;
}

/** The reply sync of each mailbox kind (tests replace them). */
export interface AccountSyncers {
  imap: (deps: MailDeps, workspaceId: string, channelAccountId: string) => Promise<SyncResult>;
  gmail: (deps: MailDeps & GmailDeps, account: { id: string; workspaceId: string }) => Promise<SyncResult>;
  microsoft: (deps: MailDeps & GraphDeps, account: { id: string; workspaceId: string }) => Promise<SyncResult>;
}

/**
 * Reads new replies of one mailbox through the API of its kind: Gmail and Microsoft 365 through
 * their own sync (never IMAP, they store no IMAP connection), any other mailbox over IMAP.
 */
export async function syncAccountMailbox(
  deps: MailDeps & GmailDeps & GraphDeps,
  workspaceId: string,
  account: { id: string; kind: ChannelAccount['kind'] },
  syncers: Partial<AccountSyncers> = {},
): Promise<SyncResult> {
  const s: AccountSyncers = { imap: syncMailbox, gmail: gmailSync, microsoft: graphSync, ...syncers };
  if (account.kind === 'gmail') return s.gmail(deps, { id: account.id, workspaceId });
  if (account.kind === 'microsoft') return s.microsoft(deps, { id: account.id, workspaceId });
  return s.imap(deps, workspaceId, account.id);
}

const ACTOR = 'system:imap';
const PURPOSES: readonly Purpose[] = ['marketing', 'service', 'requested_reply'];

function idsOf(mail: ParsedMail): { inReplyTo: string | null; references: string[] | null } {
  const refs = mail.references === undefined ? null : Array.isArray(mail.references) ? mail.references : [mail.references];
  return { inReplyTo: mail.inReplyTo ?? null, references: refs };
}

/**
 * Threads, stores and applies one parsed message. Returns the match kind. A message already
 * stored (same rfc_message_id) is a no-op that still reports its match kind.
 */
export async function ingestMail(
  tx: Tx,
  deps: Pick<MailDeps, 'clock'>,
  account: ChannelAccount,
  mail: ParsedMail,
  rawRef: string,
): Promise<ThreadMatch['kind']> {
  const now = nowOf(deps);
  const match = await matchThread(tx, mail, { now });
  if (match.kind === 'none') return 'none';

  const rule = classifyByRules(mail);
  const classification = rule ?? 'reply';
  const rfcMessageId = mail.messageId ?? `<${rawRef.replace(/[^\w.-]/g, '.')}@ztr.invalid>`;
  const [stored] = await tx
    .insert(schema.message)
    .values({
      workspaceId: account.workspaceId,
      conversationId: match.conversationId,
      direction: 'in',
      rfcMessageId,
      ...idsOf(mail),
      subject: mail.subject ?? null,
      bodyText: mail.text ?? null,
      bodyHtml: typeof mail.html === 'string' ? mail.html : null,
      classification,
      classifiedBy: 'rule',
      receivedAt: mail.date ?? now,
      rawRef,
    })
    .onConflictDoNothing()
    .returning({ id: schema.message.id });
  if (!stored) return match.kind; // re-sync: already stored and applied

  const c = schema.conversation;
  await tx
    .update(c)
    .set({ lastMessageAt: now, status: 'open', ...(match.kind === 'uncertain' ? { needsReview: true } : {}) })
    .where(eq(c.id, match.conversationId));

  if (match.kind === 'uncertain') {
    await onUncertain(tx, account, match, stored.id, rule);
    return 'uncertain';
  }
  await onCertain(tx, account, mail, match, stored.id, rule, now);
  return 'certain';
}

async function liveEnrollments(tx: Tx, personId: string, states: ('active' | 'paused')[]) {
  const ids = await personAliases(tx, personId);
  return tx
    .select()
    .from(schema.enrollment)
    .where(and(inArray(schema.enrollment.personId, ids), inArray(schema.enrollment.state, states)));
}

/** An unthreaded mail from a recent recipient pauses outreach for a human. */
async function onUncertain(
  tx: Tx,
  account: ChannelAccount,
  match: Extract<ThreadMatch, { kind: 'uncertain' }>,
  messageId: string,
  rule: RuleClass | null,
): Promise<void> {
  for (const e of await liveEnrollments(tx, match.personId, ['active'])) {
    const ok = await transition(tx, e.id, { state: e.state, version: e.version }, {
      state: 'paused',
      pausedReason: 'uncertain_thread',
      nextRunAt: null,
    });
    if (!ok) continue;
    await emitEvent(tx, account.workspaceId, {
      type: 'enrollment.paused',
      actor: ACTOR,
      entityType: 'enrollment',
      entityId: e.id,
      payload: { enrollmentId: e.id, personId: match.personId, reason: 'uncertain_thread' },
    });
  }
  await emitEvent(tx, account.workspaceId, {
    type: 'reply.uncertain',
    actor: ACTOR,
    entityType: 'conversation',
    entityId: match.conversationId,
    payload: {
      personId: match.personId,
      conversationId: match.conversationId,
      messageId,
      channelAccountId: account.id,
      classification: rule ?? 'reply',
    },
  });
}

async function onCertain(
  tx: Tx,
  account: ChannelAccount,
  mail: ParsedMail,
  match: Extract<ThreadMatch, { kind: 'certain' }>,
  messageId: string,
  rule: RuleClass | null,
  now: Date,
): Promise<void> {
  const ws = account.workspaceId;
  const [orig] = await tx
    .select({ dispatchId: schema.message.dispatchId })
    .from(schema.message)
    .where(eq(schema.message.id, match.matchedMessageId));
  const [dispatch] = orig?.dispatchId
    ? await tx.select().from(schema.dispatch).where(eq(schema.dispatch.id, orig.dispatchId))
    : [];
  const [conv] = await tx
    .select({ personId: schema.conversation.personId })
    .from(schema.conversation)
    .where(eq(schema.conversation.id, match.conversationId));
  const personId = dispatch?.personId ?? conv?.personId ?? null;
  const base = { personId, conversationId: match.conversationId, messageId, channelAccountId: account.id };

  if (rule === 'unsubscribe') {
    await applyUnsubscribe(tx, ws, mail, personId, dispatch ?? null, messageId, now);
    return;
  }
  if (rule === 'bounce_hard' || rule === 'bounce_soft') {
    if (rule === 'bounce_hard' && dispatch) {
      if (['sending', 'accepted', 'delivered'].includes(dispatch.state)) {
        await tx.update(schema.dispatch).set({ state: 'bounced' }).where(eq(schema.dispatch.id, dispatch.id));
      }
      await tx.insert(schema.deliveryEvent).values({
        workspaceId: ws,
        dispatchId: dispatch.id,
        kind: 'bounced',
        providerRef: dispatch.providerRef,
        occurredAt: now,
        raw: { bounceType: 'hard', messageId },
      });
      await emitEvent(tx, ws, {
        type: 'message.bounced',
        actor: ACTOR,
        entityType: 'dispatch',
        entityId: dispatch.id,
        payload: {
          ...base,
          personId: dispatch.personId,
          dispatchId: dispatch.id,
          contactPointId: dispatch.contactPointId,
          hard: true,
          bounceType: 'hard',
        },
      });
    }
    return; // a soft bounce is stored only; the send path retries later steps as usual
  }
  if (rule === 'out_of_office') {
    if (!personId) return;
    for (const e of await liveEnrollments(tx, personId, ['active'])) {
      const from = e.nextRunAt && e.nextRunAt > now ? e.nextRunAt : now;
      const nextRunAt = new Date(from.getTime() + OOO_DELAY_MS);
      const ok = await transition(tx, e.id, { state: e.state, version: e.version }, { nextRunAt });
      if (!ok) continue;
      await emitEvent(tx, ws, {
        type: 'enrollment.delayed',
        actor: ACTOR,
        entityType: 'enrollment',
        entityId: e.id,
        payload: { enrollmentId: e.id, personId, reason: 'out_of_office', nextRunAt: nextRunAt.toISOString() },
      });
    }
    return;
  }

  // A human reply: recorded with or without an enrollment; live enrollments end.
  await emitEvent(tx, ws, {
    type: 'reply.received',
    actor: ACTOR,
    entityType: 'conversation',
    entityId: match.conversationId,
    payload: { ...base, enrollmentId: dispatch?.enrollmentId ?? null },
  });
  if (!personId) return;
  // A reply stops this person's remaining steps on every channel, a sequencer's included.
  await stopOutreachFor(tx, personId, 'reply', { actor: ACTOR, workspaceId: ws, evidence: { messageId } });
}

/**
 * Withdraw + suppress for the address that was mailed (and the sender's address when it is a
 * different one). `permission.withdrawn` lets the withdrawal subscriber cancel queued dispatches
 * and end enrollments.
 */
async function applyUnsubscribe(
  tx: Tx,
  ws: string,
  mail: ParsedMail,
  personId: string | null,
  dispatch: typeof schema.dispatch.$inferSelect | null,
  messageId: string,
  now: Date,
): Promise<void> {
  const purpose: Purpose = PURPOSES.includes(dispatch?.purpose as Purpose) ? (dispatch!.purpose as Purpose) : 'marketing';
  const cpT = schema.contactPoint;
  const sender = senderCanonical(mail);
  let cpId = dispatch?.contactPointId ?? null;
  if (!cpId && sender && personId) {
    const ids = await personAliases(tx, personId);
    const [cp] = await tx
      .select({ id: cpT.id })
      .from(cpT)
      .where(and(inArray(cpT.personId, ids), eq(cpT.kind, 'email'), eq(cpT.valueCanonical, sender)))
      .limit(1);
    cpId = cp?.id ?? null;
  }
  const [cp] = cpId ? await tx.select().from(cpT).where(eq(cpT.id, cpId)) : [];
  if (cp) {
    await recordPermission(tx, {
      personId: cp.personId,
      contactPointId: cp.id,
      channel: 'email',
      purpose,
      kind: 'withdraw',
      lawfulBasis: 'consent',
      surface: 'email_reply',
      evidence: { method: 'email_reply', messageId, at: now.toISOString() },
      occurredAt: now,
    });
    await emitEvent(tx, ws, {
      type: 'permission.withdrawn',
      actor: ACTOR,
      entityType: 'person',
      entityId: cp.personId,
      // No purpose: an unsubscribe reply ends every live enrollment for the address.
      payload: { personId: cp.personId, contactPointId: cp.id, channel: 'email', surface: 'email_reply', messageId },
    });
  }
  if (sender && sender !== cp?.valueCanonical) {
    await suppress(tx, { channel: 'email', canonical: sender, reason: 'unsubscribe' });
  }
}

// ---- Workers --------------------------------------------------------------------------------

export interface MailWorkerDeps extends MailDeps {
  boss: PgBoss;
  /** Google endpoints for `gmail` mailboxes (tests point them at a stub server). */
  google?: GoogleEndpoints;
  /** Microsoft endpoints for `microsoft` mailboxes (tests point them at a stub server). */
  microsoft?: MicrosoftEndpoints;
}

/** The mailbox kind, so a per-account job runs the IMAP, the Gmail or the Graph path. */
async function kindOf(deps: MailDeps, p: AccountPayload): Promise<ChannelAccount['kind'] | null> {
  const [row] = await withWorkspace(deps.db, p.workspaceId, (tx) =>
    tx.select({ kind: schema.channelAccount.kind }).from(schema.channelAccount).where(eq(schema.channelAccount.id, p.channelAccountId)),
  );
  return row?.kind ?? null;
}

interface AccountPayload {
  workspaceId: string;
  channelAccountId: string;
}

/** Sends one job per matching account in every workspace (singleton per account). */
async function fanOut(deps: MailWorkerDeps, queue: string, statuses: ChannelAccount['status'][]): Promise<void> {
  const workspaces = await deps.db.select({ id: schema.organization.id }).from(schema.organization);
  for (const { id: workspaceId } of workspaces) {
    const accounts = await withWorkspace(deps.db, workspaceId, (tx) =>
      tx
        .select({ id: schema.channelAccount.id })
        .from(schema.channelAccount)
        .where(inArray(schema.channelAccount.status, statuses)),
    );
    for (const a of accounts) {
      await deps.boss.send(queue, { workspaceId, channelAccountId: a.id } satisfies AccountPayload, {
        singletonKey: `${queue}:${a.id}`,
        singletonSeconds: 60,
      });
    }
  }
}

/**
 * Registers `imapSync` (every 2 min per active or paused account) and `healthCheck` (every
 * 10 min). A scheduled job carries no workspace and fans out one job per account; per-account
 * jobs carry `workspaceId` and open their own `withWorkspace` transactions.
 */
export async function registerMailboxWorkers(deps: MailWorkerDeps): Promise<() => Promise<void>> {
  const handle =
    (queue: string, statuses: ChannelAccount['status'][], perAccount: (p: AccountPayload) => Promise<unknown>) =>
    async (jobs: { data: unknown }[]) => {
      for (const job of jobs) {
        const data = (job.data ?? {}) as Partial<AccountPayload>;
        if (!data.workspaceId) {
          await fanOut(deps, queue, statuses);
          continue;
        }
        assertWorkspacePayload(job.data, queue);
        if (typeof data.channelAccountId !== 'string') continue;
        await perAccount({ workspaceId: data.workspaceId, channelAccountId: data.channelAccountId });
      }
    };
  await deps.boss.work(
    QUEUES.imapSync,
    { batchSize: 1 },
    handle(QUEUES.imapSync, ['active', 'paused'], async (p) => {
      try {
        const kind = await kindOf(deps, p);
        await syncAccountMailbox(deps, p.workspaceId, { id: p.channelAccountId, kind: kind ?? 'smtp_imap' });
      } catch (err) {
        // Login problems are the health check's business (a refused OAuth grant already moved
        // the mailbox to needs_reauth); do not retry-storm the server.
        if (err instanceof ZtrError && (err.code === 'auth_expired' || err.code === 'unavailable')) {
          console.error(`[imap] sync of ${p.channelAccountId} failed: ${err.message}`);
          return;
        }
        throw err;
      }
    }),
  );
  await deps.boss.work(
    QUEUES.healthCheck,
    { batchSize: 1 },
    handle(QUEUES.healthCheck, ['active', 'paused'], async (p) => {
      const kind = await kindOf(deps, p);
      if (kind === 'gmail') return gmailCheck(deps, p.workspaceId, p.channelAccountId);
      if (kind === 'microsoft') return graphCheck(deps, p.workspaceId, p.channelAccountId);
      return accountHealthCheck(deps, p.workspaceId, p.channelAccountId);
    }),
  );
  await deps.boss.schedule(QUEUES.imapSync, '*/2 * * * *', {});
  await deps.boss.schedule(QUEUES.healthCheck, '*/10 * * * *', {});
  return async () => {
    await deps.boss.offWork(QUEUES.imapSync);
    await deps.boss.offWork(QUEUES.healthCheck);
  };
}
