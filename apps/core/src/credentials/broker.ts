// Credential broker: the only code that seals or opens `credential` rows. Values exist in
// plaintext only in memory between `putCredential`/`getCredential` and their caller; every
// plaintext that passes through is registered with `redact`, so it cannot leak into events or
// logs afterwards. `getCredential` is server-internal: no action returns a value.
import { asc, eq, sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { workspaceKey } from '../crypto/keys.js';
import { open, seal } from './crypto.js';
import { redact, rememberSecret } from './redact.js';
import { credentialHint, readHint, type CredentialHint } from './hint.js';

export type CredentialKind = 'api_key' | 'smtp_imap' | 'ai';
export type CredentialStatus = 'valid' | 'invalid' | 'unchecked';

/** Key generation of the derived credential key; bumped by a future rotation tool. */
export const CREDENTIAL_KEY_VERSION = 1;

export interface CredentialSummary {
  name: string;
  kind: CredentialKind;
  status: CredentialStatus;
  meta: unknown;
  /** Masked display hint (see `hint.ts`); `null` for rows stored before hints existed. */
  hint: CredentialHint | null;
  checkedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The workspace the transaction is scoped to (`withWorkspace` sets `app.workspace_id`). */
async function txWorkspace(tx: Tx): Promise<string> {
  const res = await tx.execute<{ ws: string | null }>(sql`select nullif(current_setting('app.workspace_id', true), '') as ws`);
  const ws = res.rows[0]?.ws;
  if (!ws) throw new ZtrError('unavailable', 'credential access needs a workspace transaction');
  return ws;
}

/** Seals and upserts `name`. A replaced value resets the status to `unchecked`. */
export async function putCredential(
  tx: Tx,
  i: { name: string; kind: CredentialKind; value: string | object; meta?: Record<string, unknown> | null },
): Promise<void> {
  const workspaceId = await txWorkspace(tx);
  const plaintext = typeof i.value === 'string' ? i.value : JSON.stringify(i.value);
  rememberSecret(i.value);
  const { ciphertext, nonce } = seal(workspaceKey('credential', workspaceId), plaintext);
  const values = {
    kind: i.kind,
    ciphertext,
    nonce,
    keyVersion: CREDENTIAL_KEY_VERSION,
    meta: i.meta ?? null,
    hint: credentialHint(i.value),
    status: 'unchecked' as const,
    checkedAt: null,
  };
  await tx
    .insert(schema.credential)
    .values({ workspaceId, name: i.name, ...values })
    .onConflictDoUpdate({
      target: [schema.credential.workspaceId, schema.credential.name],
      set: { ...values, updatedAt: new Date() },
    });
}

/** Decrypts `name` in the transaction's workspace; `null` when there is none. Server-internal only. */
export async function getCredential(tx: Tx, name: string): Promise<string | null> {
  const workspaceId = await txWorkspace(tx);
  const t = schema.credential;
  const [row] = await tx
    .select({ ciphertext: t.ciphertext, nonce: t.nonce })
    .from(t)
    .where(eq(t.name, name))
    .limit(1);
  if (!row) return null;
  let value: string;
  try {
    value = open(workspaceKey('credential', workspaceId), row.ciphertext, row.nonce);
  } catch {
    throw new ZtrError('unavailable', `credential "${name}" cannot be decrypted with the configured key`);
  }
  rememberSecret(value);
  return value;
}

/** Names, kinds, status, (redacted) metadata and the masked hint; never a value. */
export async function listCredentials(tx: Tx): Promise<CredentialSummary[]> {
  const t = schema.credential;
  const rows = await tx
    .select({
      name: t.name,
      kind: t.kind,
      status: t.status,
      meta: t.meta,
      hint: t.hint,
      checkedAt: t.checkedAt,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    })
    .from(t)
    .orderBy(asc(t.name));
  // The hint is not passed through `redact`: it is display data by construction, and its field
  // names (e.g. `api_key`) would match the secret-key rule and be blanked.
  return rows.map((r) => ({ ...r, meta: redact(r.meta ?? null), hint: readHint(r.hint) }));
}

export async function deleteCredential(tx: Tx, name: string): Promise<boolean> {
  const t = schema.credential;
  const gone = await tx.delete(t).where(eq(t.name, name)).returning({ id: t.id });
  return gone.length > 0;
}

/**
 * Broker-backed secret lookup in the shape `ExecuteDeps.secrets` expects (`ctx.secrets.get`).
 * RLS scopes the read to the transaction's workspace.
 */
export const brokerSecrets = (tx: Tx, _workspaceId: string, name: string): Promise<string | null> =>
  getCredential(tx, name);

/**
 * A webhook endpoint secret backed by credential `name`, for
 * `webhooks.registerEndpoint({ slug, verify, secret: credentialSecret('…') })`.
 */
export function credentialSecret(name: string): (tx: Tx, workspaceId: string) => Promise<string | null> {
  return (tx) => getCredential(tx, name);
}
