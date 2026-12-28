// Scrubs secrets from anything that leaves the server's memory as data: event payloads, outbox
// rows, log lines (and MCP output). Two rules:
// - a key matching /key|token|secret|password/i has its (non-null) value replaced;
// - a string equal to a known secret is replaced, and a known secret of 8+ characters is also
//   cut out of any longer string that contains it.
// Known secrets are the plaintexts the broker has sealed or opened in this process.

export const REDACTED = '[redacted]';
const SECRET_KEY_RE = /key|token|secret|password/i;
/** Shorter secrets are only matched as whole strings, so they cannot shred unrelated text. */
const MIN_SUBSTRING = 8;
/** Bound on remembered secrets; the oldest are forgotten first. */
const MAX_KNOWN = 10_000;

const known = new Set<string>();

/** Registers a plaintext secret (and, for JSON objects, its string leaves) for value redaction. */
export function rememberSecret(value: string | object): void {
  if (typeof value === 'string') {
    add(value);
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object') addLeaves(parsed);
    } catch {
      // not JSON: the string itself is the secret
    }
    return;
  }
  add(JSON.stringify(value));
  addLeaves(value);
}

/** Drops a secret from the registry (e.g. after a credential is deleted and no longer valid). */
export function forgetSecret(value: string): void {
  known.delete(value);
}

function add(s: string): void {
  if (!s) return;
  known.delete(s);
  known.add(s);
  if (known.size > MAX_KNOWN) known.delete(known.values().next().value as string);
}

function addLeaves(v: unknown): void {
  if (typeof v === 'string') {
    if (v.length >= MIN_SUBSTRING) add(v);
  } else if (Array.isArray(v)) {
    for (const x of v) addLeaves(x);
  } else if (v && typeof v === 'object') {
    for (const x of Object.values(v)) addLeaves(x);
  }
}

function scrubString(s: string): string {
  if (known.has(s)) return REDACTED;
  let out = s;
  for (const secret of known) {
    if (secret.length >= MIN_SUBSTRING && out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  return out;
}

function isPlainObject(v: object): boolean {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Returns a scrubbed copy of `value`; the input is not mutated. */
export function redact(value: unknown): unknown {
  return walk(value, new WeakSet());
}

function walk(v: unknown, seen: WeakSet<object>): unknown {
  if (typeof v === 'string') return scrubString(v);
  if (v === null || typeof v !== 'object') return v;
  if (seen.has(v)) return '[circular]';
  if (Array.isArray(v)) {
    seen.add(v);
    const out = v.map((x) => walk(x, seen));
    seen.delete(v);
    return out;
  }
  if (v instanceof Error) {
    return { name: v.name, message: scrubString(v.message) };
  }
  if (!isPlainObject(v)) return v; // Date, Buffer, Map, …: left as they are
  seen.add(v);
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    out[k] = SECRET_KEY_RE.test(k) && x !== null && x !== undefined ? REDACTED : walk(x, seen);
  }
  seen.delete(v);
  return out;
}
