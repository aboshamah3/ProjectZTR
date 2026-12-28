import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';

/**
 * Registry index signing: Ed25519 over the exact bytes of `index.json`, detached in `index.json.sig`
 * as base64 text. Public keys travel as base64 SPKI DER (one line, comma-separated in
 * ZTR_REGISTRY_PUBKEYS); the private key stays in a PKCS#8 PEM file that never leaves the publisher.
 */
export function generateSigningKeyPair(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/** Signs the exact bytes; returns the base64 signature (the content of `index.json.sig`). */
export function signIndex(bytes: Buffer, privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('signing key must be Ed25519');
  return sign(null, bytes, key).toString('base64');
}

/** Parses ZTR_REGISTRY_PUBKEYS (comma or whitespace separated base64 SPKI keys). */
export function parsePublicKeys(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** True when `signature` verifies over `bytes` against any of the given Ed25519 public keys. */
export function verifyIndexSignature(bytes: Buffer, signature: string, publicKeys: readonly string[]): boolean {
  const sig = Buffer.from(signature.trim(), 'base64');
  if (sig.length !== 64) return false;
  for (const k of publicKeys) {
    try {
      const key = createPublicKey({ key: Buffer.from(k, 'base64'), format: 'der', type: 'spki' });
      if (key.asymmetricKeyType !== 'ed25519') continue;
      if (verify(null, bytes, key, sig)) return true;
    } catch {
      // A malformed configured key never verifies anything.
    }
  }
  return false;
}
