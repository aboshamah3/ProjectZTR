// One-time secret links: an agent asks for a credential with `secrets.request_link`, the human
// opens `GET /s/:token` and types it into a server-rendered form, and the value goes straight
// into the credential broker. The agent never sees the value.
//
// The URL token is `<workspaceId>.<32 random bytes, base64url>`. The workspace prefix lets the
// public route open the right RLS scope; only the SHA-256 of the random bytes is stored. A link
// is valid for 15 minutes and is consumed by the first successful POST. The token is never
// logged, put in an event, a job payload or an error.
import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { BRAND, ZtrError, type ActionCtx } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';
import { connectVendor, underSavepoint, vendorConnections, vendorOfCredential } from '../tools/lifecycle.js';
import { putCredential, type CredentialKind } from './broker.js';
import { redact } from './redact.js';
import { AI_VENDORS, resolveAiChoice } from '@ztr/ai';
import { messagePage, secretLinkPage, type SecretLinkPageInput } from '../ingress/pages.js';

export const SECRET_LINK_TTL_MS = 15 * 60 * 1000;
export const SECRET_LINK_PATH = '/s';
const TOKEN_BYTES = 32;
const WS_RE = /^[A-Za-z0-9_-]{1,100}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const MAX_VALUE = 65_536;

export interface SecretLinkField {
  name: string;
  label: string;
  secret: boolean;
}

export interface SecretLinkSchema {
  label: string;
  fields: SecretLinkField[];
}

export type SecretLinkStatus = 'pending' | 'saved' | 'expired';

/**
 * Field names the server stores as readable metadata, per credential kind; every other field a
 * human types into a link is encrypted with the value, whatever `secret` flag the requester set
 * (that flag only masks the input). Kept to what core reads back: the AI key's provider and model
 * (`ai.status`, `workspaceModel`), and an OAuth client's id and tenant (`loadOAuthClient`).
 */
export const SECRET_LINK_META_FIELDS: Readonly<Record<CredentialKind, ReadonlySet<string>>> = {
  ai: new Set(['provider', 'model']),
  api_key: new Set(['client_id', 'tenant_id']),
  // The mail servers typed with a mailbox password bind it to them (`mailboxes.connect`).
  smtp_imap: new Set(['smtp_host', 'imap_host']),
};

function hashSecret(raw: Buffer): Buffer {
  return createHash('sha256').update(raw).digest();
}

/** Creates a link row and returns the URL token (shown once, never stored). */
export async function createSecretLink(
  tx: Tx,
  workspaceId: string,
  i: { credentialName: string; kind: CredentialKind; label: string; fields: SecretLinkField[]; createdBy: string; now: Date },
): Promise<{ id: string; token: string; expiresAt: Date }> {
  const raw = randomBytes(TOKEN_BYTES);
  const expiresAt = new Date(i.now.getTime() + SECRET_LINK_TTL_MS);
  const linkSchema: SecretLinkSchema = { label: i.label, fields: i.fields };
  const [row] = await tx
    .insert(schema.secretLink)
    .values({
      workspaceId,
      tokenHash: hashSecret(raw),
      credentialName: i.credentialName,
      kind: i.kind,
      schema: linkSchema,
      expiresAt,
      createdBy: i.createdBy,
    })
    .returning({ id: schema.secretLink.id });
  await emitEvent(tx, workspaceId, {
    type: 'secret_link.created',
    actor: i.createdBy,
    entityType: 'credential',
    entityId: i.credentialName,
    payload: { linkId: row!.id, name: i.credentialName, kind: i.kind, expiresAt: expiresAt.toISOString() },
  });
  return { id: row!.id, token: `${workspaceId}.${raw.toString('base64url')}`, expiresAt };
}

/** The status of the newest link for `credentialName`; `null` when there is none. */
export async function secretLinkStatus(tx: Tx, credentialName: string, now: Date): Promise<SecretLinkStatus | null> {
  const t = schema.secretLink;
  const [row] = await tx
    .select({ usedAt: t.usedAt, expiresAt: t.expiresAt })
    .from(t)
    .where(eq(t.credentialName, credentialName))
    .orderBy(desc(t.createdAt))
    .limit(1);
  if (!row) return null;
  if (row.usedAt) return 'saved';
  return row.expiresAt.getTime() <= now.getTime() ? 'expired' : 'pending';
}

function parseToken(token: string): { workspaceId: string; hash: Buffer } | null {
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const workspaceId = token.slice(0, dot);
  const secret = token.slice(dot + 1);
  if (!WS_RE.test(workspaceId) || !SECRET_RE.test(secret)) return null;
  const raw = Buffer.from(secret, 'base64url');
  if (raw.length !== TOKEN_BYTES) return null;
  return { workspaceId, hash: hashSecret(raw) };
}

type LinkRow = typeof schema.secretLink.$inferSelect;

async function findLink(tx: Tx, hash: Buffer): Promise<LinkRow | null> {
  const [row] = await tx.select().from(schema.secretLink).where(eq(schema.secretLink.tokenHash, hash)).limit(1);
  return row ?? null;
}

function schemaOf(row: LinkRow): SecretLinkSchema {
  const s = row.schema as Partial<SecretLinkSchema> | null;
  return { label: typeof s?.label === 'string' ? s.label : row.credentialName, fields: Array.isArray(s?.fields) ? s.fields : [] };
}

/**
 * The form's fields. For the AI key the provider is a dropdown of the providers with a fixed
 * address (one with an address of its own is set up in the web app or with `ai.configure`), and
 * the model may be left empty: the provider's default is used.
 */
function pageFields(row: LinkRow, s: SecretLinkSchema): SecretLinkPageInput['fields'] {
  if (row.kind !== 'ai') return s.fields;
  const fixed = AI_VENDORS.filter((v) => !v.asksBaseUrl);
  return s.fields.map((f) => {
    if (f.secret) return f;
    if (f.name === 'provider') return { ...f, label: 'Provider', options: fixed.map((v) => ({ value: v.id, label: v.name })) };
    if (f.name === 'model') {
      return {
        ...f,
        optional: true,
        suggestions: [...new Set(fixed.flatMap((v) => v.models))],
        hint: "Leave empty to use the provider's default model.",
      };
    }
    return f;
  });
}

/** An HTML answer for the ingress route to wrap with its security headers. */
export interface PageResult {
  status: number;
  body: string;
}

const notFound = (): PageResult => ({ status: 404, body: messagePage('Link not found', 'This link is not valid.') });
const gone = (): PageResult => ({
  status: 410,
  body: messagePage('Link no longer valid', 'This link has expired or was already used. Ask your assistant for a new one.'),
});

type Open = { workspaceId: string; row: LinkRow };

/** Resolves a token to its live link, or the page to answer with. */
async function openLink(db: Db, token: string, now: Date): Promise<Open | PageResult> {
  const parsed = parseToken(token);
  if (!parsed) return notFound();
  let row: LinkRow | null;
  try {
    row = await withWorkspace(db, parsed.workspaceId, (tx) => findLink(tx, parsed.hash));
  } catch {
    return notFound();
  }
  if (!row) return notFound();
  if (row.usedAt || row.expiresAt.getTime() <= now.getTime()) return gone();
  return { workspaceId: parsed.workspaceId, row };
}

/** `GET /s/:token`: the entry form. */
export async function secretLinkGet(db: Db, token: string, action: string, now: Date): Promise<PageResult> {
  const open = await openLink(db, token, now);
  if (!('row' in open)) return open;
  const s = schemaOf(open.row);
  return { status: 200, body: secretLinkPage({ action, title: s.label, fields: pageFields(open.row, s) }) };
}

const LINK_ACTOR = 'system:secret-link';

/** A new vendor key every check refused while the previous one works: nothing is saved. */
class KeptKey extends Error {
  constructor(readonly reason: string) {
    super('kept');
  }
}

/** The action context a saved vendor key connects its tools under (no person: a system principal). */
function linkCtx(tx: Tx, workspaceId: string, now: Date): ActionCtx {
  const refuse = async (): Promise<never> => {
    throw new ZtrError('unavailable', 'not available while connecting a saved key');
  };
  return {
    principal: { kind: 'system', id: LINK_ACTOR, workspaceId, role: null, permissions: new Set(), operator: false, via: 'job' },
    workspaceId,
    tx,
    now: () => now,
    emit: (type, payload) => emitEvent(tx, workspaceId, { type, actor: LINK_ACTOR, payload }),
    enqueue: refuse,
    run: refuse,
    secrets: { get: refuse },
    capability: refuse,
  };
}

/**
 * A vendor key (`vendor.<vendor>`) saved through a link: that vendor's provider is connected and
 * checked in every installed tool (`connectVendor`), in its own transaction after the key is
 * committed, so a failing check never loses the key. Returns how many tools run on it now; null
 * when that could not be done (logged without any value).
 */
async function connectSavedVendorKey(
  db: Db,
  workspaceId: string,
  vendor: string,
  now: Date,
  modules: ToolRuntime | (() => ToolRuntime),
): Promise<number | null> {
  try {
    const r = await withWorkspace(db, workspaceId, (tx) => connectVendor(linkCtx(tx, workspaceId, now), modules, vendor));
    return r.activated.length;
  } catch (err) {
    console.error(`[secret-link] connecting the ${vendor} key to its tools failed: ${String(redact((err as Error).message ?? 'unknown error'))}`);
    return null;
  }
}

/**
 * `POST /s/:token`: stores the credential, consumes the link, emits `credential.set` (name only).
 * A vendor key then connects that vendor's provider in every installed tool (`modules`: the tool
 * runtime, default from the environment).
 */
export async function secretLinkPost(
  db: Db,
  token: string,
  action: string,
  body: Record<string, unknown>,
  now: Date,
  opts: { modules?: ToolRuntime | (() => ToolRuntime) } = {},
): Promise<PageResult> {
  const open = await openLink(db, token, now);
  if (!('row' in open)) return open;
  const { workspaceId, row } = open;
  const s = schemaOf(row);

  const shown = pageFields(row, s);
  const again = (error: string): PageResult => {
    const plain = Object.fromEntries(
      s.fields.filter((x) => !x.secret && typeof body[x.name] === 'string').map((x) => [x.name, body[x.name] as string]),
    );
    return { status: 400, body: secretLinkPage({ action, title: s.label, fields: shown, values: plain, error }) };
  };
  const values: Record<string, string> = {};
  for (const f of shown) {
    const v = body[f.name];
    const empty = typeof v !== 'string' || v.trim() === '';
    if (empty && f.optional) continue;
    if (empty || v.length > MAX_VALUE) return again(`Please fill in "${f.label}".`);
    values[f.name] = v;
  }
  const metaNames = SECRET_LINK_META_FIELDS[row.kind] ?? new Set<string>();
  const isMeta = (f: SecretLinkField) => !f.secret && metaNames.has(f.name);
  const secretFields = s.fields.filter((f) => !isMeta(f));
  let meta: Record<string, string> = Object.fromEntries(s.fields.filter(isMeta).flatMap((f) => (values[f.name] !== undefined ? [[f.name, values[f.name]!]] : [])));
  if (row.kind === 'ai' && typeof meta.provider === 'string') {
    // The same resolution `ai.configure` does: the chosen provider becomes protocol, address and model.
    try {
      const c = resolveAiChoice({ provider: meta.provider.trim().toLowerCase(), model: meta.model });
      meta = { provider: c.provider, vendor: c.vendor.id, model: c.model, ...(c.baseUrl ? { baseUrl: c.baseUrl } : {}) };
    } catch (err) {
      return again(err instanceof ZtrError ? `${err.message.charAt(0).toUpperCase()}${err.message.slice(1)}.` : 'Please choose a provider.');
    }
  }
  const value: string | Record<string, string> =
    secretFields.length === 1
      ? values[secretFields[0]!.name]!
      : Object.fromEntries(secretFields.map((f) => [f.name, values[f.name]!]));

  const vendor = vendorOfCredential(row.credentialName);
  const modules = opts.modules ?? toolRuntimeFromEnv;
  let outcome: { activated: number | null } | 'gone';
  try {
    outcome = await withWorkspace(db, workspaceId, async (tx) => {
      const t = schema.secretLink;
      const claimed = await tx
        .update(t)
        .set({ usedAt: now })
        .where(and(eq(t.id, row.id), isNull(t.usedAt), gt(t.expiresAt, now)))
        .returning({ id: t.id });
      if (claimed.length === 0) return 'gone' as const;
      // A vendor key that works somewhere now: a new key that every check refuses does not
      // replace it (the same rule as credentials.set). Then the checks run in this transaction.
      const worked = vendor ? (await vendorConnections(tx, modules, vendor)).tools.some((x) => !x.ownKey && x.state === 'active') : false;
      await putCredential(tx, {
        name: row.credentialName,
        kind: row.kind,
        value,
        ...(Object.keys(meta).length > 0 ? { meta } : {}),
      });
      await emitEvent(tx, workspaceId, {
        type: 'credential.set',
        actor: `secret_link:${row.id}`,
        entityType: 'credential',
        entityId: row.credentialName,
        payload: { name: row.credentialName },
      });
      if (!vendor || !worked) return { activated: null };
      let r: Awaited<ReturnType<typeof connectVendor>>;
      try {
        r = await underSavepoint(tx, () => connectVendor(linkCtx(tx, workspaceId, now), modules, vendor));
      } catch (err) {
        // Checking could not be done: the key stays saved, as for a first key.
        console.error(`[secret-link] connecting the ${vendor} key to its tools failed: ${String(redact((err as Error).message ?? 'unknown error'))}`);
        return { activated: 0 };
      }
      const shared = r.tools.filter((x) => !x.ownKey);
      const refused = shared.find((x) => x.state === 'failed');
      // Throwing rolls everything back: the previous key, the connections and the unused link stay.
      if (refused && !shared.some((x) => x.state === 'active')) throw new KeptKey(refused.message ?? 'the check failed');
      return { activated: r.activated.length };
    });
  } catch (err) {
    if (err instanceof KeptKey) {
      return again(`The new key did not work: ${err.reason}. Your previous key is kept, so the tools that use it keep working.`);
    }
    throw err;
  }
  if (outcome === 'gone') return gone();
  let n = outcome.activated;
  if (vendor && n === null) n = await connectSavedVendorKey(db, workspaceId, vendor, now, modules);
  if (n !== null && n > 0) {
    return { status: 200, body: messagePage('Saved', `Saved. This key now works in ${n} ${n === 1 ? 'tool' : 'tools'}. You can return to your assistant.`) };
  }
  return { status: 200, body: messagePage('Saved', 'Saved. You can return to your assistant.') };
}

/** Throws `unavailable` when no public base URL is known for building link URLs. */
export function secretLinkUrl(baseUrl: string | undefined, token: string): string {
  if (!baseUrl) throw new ZtrError('unavailable', `${BRAND.envPrefix}BASE_URL is required to build secret links`);
  return `${baseUrl.replace(/\/+$/, '')}${SECRET_LINK_PATH}/${token}`;
}
