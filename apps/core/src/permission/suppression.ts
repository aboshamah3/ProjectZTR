// Suppression list: per-workspace HMAC fingerprints of canonical addresses. The address itself is
// never stored, so a suppression outlives erasure of the person without keeping their data.
import { and, eq, sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { fingerprint, workspaceKey } from '../crypto/keys.js';
import { canonicalEmail, canonicalPhone } from '../people/canonical.js';
import { CHANNEL_CONTACT, isChannel, type Channel } from '../gate/channels.js';

/** Suppressions are kept per channel: suppressing WhatsApp for a phone leaves its email alone. */
export type SuppressionChannel = Channel;
export type SuppressionReason = 'unsubscribe' | 'complaint' | 'bounce' | 'manual' | 'erasure';

async function currentWorkspace(tx: Tx): Promise<string> {
  const res = await tx.execute<{ w: string | null }>(sql`select current_setting('app.workspace_id', true) as w`);
  const w = res.rows[0]?.w;
  if (!w) throw new ZtrError('unavailable', 'no workspace in scope (use withWorkspace)');
  return w;
}

/**
 * Canonical form used for the fingerprint. Callers may pass any spelling: it is canonicalised
 * again here (email as `canonicalEmail`, phone channels as E.164). A platform id (telegram,
 * linkedin) is the contact point's stored `value_canonical`, only trimmed. Input that does not
 * parse for the channel is rejected, and so is an unknown channel.
 */
export function canonicalFor(channel: SuppressionChannel, value: string): string {
  if (!isChannel(channel)) throw new ZtrError('invalid_input', `unsupported channel "${String(channel)}"`);
  const kind = CHANNEL_CONTACT[channel].kind;
  if (kind === 'email') {
    const c = canonicalEmail(value);
    if (!c) throw new ZtrError('invalid_input', 'not an email address', { fields: ['address'] });
    return c;
  }
  if (kind === 'phone') {
    const c = typeof value === 'string' ? canonicalPhone(value) : null;
    if (!c) throw new ZtrError('invalid_input', `not a phone number in international format (channel "${channel}")`, { fields: ['address'] });
    return c;
  }
  const c = typeof value === 'string' ? value.trim() : '';
  if (!c) throw new ZtrError('invalid_input', `not a ${CHANNEL_CONTACT[channel].platform} id`, { fields: ['address'] });
  return c;
}

export async function fingerprintFor(tx: Tx, channel: SuppressionChannel, value: string): Promise<Buffer> {
  const ws = await currentWorkspace(tx);
  return fingerprint(workspaceKey('suppression', ws), channel, canonicalFor(channel, value));
}

/** Adds a suppression; a repeat keeps the first row (and its reason). */
export async function suppress(
  tx: Tx,
  i: { channel: SuppressionChannel; canonical: string; reason: SuppressionReason },
): Promise<void> {
  const ws = await currentWorkspace(tx);
  const fp = fingerprint(workspaceKey('suppression', ws), i.channel, canonicalFor(i.channel, i.canonical));
  await tx
    .insert(schema.suppression)
    .values({ workspaceId: ws, channel: i.channel, fingerprint: fp, reason: i.reason })
    .onConflictDoNothing({
      target: [schema.suppression.workspaceId, schema.suppression.channel, schema.suppression.fingerprint],
    });
}

export async function isSuppressed(tx: Tx, channel: SuppressionChannel, canonical: string): Promise<boolean> {
  const fp = await fingerprintFor(tx, channel, canonical);
  const t = schema.suppression;
  const [row] = await tx
    .select({ id: t.id })
    .from(t)
    .where(and(eq(t.channel, channel), eq(t.fingerprint, fp)))
    .limit(1);
  return row !== undefined;
}

/** Removes a suppression; returns the removed row's id and reason, or null when none matched. */
export async function unsuppress(
  tx: Tx,
  channel: SuppressionChannel,
  canonical: string,
): Promise<{ id: string; reason: SuppressionReason } | null> {
  const fp = await fingerprintFor(tx, channel, canonical);
  const t = schema.suppression;
  const [row] = await tx
    .delete(t)
    .where(and(eq(t.channel, channel), eq(t.fingerprint, fp)))
    .returning({ id: t.id, reason: t.reason });
  return row ?? null;
}
