// Masked display hints for stored credentials. A hint shows only enough of a value for a person
// to recognise which key is saved (e.g. `sk_l••••••••9f2c`) and can never be turned back into the
// value: at most 8 characters of a 20+ character value, 4 of a 12-19 character one, none below.
// Hints are computed by the broker at store time and kept in `credential.hint`; they are display
// data, not secrets, so they are neither registered with nor passed through `redact`.

export const HINT_MASK = '••••••••';

export type CredentialHint = string | Record<string, string>;

/** The hint for one string: first 4 + last 4 at length >= 20, last 4 at 12-19, nothing below. */
export function maskHint(value: string): string {
  const v = value.trim();
  if (v.length >= 20) return `${v.slice(0, 4)}${HINT_MASK}${v.slice(-4)}`;
  if (v.length >= 12) return `${HINT_MASK}${v.slice(-4)}`;
  return HINT_MASK;
}

/**
 * The hint for a credential value: a string gives one hint; an object gives one hint per string
 * field (other fields are left out). `null` when an object has no string field.
 */
export function credentialHint(value: string | object): CredentialHint | null {
  if (typeof value === 'string') return maskHint(value);
  if (Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = maskHint(v);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Narrows a stored `hint` column value to the documented shape; anything else becomes `null`. */
export function readHint(raw: unknown): CredentialHint | null {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === 'string') out[k] = v;
    return out;
  }
  return null;
}
