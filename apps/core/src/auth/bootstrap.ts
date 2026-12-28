// First-run bootstrap: system status, the one-time setup token and the instance claim.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError } from '@ztr/sdk';
import { schema, type Db } from '@ztr/db';
import type { Env } from '../env.js';
import type { Auth } from './auth.config.js';

export interface BootstrapDeps {
  env: Pick<Env, 'ZTR_DATA_DIR'>;
  db: Db;
  auth: Auth;
  /** Defaults to the system clock. */
  clock?: { now(): Date };
}

/** File in `ZTR_DATA_DIR` holding the sha256 (hex) of the setup token and its expiry; never the token. */
export const SETUP_TOKEN_FILE = 'setup-token';

/** How long a setup token works. */
export const SETUP_TOKEN_HOURS = 24;

/** `userId`: the account a password reset link is for; a setup token has none. */
const storedToken = z.object({ hash: z.string().regex(/^[0-9a-f]{64}$/), expiresAt: z.iso.datetime(), userId: z.string().min(1).optional() });
type StoredToken = z.infer<typeof storedToken>;

/** The files in `ZTR_DATA_DIR` that hold a one-time token's hash (`password-reset.ts` has the second). */
type TokenFile = typeof SETUP_TOKEN_FILE | 'reset-token';

/** Serialises claims across connections (any constant; scoped to the transaction). */
const CLAIM_LOCK_KEY = 0x67746d01;

const tokenPath = (deps: BootstrapDeps, file: TokenFile): string => join(deps.env.ZTR_DATA_DIR, file);
const nowOf = (deps: BootstrapDeps): number => (deps.clock?.now() ?? new Date()).getTime();
const sha256 = (v: string): Buffer => createHash('sha256').update(v, 'utf8').digest();

let cachedVersion: string | undefined;
/** The version of ZTR that runs (apps/core/package.json). */
export async function coreVersion(): Promise<string> {
  if (cachedVersion === undefined) {
    // src/auth/ and dist/auth/ are both two levels below the package root.
    const raw = await readFile(new URL('../../package.json', import.meta.url), 'utf8');
    cachedVersion = String((JSON.parse(raw) as { version?: unknown }).version ?? '0.0.0');
  }
  return cachedVersion;
}

/** "Claimed" means an owner membership exists, not merely any user row. */
async function hasUser(db: Pick<Db, 'select'>): Promise<boolean> {
  const rows = await db.select({ id: schema.member.id }).from(schema.member).where(eq(schema.member.role, 'owner')).limit(1);
  return rows.length > 0;
}

/** `GET /api/v1/system/status` (public). */
export async function getSystemStatus(deps: Pick<BootstrapDeps, 'db'>): Promise<{ initialized: boolean; version: string }> {
  return { initialized: await hasUser(deps.db), version: await coreVersion() };
}

/**
 * Makes a fresh random setup token, valid for 24 hours, and stores its hash and expiry in
 * `ZTR_DATA_DIR/setup-token` (mode 0600). It replaces any earlier one. Returns null when the instance is
 * already claimed. The caller shows the token once (`ztr setup-link`); it is never logged.
 */
export async function createSetupToken(deps: BootstrapDeps): Promise<{ token: string; expiresAt: Date } | null> {
  if (await hasUser(deps.db)) return null;
  return await writeOneTimeToken(deps, SETUP_TOKEN_FILE, SETUP_TOKEN_HOURS);
}

/** Makes a random token and stores its hash, expiry and account in `file`, in place of any earlier one. */
export async function writeOneTimeToken(
  deps: BootstrapDeps,
  file: TokenFile,
  hours: number,
  userId?: string,
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(nowOf(deps) + hours * 3_600_000);
  const stored: StoredToken = { hash: sha256(token).toString('hex'), expiresAt: expiresAt.toISOString(), ...(userId ? { userId } : {}) };
  await mkdir(deps.env.ZTR_DATA_DIR, { recursive: true });
  // The CLI writes while core may read: written beside it and renamed, the file is never half there.
  const path = tokenPath(deps, file);
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(stored)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return { token, expiresAt };
}

/** What is stored for the token in `file`; null when it is wrong, expired, replaced or used. */
export async function matchOneTimeToken(deps: BootstrapDeps, file: TokenFile, presented: string): Promise<{ userId?: string | undefined } | null> {
  let stored: StoredToken;
  try {
    stored = storedToken.parse(JSON.parse(await readFile(tokenPath(deps, file), 'utf8')));
  } catch {
    return null;
  }
  const matches = timingSafeEqual(Buffer.from(stored.hash, 'hex'), sha256(presented));
  return matches && nowOf(deps) < Date.parse(stored.expiresAt) ? { userId: stored.userId } : null;
}

export async function removeOneTimeToken(deps: BootstrapDeps, file: TokenFile): Promise<void> {
  await rm(tokenPath(deps, file), { force: true });
}

const setupTokenMatches = async (deps: BootstrapDeps, presented: string): Promise<boolean> =>
  (await matchOneTimeToken(deps, SETUP_TOKEN_FILE, presented)) !== null;

const claimInput = z.object({
  setupToken: z.string().min(1).max(512),
  email: z.email().max(254),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(1).max(200),
  workspaceName: z.string().trim().min(1).max(200),
});
export type ClaimInput = z.input<typeof claimInput>;

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `${base || 'workspace'}-${randomBytes(3).toString('hex')}`;
}

/**
 * `POST /api/v1/system/claim`. Works once: in one transaction it creates the owner user
 * (with a credential account), the organization, the owner membership and the
 * `workspace_settings` row, then deletes the token file. Already claimed → 409 `conflict`;
 * a wrong, expired or missing token → 403 `forbidden`. The default pipeline is not created here
 * (`ensureDefaultPipeline`).
 */
export async function claimInstance(
  deps: BootstrapDeps,
  input: ClaimInput,
): Promise<{ userId: string; workspaceId: string }> {
  const parsed = claimInput.safeParse(input);
  if (!parsed.success) {
    // Never echo the input: it carries the setup token and the password.
    const fields = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? '?')))];
    throw new ZtrError('invalid_input', 'Invalid claim', { fields });
  }
  const { setupToken, email, password, name, workspaceName } = parsed.data;
  if (await hasUser(deps.db)) throw new ZtrError('conflict', 'Instance already claimed');
  // Before the hash, which is slow on purpose: without the token nobody can make core compute it.
  // Checked again under the claim lock below.
  if (!(await setupTokenMatches(deps, setupToken))) throw new ZtrError('forbidden', 'Invalid setup token');

  const ctx = await deps.auth.$context;
  const passwordHash = await ctx.password.hash(password);
  const newId = (model: string): string => {
    const id = ctx.generateId({ model });
    return typeof id === 'string' && id.length > 0 ? id : randomUUID();
  };
  const userId = newId('user');
  const workspaceId = newId('organization');
  const now = new Date();

  await deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${CLAIM_LOCK_KEY})`);
    if (await hasUser(tx)) throw new ZtrError('conflict', 'Instance already claimed');
    if (!(await setupTokenMatches(deps, setupToken))) throw new ZtrError('forbidden', 'Invalid setup token');

    await tx.insert(schema.user).values({
      id: userId,
      name,
      email: email.toLowerCase(),
      emailVerified: false,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(schema.account).values({
      id: newId('account'),
      accountId: userId,
      providerId: 'credential',
      userId,
      password: passwordHash,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(schema.organization).values({
      id: workspaceId,
      name: workspaceName,
      slug: slugify(workspaceName),
      createdAt: now,
    });
    await tx.insert(schema.member).values({
      id: newId('member'),
      organizationId: workspaceId,
      userId,
      role: 'owner',
      createdAt: now,
    });
    // workspace_settings is under forced RLS: scope this transaction to the new workspace.
    await tx.execute(sql`select set_config('app.workspace_id', ${workspaceId}, true)`);
    await tx.insert(schema.workspaceSettings).values({ workspaceId });
  });

  await removeOneTimeToken(deps, SETUP_TOKEN_FILE);
  return { userId, workspaceId };
}

/**
 * Creates the owner's operator API key for `workspaceId` (metadata `operator: true`,
 * `role` from the user's membership). Only the workspace owner may hold one. The key is
 * returned once and never logged.
 */
export async function createOperatorKey(
  deps: BootstrapDeps,
  workspaceId: string,
  userId: string,
  name: string,
): Promise<{ key: string }> {
  const [row] = await deps.db
    .select({ role: schema.member.role })
    .from(schema.member)
    .where(and(eq(schema.member.userId, userId), eq(schema.member.organizationId, workspaceId)))
    .limit(1);
  if (!row || row.role !== 'owner') throw new ZtrError('forbidden', 'Only the workspace owner may create an operator key');
  const created = await deps.auth.api.createApiKey({
    body: {
      configId: 'workspace',
      organizationId: workspaceId,
      userId,
      name,
      metadata: { operator: true, role: 'owner' },
    },
  });
  return { key: created.key };
}
