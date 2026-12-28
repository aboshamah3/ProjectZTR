// A provider's key fields, from its manifest `auth.credentialSchema`, and the stored value built
// from what was typed. The same rules as the web app's Connect dialog (`apps/web/lib/ztr/
// credential-fields.ts`) and `secretLinkPost`, so a tool's `ctx.secret()` reads one shape
// whichever way the key came in.
import { ZtrError } from '@ztr/sdk';

export interface CredentialField {
  /** Lowercase snake case (`apiKey` becomes `api_key`), the key in a multi-field value. */
  name: string;
  label: string;
  required: boolean;
  secret: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const fieldName = (k: string) =>
  k
    .replace(/([A-Z])/g, '_$1')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/^[^a-z]+/, 'f')
    .slice(0, 40);

/** One field per string property; without a usable schema, one required "API key" field. */
export function credentialFields(raw: unknown): CredentialField[] {
  if (isObj(raw) && raw.type === 'object' && isObj(raw.properties)) {
    const req = Array.isArray(raw.required) ? new Set(raw.required.filter((r): r is string => typeof r === 'string')) : null;
    const out = Object.entries(raw.properties)
      .filter(([, v]) => isObj(v) && v.type === 'string')
      .map(([k, v]) => {
        const p = v as Record<string, unknown>;
        return {
          name: fieldName(k),
          label: typeof p.title === 'string' && p.title !== '' ? p.title : k,
          required: req ? req.has(k) : true,
          secret: p['x-secret'] !== false,
        };
      });
    if (out.length > 0) return out;
  }
  return [{ name: 'api_key', label: 'API key', required: true, secret: true }];
}

/** Non-secret `api_key` fields stored as readable metadata (`SECRET_LINK_META_FIELDS.api_key`). */
const META = new Set(['client_id', 'tenant_id']);

/**
 * `{ value, meta? }` for the broker from typed values: trimmed; one field is stored as a plain
 * string, several as an object in field order. `invalid_input` names every required field left empty
 * and every name that is not a field (so a caller sees what the provider asks for).
 */
export function credentialValue(
  fields: CredentialField[],
  typed: Record<string, string>,
): { value: string | Record<string, string>; meta?: Record<string, string> } {
  const known = new Set(fields.map((f) => f.name));
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(typed)) values[known.has(k) ? k : fieldName(k)] = v.trim();
  const unknown = Object.keys(values).filter((k) => !known.has(k));
  const missing = fields.filter((f) => f.required && !values[f.name]);
  if (unknown.length > 0 || missing.length > 0) {
    throw new ZtrError('invalid_input', missing.length > 0 ? `missing: ${missing.map((f) => f.label).join(', ')}` : `not a field of this key: ${unknown.join(', ')}`, {
      fields: fields.map((f) => ({ name: f.name, label: f.label, required: f.required })),
    });
  }
  const filled = fields.filter((f) => values[f.name]);
  const isMeta = (f: CredentialField) => !f.secret && META.has(f.name);
  const secret = filled.filter((f) => !isMeta(f));
  const meta = Object.fromEntries(filled.filter(isMeta).map((f) => [f.name, values[f.name]!]));
  const value = secret.length === 1 ? values[secret[0]!.name]! : Object.fromEntries(secret.map((f) => [f.name, values[f.name]!]));
  return Object.keys(meta).length > 0 ? { value, meta } : { value };
}
