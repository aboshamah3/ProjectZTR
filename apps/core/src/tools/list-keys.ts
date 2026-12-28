import { createPublicKey } from 'node:crypto';

/**
 * The two public keys that may sign the list of modules. ZTR believes a downloaded list only when its
 * signature fits one of them, so whoever has a private half decides what every installation is offered.
 *
 * There are two so that one can be lost: the first signs every release, on GitHub; the second stays
 * offline until it is needed. While there are none, no signature is good enough and nothing can be released.
 *
 * To fill it in, on your own computer and never on a server: run `ztr tool keygen --out <file>` twice, for
 * two files, and put the public key that each run prints on a line of its own here. The private key of the
 * first goes into the environment "release" of the repository with the modules, as ZTR_LIST_SIGNING_KEY.
 *
 * scripts/version.mjs reads these lines as text: one key in single quotes on each, nothing computed.
 */
export const LIST_KEYS: readonly string[] = [
];

/** What is wrong with the keys, in a sentence; null only for two different public keys that can be used. */
export function listKeysProblem(keys: readonly string[] = LIST_KEYS): string | null {
  if (keys.length !== 2) {
    return `list-keys.ts has ${keys.length} public key${keys.length === 1 ? '' : 's'}, and it needs 2: make them with "ztr tool keygen" on your own computer`;
  }
  // The key itself is not repeated: it may be the private half, put here by mistake.
  const bad = keys.findIndex((key) => !isPublicKey(key));
  if (bad !== -1) return `key ${bad + 1} in list-keys.ts is not a public key as "ztr tool keygen" prints it`;
  if (keys[0] === keys[1]) return 'list-keys.ts has the same key twice: the second one is for the day the first is lost';
  return null;
}

/** An Ed25519 public key in exactly the form keygen prints, so that two equal keys are two equal texts. */
function isPublicKey(text: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' && key.export({ type: 'spki', format: 'der' }).toString('base64') === text;
  } catch {
    return false;
  }
}
