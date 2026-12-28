// AES-256-GCM sealing for credential values. The key is `deriveKey(master, 'credential',
// workspaceId)`; every seal draws a fresh random 96-bit nonce. The 16-byte auth tag is appended
// to the ciphertext, so a wrong key or a tampered row fails to open instead of returning garbage.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGO = 'aes-256-gcm';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

function assertKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('credential key must be 32 bytes');
}

export function seal(key: Buffer, plaintext: string): { ciphertext: Buffer; nonce: Buffer } {
  assertKey(key);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGO, key, nonce, { authTagLength: TAG_BYTES });
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { ciphertext: Buffer.concat([body, cipher.getAuthTag()]), nonce };
}

/** Throws when the key is wrong or the ciphertext was altered. */
export function open(key: Buffer, ciphertext: Buffer, nonce: Buffer): string {
  assertKey(key);
  if (nonce.length !== NONCE_BYTES || ciphertext.length < TAG_BYTES) throw new Error('malformed sealed credential');
  const decipher = createDecipheriv(ALGO, key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_BYTES));
  const body = ciphertext.subarray(0, ciphertext.length - TAG_BYTES);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}
