// Key derivation from the instance master key (`ZTR_SECRET_KEY`). Every purpose and every
// workspace gets its own key, so a fingerprint or a token from one workspace says nothing about
// another, and a leaked derived key does not expose the master.
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Db } from '@ztr/db';

export type KeyLabel = 'suppression' | 'credential' | 'unsubscribe' | 'secret-link';

const SALT = Buffer.from('ztr/derive-key/v1', 'utf8');

/** HKDF-SHA256(master, salt = fixed, info = label + workspace id) → 32 bytes. */
export function deriveKey(master: Buffer, label: KeyLabel, workspaceId: string): Buffer {
  if (!Buffer.isBuffer(master) || master.length < 32) throw new Error('master key must be at least 32 bytes');
  if (!workspaceId) throw new Error('workspaceId is required');
  const info = Buffer.from(`${label}\u0000${workspaceId}`, 'utf8');
  return Buffer.from(hkdfSync('sha256', master, SALT, info, 32));
}

/** HMAC-SHA256 over the channel and the canonical address. */
export function fingerprint(key: Buffer, channel: string, canonical: string): Buffer {
  return createHmac('sha256', key).update(`${channel}\u0000${canonical}`, 'utf8').digest();
}

/**
 * The master key from `ZTR_SECRET_KEY` (base64, 32 bytes; validated by `loadEnv` at boot).
 * Read on every call so tests and key rotation tooling can swap it; throws `unavailable` when unset.
 */
export function masterKey(src: NodeJS.ProcessEnv = process.env): Buffer {
  const raw = src.ZTR_SECRET_KEY;
  const key = raw ? Buffer.from(raw, 'base64') : Buffer.alloc(0);
  if (key.length !== 32) throw new ZtrError('unavailable', 'ZTR_SECRET_KEY is not configured');
  return key;
}

/** Shorthand: the derived key for `label` in `workspaceId` from the configured master key. */
export function workspaceKey(label: KeyLabel, workspaceId: string): Buffer {
  return deriveKey(masterKey(), label, workspaceId);
}

// ---- instance key check -------------------------------------------------------------------------

const KEY_CHECK_CONSTANT = 'ztr/instance-key-check/v1';

/** HMAC-SHA256 of a fixed constant under a key derived from `master` (reveals nothing about it). */
export function keyCheckValue(master: Buffer): Buffer {
  if (!Buffer.isBuffer(master) || master.length < 32) throw new Error('master key must be at least 32 bytes');
  const k = Buffer.from(hkdfSync('sha256', master, SALT, Buffer.from('key-check', 'utf8'), 32));
  return createHmac('sha256', k).update(KEY_CHECK_CONSTANT, 'utf8').digest();
}

export const KEY_MISMATCH_MESSAGE =
  'ZTR_SECRET_KEY does not match the key this database was created with. Restore the original ZTR_SECRET_KEY ' +
  '(the deploy/.env saved next to the backup, see "Backups" in docs/security.md); starting with another key would ' +
  'silently drop every suppression and make every stored credential unreadable.';

/**
 * Compares the configured instance key with the check value stored on first boot (storing it when
 * there is none). Throws `unavailable` with KEY_MISMATCH_MESSAGE when they differ; core then
 * refuses to start.
 */
export async function assertInstanceKey(db: Db, master: Buffer = masterKey()): Promise<'stored' | 'match'> {
  const value = keyCheckValue(master);
  const t = schema.instanceKeyCheck;
  const inserted = await db.insert(t).values({ id: 1, checkValue: value }).onConflictDoNothing({ target: t.id }).returning({ id: t.id });
  if (inserted.length > 0) return 'stored';
  const [row] = await db.select({ checkValue: t.checkValue }).from(t).where(eq(t.id, 1)).limit(1);
  const stored = row ? Buffer.from(row.checkValue) : Buffer.alloc(0);
  if (stored.length !== value.length || !timingSafeEqual(stored, value)) throw new ZtrError('unavailable', KEY_MISMATCH_MESSAGE);
  return 'match';
}
