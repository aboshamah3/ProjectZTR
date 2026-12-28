// Notification destinations: reads and writes shared by the actions, `connections.list` and the
// `next` selectors. Views carry no secret: a webhook shows its host only (a Slack-style URL is itself a secret), a
// Telegram destination whether a chat is paired, an email destination its address.
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { schema, type Tx } from '@ztr/db';
import { CATEGORIES, type Category } from './events.js';

export type DestinationRow = typeof schema.notificationDestination.$inferSelect;

export interface DestinationView {
  id: string;
  channel: 'telegram' | 'email' | 'webhook';
  /** Telegram: `paired`; email: `to`; webhook: `host`. Never a URL path, a token or a code. */
  address: Record<string, string | boolean>;
  categories: Category[];
  /** The hours that hold messages back (start = end: never); null is 20:00 to 08:00. */
  quietHours: { start: number; end: number } | null;
  status: 'active' | 'unverified' | 'paused' | 'locked';
  failures: number;
  verifiedAt: string | null;
  pausedAt: string | null;
  createdAt: string;
}

/** Pending code of a destination (`verify` column): a hash, never the code. */
export interface PendingCode {
  codeHash: string;
  expiresAt: string;
  tries: number;
  locked?: boolean;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function pendingCode(row: Pick<DestinationRow, 'verify'>): PendingCode | null {
  const v = obj(row.verify);
  return typeof v.codeHash === 'string' && typeof v.expiresAt === 'string' ? (v as unknown as PendingCode) : null;
}

export function destinationView(row: DestinationRow): DestinationView {
  const a = obj(row.address);
  const address: Record<string, string | boolean> =
    row.channel === 'telegram'
      ? { paired: a.chatId !== undefined && a.chatId !== null }
      : row.channel === 'email'
        ? { to: typeof a.to === 'string' ? a.to : '' }
        : { host: typeof a.host === 'string' ? a.host : '' };
  const status: DestinationView['status'] = row.pausedAt
    ? 'paused'
    : row.verifiedAt
      ? 'active'
      : pendingCode(row)?.locked
        ? 'locked'
        : 'unverified';
  return {
    id: row.id,
    channel: row.channel,
    address,
    categories: row.categories.filter((c): c is Category => (CATEGORIES as readonly string[]).includes(c)),
    quietHours: row.quietHours ?? null,
    status,
    failures: row.failures,
    verifiedAt: iso(row.verifiedAt),
    pausedAt: iso(row.pausedAt),
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listDestinations(tx: Tx): Promise<DestinationRow[]> {
  const t = schema.notificationDestination;
  return tx.select().from(t).orderBy(asc(t.createdAt));
}

export async function getDestination(tx: Tx, id: string, forUpdate = false): Promise<DestinationRow | null> {
  const t = schema.notificationDestination;
  const q = tx.select().from(t).where(eq(t.id, id)).limit(1);
  const [row] = forUpdate ? await q.for('update') : await q;
  return row ?? null;
}

/** Destinations that receive notifications now (verified, not paused): fills `next`'s `notifyDestinations`. */
export async function countVerifiedDestinations(tx: Tx): Promise<number> {
  const t = schema.notificationDestination;
  const [r] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(t)
    .where(and(isNotNull(t.verifiedAt), isNull(t.pausedAt)));
  return r?.n ?? 0;
}

/** Hash of a pairing or verify code, bound to its destination. */
export function hashCode(destinationId: string, code: string): string {
  return createHash('sha256').update(`${destinationId}:${code.trim().toUpperCase()}`).digest('hex');
}

export function codeMatches(destinationId: string, code: string, p: PendingCode): boolean {
  const a = Buffer.from(hashCode(destinationId, code), 'hex');
  const b = Buffer.from(p.codeHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** A pairing code: 8 characters without look-alikes. */
export function newPairingCode(): string {
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}

export function newDigitCode(): string {
  return String(randomInt(1_000_000)).padStart(6, '0');
}

export async function setPendingCode(tx: Tx, id: string, p: PendingCode | null): Promise<void> {
  await tx
    .update(schema.notificationDestination)
    .set({ verify: p, updatedAt: new Date() })
    .where(eq(schema.notificationDestination.id, id));
}
