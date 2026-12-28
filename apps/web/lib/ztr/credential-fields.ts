// Schema-driven credential fields for in-app key entry (the Connect dialog and the Settings
// field). The stored value is built exactly as core's `secretLinkPost` builds it for the same
// fields, so every tool's `ctx.secret()` reads the same shape whichever path saved the key.

export type CredentialKind = 'api_key' | 'smtp_imap' | 'ai';

export interface CredentialField {
  /** Lowercase snake case (`apiKey` becomes `api_key`), the key in a multi-field value. */
  name: string;
  label: string;
  description?: string;
  required: boolean;
  /** Masked input. Every field is secret unless the schema says `"x-secret": false`. */
  secret: boolean;
}

/** A masked hint as `credentials.list` returns it. */
export type CredentialHint = string | Record<string, string> | null;

export const HINT_MASK = '••••••••';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `apiKey` becomes `api_key`: credential field names are lowercase snake case. */
const fieldName = (k: string) =>
  k
    .replace(/([A-Z])/g, '_$1')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/^[^a-z]+/, 'f')
    .slice(0, 40);

/**
 * The fields of a provider's `credentialSchema`: one per string property, honouring `title`,
 * `description` and `required` (no `required` list means every field is required) and
 * `"x-secret": false` for a field that is not a secret (shown in clear, e.g. a client id).
 * Without a usable schema: one required "API key" field.
 */
export function credentialFields(raw: unknown): CredentialField[] {
  if (isObj(raw) && raw.type === 'object' && isObj(raw.properties)) {
    const req = Array.isArray(raw.required) ? new Set(raw.required.filter((r): r is string => typeof r === 'string')) : null;
    const out = Object.entries(raw.properties)
      .filter(([, v]) => isObj(v) && v.type === 'string')
      .map(([k, v]) => {
        const p = v as Record<string, unknown>;
        const f: CredentialField = {
          name: fieldName(k),
          label: typeof p.title === 'string' && p.title !== '' ? p.title : k,
          required: req ? req.has(k) : true,
          secret: p['x-secret'] !== false,
        };
        if (typeof p.description === 'string' && p.description !== '') f.description = p.description;
        return f;
      });
    if (out.length > 0) return out;
  }
  return [{ name: 'api_key', label: 'API key', required: true, secret: true }];
}

/**
 * Field names core stores as readable metadata per credential kind (core
 * `SECRET_LINK_META_FIELDS`); kept in step so a non-secret field lands where it would from a link.
 */
const META_FIELDS: Record<CredentialKind, ReadonlySet<string>> = {
  ai: new Set(['provider', 'model']),
  api_key: new Set(['client_id', 'tenant_id']),
  smtp_imap: new Set(),
};

export type FieldValues = Record<string, string>;

/** The first required field left empty, or null when the form can be saved. */
export function missingField(fields: CredentialField[], values: FieldValues): CredentialField | null {
  return fields.find((f) => f.required && (values[f.name] ?? '').trim() === '') ?? null;
}

/**
 * `{ value, meta? }` for `credentials.set`, the same shape `secretLinkPost` stores: values trimmed;
 * a non-secret field named in `META_FIELDS` goes to `meta`; one remaining field is stored as a
 * plain string, several as an object in field order. Empty optional fields are left out.
 */
export function credentialPayload(
  kind: CredentialKind,
  fields: CredentialField[],
  values: FieldValues,
): { value: string | Record<string, string>; meta?: Record<string, string> } {
  const filled = fields.filter((f) => (values[f.name] ?? '').trim() !== '');
  const v = (f: CredentialField) => (values[f.name] ?? '').trim();
  const isMeta = (f: CredentialField) => !f.secret && META_FIELDS[kind].has(f.name);
  const secretFields = filled.filter((f) => !isMeta(f));
  const meta = Object.fromEntries(filled.filter(isMeta).map((f) => [f.name, v(f)]));
  const value = secretFields.length === 1 ? v(secretFields[0]!) : Object.fromEntries(secretFields.map((f) => [f.name, v(f)]));
  return Object.keys(meta).length > 0 ? { value, meta } : { value };
}

/** The masked text for one field of a saved credential: its hint, or all dots when there is none. */
export function hintFor(hint: CredentialHint | undefined, field?: string): string {
  if (typeof hint === 'string') return hint;
  if (hint && field && typeof hint[field] === 'string') return hint[field]!;
  return HINT_MASK;
}
