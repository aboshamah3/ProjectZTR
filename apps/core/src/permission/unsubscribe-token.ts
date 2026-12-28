// Signed unsubscribe tokens: `<base64url(json payload)>.<base64url(HMAC-SHA256)>`, keyed with the
// workspace's `unsubscribe` derived key. No expiry: an unsubscribe link must keep working.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { workspaceKey } from '../crypto/keys.js';

export type UnsubscribePurpose = 'marketing' | 'service' | 'requested_reply';
const PURPOSES: ReadonlySet<string> = new Set(['marketing', 'service', 'requested_reply']);

interface Payload {
  w: string;
  c: string;
  p: UnsubscribePurpose;
}

const mac = (workspaceId: string, body: string): Buffer =>
  createHmac('sha256', workspaceKey('unsubscribe', workspaceId)).update(`unsubscribe.v1.${body}`, 'utf8').digest();

export function signUnsubscribe(workspaceId: string, contactPointId: string, purpose: UnsubscribePurpose): string {
  const payload: Payload = { w: workspaceId, c: contactPointId, p: purpose };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${mac(workspaceId, body).toString('base64url')}`;
}

export function verifyUnsubscribe(
  token: string,
): { workspaceId: string; contactPointId: string; purpose: UnsubscribePurpose } | null {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts as [string, string];
  if (!/^[A-Za-z0-9_-]+$/.test(body) || !/^[A-Za-z0-9_-]+$/.test(sig)) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const { w, c, p } = payload as Partial<Payload>;
  if (typeof w !== 'string' || !w || typeof c !== 'string' || !c || typeof p !== 'string' || !PURPOSES.has(p)) {
    return null;
  }
  const expected = mac(w, body);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  // Re-encoding must round-trip, so non-canonical base64 variants of a valid signature are refused.
  if (given.toString('base64url') !== sig) return null;
  return { workspaceId: w, contactPointId: c, purpose: p as UnsubscribePurpose };
}
