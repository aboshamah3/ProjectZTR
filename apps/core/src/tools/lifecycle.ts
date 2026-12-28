// Tool lifecycle: install, configure, check, pause/resume, upgrade, uninstall, status, list.
// Every mutating step takes a per-tool transaction-level advisory lock on the action's
// workspace transaction, so concurrent calls for one tool (in any workspace) run one at a time.
// Schema work runs on a separate ztr_owner transaction. An install wraps the workspace-side writes in it: a
// failure anywhere before the owner commit rolls back the schema, the `tool_install` row and (when this call
// extracted them) the files. An update saves its tables first and has a marker on disk until all of it is done.
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { and, asc, eq, inArray, ne, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DEFAULT_TOOL_CATEGORY, ListPrice, TOOL_CATEGORY_IDS, ZtrError, computeState, isIncompatible, moduleMembers, moduleOf, needsKeyError, probeIsFree, probeMaxMicros, providerVendor, recommendedProviderId, type ActionCtx, type ManifestV1, type ToolDef, type ProviderCtx } from '@ztr/sdk';
import { TOOL_CONNECTION_STATES, schema, type Db, type ToolConnectionState, type Tx } from '@ztr/db';
import { deleteCredential, getCredential } from '../credentials/broker.js';
import { redact } from '../credentials/redact.js';
import { updatesAtOnce } from '../registry/approval.js';
import { afterCommit, afterRollback } from '../registry/execute.js';
import { aiCredentialRow } from '../ai/service.js';
import { billingOf, type Billing } from '../usage/billing.js';
import { recordUsage } from '../usage/ledger.js';
import { reserve, settle } from '../usage/reserve.js';
import {
  FILES_MISSING,
  NEEDS_UPGRADE,
  authorityOf,
  fetchTool,
  isFilesMissing,
  importToolEntry,
  loadIndex,
  newAuthority,
  packageOf,
  permissionWords,
  toolDir,
  pickVersion,
  readInstalledManifest,
  dropReplaced,
  removeToolFiles,
  restoreReplaced,
  settleFetched,
  undoFetched,
  type Fetched,
  type ToolRuntime,
} from './install.js';
import { listAge } from './live-list.js';
import { openUpdateMarkers, removeUpdateMarker, writeUpdateMarker, type UpdateMarker } from './update-marker.js';
import { assertInstallable, compareVersions, newestForCore, type IndexTool } from './registry-index.js';
import { coreApiSatisfied } from './core-api.js';
import { publicEgressFetch } from './egress.js';
import { BUILTIN_MANIFESTS, assertNotBuiltin, isBuiltinTool } from './builtin.js';
import { assertSchemaConforms, toolSchemaName, runToolMigrations, schemaTables } from './migrate.js';
import { assertEmailUninstallable } from '../email/tool.js';
import { acknowledgeRisk, riskAckMissing, riskAckReason, riskAckRequiredError } from './risk.js';

const CHECK_TIMEOUT_MS = 15_000;

/** Consecutive failed scheduled checks before the health job pauses a connection (re-exported by health.ts). */
export const HEALTH_PAUSE_AFTER = 3;

/** Reason (and last error) of a tool whose update a stopped server left open and core could not finish by itself. */
export const UPDATE_STOPPED = 'The update stopped halfway. Press Update again.';

/** Shape of `tool_install.settings` (jsonb). Holds no secret: the credential is referenced by name. */
export const InstallSettings = z.object({
  values: z.unknown().nullable().default(null),
  credentialName: z.string().nullable().default(null),
  lastCheck: z.enum(['ok', 'failed', 'never']).default('never'),
  lastMessage: z.string().nullable().default(null),
  pausedByUser: z.boolean().default(false),
  /** Consecutive failed scheduled health checks (reset by a passing check). */
  failedChecks: z.number().int().min(0).default(0),
  /** Paused by the health job (not a person): the job re-checks it and reactivates it on success. */
  pausedByHealth: z.boolean().default(false),
  /** An update asks for more than a person allowed: the tool waits for them. */
  reapproval: z.boolean().default(false),
  /** While it waits: what they allowed last. Null or absent: not known, so everything counts as new. */
  allowed: z.object({ effects: z.array(z.string()), hosts: z.array(z.string()) }).nullable().optional(),
  /** Set by the loader when the installed files cannot load in this core (`tool_incompatible`). */
  incompatible: z.boolean().default(false),
  /**
   * Set by the loader when the installed files failed to load (not `tool_incompatible`): the
   * reason. The tool is paused as a whole, whatever its connections say, until a person's check
   * passes (`tools.check`, or a connect whose check runs) or `tools.upgrade` reinstalls it. A check
   * does not clear `UPDATE_STOPPED`; a connect does.
   */
  loadFailed: z.string().optional(),
  /**
   * While the state is `needs_key`: the provider waiting for a key and its sign-up page, so the
   * executor's `needs_key` refusal can name them without reading the manifest. Null otherwise.
   */
  needsKey: z
    .object({ providerId: z.string().nullable(), signupUrl: z.string().nullable(), credentialName: z.string().nullable().optional() })
    .nullable()
    .default(null),
  /**
   * A person removed the last connected provider (`disconnectProvider`): the startup reconcile
   * does not connect the recommended provider again. Cleared by the next connect.
   */
  disconnected: z.boolean().optional(),
});
export type InstallSettings = z.infer<typeof InstallSettings>;

type InstallRow = typeof schema.toolInstall.$inferSelect;

/** One manifest provider as the setup surfaces show it (`tools.list`, `tools.status`, `system.describe`). */
export const ProviderView = z.object({
  id: z.string(),
  name: z.string(),
  mode: z.enum(['code', 'api', 'sidecar']),
  needsKey: z.boolean(),
  /** JSON Schema of the provider's key (manifest `auth.credentialSchema`), when it declares one. */
  credentialSchema: z.record(z.string(), z.unknown()).nullable(),
  /** True for the tool's `recommendedProviderId` (also for a tool's only provider). */
  recommended: z.boolean(),
  recommendedReason: z.string().nullable(),
  /** The vendor's https sign-up page ("Get a key"). */
  signupUrl: z.string().nullable(),
  /** The vendor (manifest `vendor`, else the provider id): its key is saved once as `vendor.<vendor>`. */
  vendor: z.string(),
  /** A deeper https page where the vendor hands out API keys (manifest `keyUrl`); null when not declared. */
  keyUrl: z.string().nullable().default(null),
  /** One plain line on what this provider is best for (manifest `bestFor`). */
  bestFor: z.string().nullable().default(null),
  /** One plain line on what it costs (manifest `priceNote`). */
  priceNote: z.string().nullable().default(null),
  /** The provider's own risk (manifest `risk`): `high` needs a person's `tools.acknowledge_risk` first. */
  risk: z.enum(['low', 'medium', 'high']).nullable().default(null),
  /** The setting that holds this provider's own base URL (manifest `baseUrlSetting`), when it has one. */
  baseUrlSetting: z.string().nullable().default(null),
  /** The provider's logo: a same-origin `/api/v1/tools/...` URL or an inline `data:` URL; null without one (show a letter tile). */
  logo: z.string().nullable().default(null),
  /** The vendor's plain name on a Settings → Tools card (manifest `shortName`); null: derive it from `name`. */
  shortName: z.string().nullable().default(null),
  /** One plain line on the card, verb first (manifest `tagline`). */
  tagline: z.string().nullable().default(null),
  /** The vendor's public entry price (manifest `listPrice`); null: link to the vendor instead. */
  listPrice: ListPrice.nullable().default(null),
});
export type ProviderView = z.infer<typeof ProviderView>;

/**
 * The URL core serves an installed tool's logo file at (`mountToolLogos`): same origin, signed-in
 * callers only. `path` is the manifest's `logos/<name>.svg|png`.
 */
export function installedLogoUrl(id: string, version: string, path: string | undefined): string | null {
  return path === undefined ? null : `/api/v1/tools/${encodeURIComponent(id)}/${encodeURIComponent(version)}/${path}`;
}

/**
 * The providers of a manifest (none without one), with `recommended` set from `recommendedProviderId`.
 * `version` is the installed version whose files serve the logos; without it logos are null.
 */
export function providerViews(m: ManifestV1 | null, version?: string): ProviderView[] {
  if (!m) return [];
  const rec = recommendedProviderId(m);
  return m.providers.map((p) => ({
    id: p.id,
    name: p.name,
    mode: p.mode,
    needsKey: p.auth?.type === 'api_key',
    credentialSchema: p.auth?.credentialSchema ?? null,
    recommended: p.id === rec,
    recommendedReason: p.recommendedReason ?? null,
    signupUrl: p.signupUrl ?? null,
    vendor: providerVendor(p),
    keyUrl: p.keyUrl ?? null,
    bestFor: p.bestFor ?? null,
    priceNote: p.priceNote ?? null,
    risk: p.risk ?? null,
    baseUrlSetting: p.baseUrlSetting ?? null,
    logo: version === undefined ? null : installedLogoUrl(m.id, version, p.logo),
    shortName: p.shortName ?? null,
    tagline: p.tagline ?? null,
    listPrice: p.listPrice ?? null,
  }));
}

/** From the manifest when there is one, else from the registry index entry; null when neither says. */
export function recommendedOf(m: ManifestV1 | null, indexed?: { recommendedProviderId?: string | undefined }): string | null {
  return m ? recommendedProviderId(m) : (indexed?.recommendedProviderId ?? null);
}

/** One connected provider of an installed tool, as `tools.status` and `tools.list` show it. */
export const ConnectionView = z.object({
  providerId: z.string(),
  state: z.enum(TOOL_CONNECTION_STATES),
  /** Why it is not active (a failed check's message, "API key required", ...); null when active. */
  message: z.string().nullable(),
  /** When its check last ran. */
  checkedAt: z.date().nullable(),
  /** The tool's default provider (`providerId`): used first. */
  default: z.boolean(),
  /** `tools.status` only: this connection's own saved settings, without anything secret-looking. */
  settings: z.record(z.string(), z.unknown()).nullable().optional(),
});
export type ConnectionView = z.infer<typeof ConnectionView>;

export const ToolStatusView = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string().nullable(),
  schemaVersion: z.number().int().nullable(),
  state: z.enum(['available', 'installed', 'needs_key', 'active', 'paused']),
  reason: z.string(),
  providerId: z.string().nullable(),
  mode: z.enum(['code', 'api']).nullable(),
  credentialName: z.string().nullable(),
  healthCheckedAt: z.date().nullable(),
  lastError: z.string().nullable(),
  /** The provider the setup offers first; null only when neither the manifest nor the index names one. */
  recommendedProviderId: z.string().nullable(),
  providers: z.array(ProviderView),
  /** Every connected provider: the default first, then the others in the order they were connected. */
  connections: z.array(ConnectionView),
  /** `tools.status` only: the saved settings without anything secret-looking, to start the settings form from. */
  settings: z.record(z.string(), z.unknown()).nullable().optional(),
  /** While an update waits for new permissions: what is new, one plain phrase each. Null when nothing waits. */
  newPermissions: z.array(z.string()).nullable().optional(),
  /** `tools.install` and `tools.upgrade` only: a tool of the same module that could not be installed with it, and what to do. */
  note: z.string().optional(),
});
export type ToolStatusView = z.infer<typeof ToolStatusView>;

/** One provider of a tool as the Settings → Tools directory shows it (`brandingOf`). */
export const Brand = z.object({
  providerId: z.string(),
  name: z.string(),
  logo: z.string().nullable(),
  /** The vendor (manifest `vendor`, else the provider id); null only from an index that predates it. */
  vendor: z.string().nullable().default(null),
  needsKey: z.boolean().nullable().default(null),
  shortName: z.string().nullable().default(null),
  tagline: z.string().nullable().default(null),
  listPrice: ListPrice.nullable().default(null),
  signupUrl: z.string().nullable().default(null),
  /** Our pick's reason (manifest `recommendedReason`); null: not a pick. */
  recommendedReason: z.string().nullable().default(null),
});
export type Brand = z.infer<typeof Brand>;

export const ToolListItem = z.object({
  id: z.string(),
  name: z.string(),
  /** The module this tool is part of: it is installed and removed with it. Absent: a module of its own. */
  partOf: z.string().optional(),
  summary: z.string(),
  kind: z.enum(['embedded', 'connector', 'hybrid']),
  provides: z.array(z.string()),
  state: ToolStatusView.shape.state,
  reason: z.string(),
  version: z.string().nullable(),
  latestVersion: z.string().nullable(),
  recommendedProviderId: z.string().nullable(),
  providers: z.array(ProviderView),
  /** Every connected provider of an installed tool (empty otherwise), as in `tools.status`. */
  connections: z.array(ConnectionView),
  /** JSON Schema of the tool settings (manifest `settings.$ref`, resolved), for installed tools. */
  settingsSchema: z.record(z.string(), z.unknown()).nullable(),
  status: z.enum(['published', 'planned']),
  /** `core` for tools built into the core, `registry` for everything installed from the registry. */
  source: z.enum(['core', 'registry']),
  /** The Settings → Tools group (manifest `category`, else the index's), `automate` when neither names one. */
  category: z.enum(TOOL_CATEGORY_IDS),
  /** The tool's icon (installed file URL, else the index's inline `data:` URL); null: a letter tile. */
  logo: z.string().nullable(),
  /**
   * Every provider as a Settings → Tools card shows it, also before install (from the index): name,
   * logo, vendor (one card and one key per vendor), short name, one-line tagline and entry price.
   */
  brands: z.array(Brand),
  /** As in `tools.status`. */
  newPermissions: ToolStatusView.shape.newPermissions,
});
export type ToolListItem = z.infer<typeof ToolListItem>;

function settingsOf(row: InstallRow): InstallSettings {
  return InstallSettings.parse(row.settings ?? {});
}

const newPermissionsOf = (s: InstallSettings, manifest: ManifestV1): string[] | null =>
  s.reapproval ? permissionWords(newAuthority(s.allowed ?? null, manifest)) : null;

/** The answer to an assistant that tries to allow them, and to whoever would run the new version before that. */
export function newPermissionsError(s: InstallSettings, manifest: ManifestV1): ZtrError {
  return new ZtrError('conflict', `${manifest.name} was updated and asks for new permissions. A person allows them in the web app: Settings, Tools & integrations, Connect.`, {
    reason: 'new_permissions',
    newPermissions: newPermissionsOf(s, manifest),
  });
}

/**
 * Removing a waiting module takes its pause along, and an install afterwards brings the same version without one. So
 * only who may allow the permissions may remove it. Files that cannot be read change nothing about that.
 */
async function assertMayRemoveWaiting(ctx: ActionCtx, rt: ToolRuntime, row: InstallRow): Promise<void> {
  const s = settingsOf(row);
  if (!s.reapproval || updatesAtOnce(ctx.principal, false)) return;
  const manifest = await readInstalledManifest(toolDir(rt, row.toolId, row.version)).catch(() => null);
  throw new ZtrError(
    'conflict',
    `${manifest?.name ?? row.toolId} was updated and asks for new permissions. A person allows them or removes the module in the web app: Settings, Tools & integrations.`,
    { reason: 'new_permissions', newPermissions: manifest && newPermissionsOf(s, manifest) },
  );
}

/** Refuses a yes that leaves out something the module asks for now: the person has not seen it. */
function assertAllNamed(allowed: readonly string[], s: InstallSettings, manifest: ManifestV1): void {
  const newPermissions = newPermissionsOf(s, manifest) ?? [];
  if (newPermissions.every((p) => allowed.includes(p))) return;
  throw new ZtrError('conflict', `${manifest.name} now asks for other permissions than the ones you saw. Read them again, then press Connect.`, {
    reason: 'new_permissions',
    newPermissions,
  });
}

export async function lockTool(tx: Tx, id: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`ztr.tool:${id}`}, 0))`);
}

/**
 * The locks of a whole module, always in the same order (the module, then its parts), so that two calls never each
 * hold one that the other waits for. Whoever may need a second one takes all of them first.
 */
export async function lockModule(tx: Tx, id: string): Promise<void> {
  for (const member of moduleMembers(id)) await lockTool(tx, member);
}

/** An update that has begun and still has files, a marker or the running code to take care of. */
interface RunningUpdate {
  tx: Tx;
  closed: Promise<void>;
  /** Another update stopped waiting for this one: the marker and the files in place are that one's now. */
  overtaken: boolean;
}

/** The running updates of this process, by data folder and tool. */
const runningUpdates = new Map<string, RunningUpdate>();
const updateKey = (rt: ToolRuntime, id: string): string => `${resolve(rt.env.ZTR_DATA_DIR)}\0${id}`;
/** Swapping code takes milliseconds; an update whose connection was lost during the commit never says that it ended. */
const SWAP_WAIT_MS = 5_000;

/**
 * `lockTool` for a call that changes the files or the running code. The lock goes with the commit, but an update
 * swaps its code and closes its marker only after that: this waits for it.
 */
async function lockToolFiles(tx: Tx, rt: ToolRuntime, id: string): Promise<void> {
  await lockTool(tx, id);
  const key = updateKey(rt, id);
  const running = runningUpdates.get(key);
  if (!running || running.tx === tx) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([running.closed, new Promise<void>((r) => (timer = setTimeout(r, SWAP_WAIT_MS)))]);
  clearTimeout(timer);
  if (runningUpdates.get(key) !== running) return;
  running.overtaken = true;
  runningUpdates.delete(key);
}

/**
 * `lockTool` for a job that has another turn: false while another call holds the tool. A job that took
 * only the row lock would block the call that saves the tool, or the two would stop each other.
 */
export async function tryLockTool(tx: Tx, id: string): Promise<boolean> {
  const r = await tx.execute<{ got: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${`ztr.tool:${id}`}, 0)) as got`);
  return r.rows[0]?.got === true;
}

async function getRow(tx: Tx, id: string): Promise<InstallRow | undefined> {
  const t = schema.toolInstall;
  const [row] = await tx.select().from(t).where(eq(t.toolId, id)).limit(1);
  return row;
}

async function requireRow(tx: Tx, id: string): Promise<InstallRow> {
  const row = await getRow(tx, id);
  if (!row) throw new ZtrError('not_found', `tool "${id}" is not installed`);
  return row;
}

async function credentialExists(tx: Tx, name: string): Promise<boolean> {
  const t = schema.credential;
  const [row] = await tx.select({ id: t.id }).from(t).where(eq(t.name, name)).limit(1);
  return row !== undefined;
}

type ProviderDecl = ManifestV1['providers'][number];

/**
 * The credential a provider of `toolId` reads its key from, given the name saved on its
 * connection: the tool's own key (`tool.<id>.<provider>`) when it exists, else the vendor's key
 * (`vendor.<vendor>`); null when neither is saved. A saved name that is neither (never written by
 * the setup surfaces) is checked as it is.
 */
export async function resolveProviderCredential(
  tx: Tx,
  toolId: string,
  provider: Pick<ProviderDecl, 'id' | 'vendor'>,
  name: string | null,
): Promise<string | null> {
  if (!name) return null;
  const derived = toolCredentialName(toolId, provider.id);
  const vendorName = vendorCredentialName(providerVendor(provider));
  if (name !== derived && name !== vendorName) return (await credentialExists(tx, name)) ? name : null;
  if (await credentialExists(tx, derived)) return derived;
  if (await credentialExists(tx, vendorName)) return vendorName;
  return null;
}

/** Whether the key of a connection is saved (`resolveProviderCredential`; without a provider, the name as it is). */
async function hasCredential(tx: Tx, toolId: string, provider: Pick<ProviderDecl, 'id' | 'vendor'> | undefined, name: string | null): Promise<boolean> {
  if (!name) return false;
  if (!provider) return credentialExists(tx, name);
  return (await resolveProviderCredential(tx, toolId, provider, name)) !== null;
}

const needsKey = (p: ManifestV1['providers'][number] | undefined): boolean => p?.auth?.type === 'api_key';

/** A provider that runs on the workspace's AI key (`requires: ['ai']`, e.g. personalization). */
export const requiresAi = (p: ManifestV1['providers'][number] | undefined): boolean => p?.requires?.includes('ai') ?? false;

/** Whether the workspace's AI key is configured (`ai.status.configured`). */
async function aiConfigured(tx: Tx): Promise<boolean> {
  return !!(await aiCredentialRow(tx))?.meta;
}

/** Why files that do not fit this core are paused. A check since then may have put its own message there: that is not why. */
const incompatibleReason = (s: InstallSettings): string => (s.lastMessage !== null && isIncompatible(s.lastMessage) ? s.lastMessage : NEEDS_UPGRADE);

/** `computeState` over the stored row, its manifest and the credential; re-approval overrides. */
async function deriveState(
  tx: Tx,
  row: { providerId: string | null; mode: 'code' | 'api' },
  s: InstallSettings,
  manifest: ManifestV1,
): Promise<{ state: ToolStatusView['state']; reason: string }> {
  if (s.incompatible) return { state: 'paused', reason: incompatibleReason(s) };
  if (s.loadFailed) return { state: 'paused', reason: s.loadFailed };
  if (s.reapproval) return { state: 'paused', reason: 're-approval required' };
  const provider = manifest.providers.find((p) => p.id === row.providerId);
  // A `risk: high` provider stays paused until a person acknowledges it (e.g. after an upgrade
  // raised its risk); `tools.configure` refuses to choose it before that.
  if (provider && (await riskAckMissing(tx, manifest, provider.id))) return { state: 'paused', reason: riskAckReason(provider.id) };
  // A provider without a key of its own that runs on the AI key waits for that key like any other.
  if (requiresAi(provider) && !(await aiConfigured(tx))) return { state: 'needs_key', reason: 'AI key required' };
  return computeState({
    installed: true,
    mode: provider ? row.mode : null,
    authRequired: needsKey(provider),
    hasCredential: await hasCredential(tx, manifest.id, provider, s.credentialName),
    lastCheck: s.lastCheck,
    pausedByUser: s.pausedByUser,
    ...(s.lastMessage !== null ? { lastMessage: s.lastMessage } : {}),
  });
}

/**
 * The provider a `needs_key` tool waits for: the chosen one, else the recommended one (never a
 * different provider that happens to need no key), its sign-up page and the key name to save.
 */
export function needsKeyTarget(
  manifest: ManifestV1,
  providerId: string | null,
): { providerId: string | null; signupUrl: string | null; credentialName: string | null } {
  const id = providerId ?? recommendedProviderId(manifest);
  const p = manifest.providers.find((x) => x.id === id);
  // The key to save is the vendor's (`vendor.<vendor>`): one key for that vendor in every tool.
  return { providerId: id ?? null, signupUrl: p?.signupUrl ?? null, credentialName: p ? vendorCredentialName(providerVendor(p)) : null };
}

/** The `needs_key` error for a tool (message and details name the provider and `signupUrl`). */
export function toolNeedsKey(toolId: string, manifest: ManifestV1, providerId: string | null, reason?: string): ZtrError {
  return needsKeyError({ toolId, ...needsKeyTarget(manifest, providerId), ...(reason !== undefined ? { reason } : {}) });
}

/**
 * One connected provider as lifecycle works with it: a `tool_connection` row, or (for an install
 * written before connections existed and not saved since) the one its install row describes.
 * `createdAt` null: not saved yet (it gets the time it is first written, so connect order holds).
 */
export interface ToolConnectionData {
  providerId: string;
  state: ToolConnectionState;
  credentialName: string | null;
  /** The provider's own settings (what `settings.values` holds for the default provider). */
  settings: unknown;
  lastCheck: 'ok' | 'failed' | 'never';
  lastMessage: string | null;
  failedChecks: number;
  healthCheckedAt: Date | null;
  createdAt: Date | null;
}

/** A connection with its state derived now (`state`, `reason`). */
interface LiveConnection {
  conn: ToolConnectionData;
  state: ToolConnectionState;
  reason: string;
}

/** A connection the health job paused: its check failed HEALTH_PAUSE_AFTER times in a row. */
export function connectionHealthPaused(c: Pick<ToolConnectionData, 'lastCheck' | 'failedChecks'>): boolean {
  return c.lastCheck === 'failed' && c.failedChecks >= HEALTH_PAUSE_AFTER;
}

/**
 * The connection an install from before connections describes (its provider, key name, settings
 * and last check), with the state the migration's backfill gives it; null without a provider.
 */
export function connectionFromInstall(row: InstallRow): ToolConnectionData | null {
  if (!row.providerId) return null;
  const s = settingsOf(row);
  const failedByCheck = s.lastCheck === 'failed' && !s.pausedByUser && !s.reapproval && !s.incompatible;
  const state: ToolConnectionState =
    row.state === 'active' ? 'active' : row.state === 'needs_key' ? 'needs_key' : row.state === 'paused' && !failedByCheck ? 'paused' : 'failed';
  return {
    providerId: row.providerId,
    state,
    credentialName: s.credentialName,
    settings: s.values ?? null,
    lastCheck: s.lastCheck,
    lastMessage: s.lastMessage,
    failedChecks: s.failedChecks,
    healthCheckedAt: row.healthCheckedAt,
    createdAt: row.createdAt,
  };
}

/**
 * The connections of an install in connect order. The install row stays the record of its
 * default provider: every save mirrors the default connection into it, so when the row says
 * something else (it was written by code that does not know connections: an older core, the
 * loader's pause) the row wins for that connection. An install whose default provider has no
 * connection row at all was written without connections: that provider is its only connection
 * (rows of other providers are left over and go at the next save).
 */
export async function readToolConnections(tx: Tx, row: InstallRow): Promise<ToolConnectionData[]> {
  const c = schema.toolConnection;
  const rows = await tx.select().from(c).where(eq(c.toolId, row.toolId)).orderBy(asc(c.createdAt), asc(c.providerId));
  const out: ToolConnectionData[] = rows.map((r) => ({
    providerId: r.providerId,
    state: r.state,
    credentialName: r.credentialName,
    settings: r.settings ?? null,
    lastCheck: r.lastCheck,
    lastMessage: r.lastMessage,
    failedChecks: r.failedChecks,
    healthCheckedAt: r.healthCheckedAt,
    createdAt: r.createdAt,
  }));
  const legacy = connectionFromInstall(row);
  if (!legacy) return out;
  const i = out.findIndex((x) => x.providerId === legacy.providerId);
  if (i < 0) return [legacy];
  const stored = out[i]!;
  const drift =
    stored.credentialName !== legacy.credentialName ||
    stored.lastCheck !== legacy.lastCheck ||
    stored.lastMessage !== legacy.lastMessage ||
    stored.failedChecks !== legacy.failedChecks ||
    JSON.stringify(stored.settings ?? null) !== JSON.stringify(legacy.settings ?? null);
  if (drift) out[i] = { ...legacy, healthCheckedAt: stored.healthCheckedAt ?? legacy.healthCheckedAt, createdAt: stored.createdAt };
  return out;
}

/** The default connection first, the others in connect order (the order routing uses them in). */
function defaultFirst<T extends { providerId: string }>(items: T[], defaultId: string | null): T[] {
  return [...items].sort((a, b) => Number(b.providerId === defaultId) - Number(a.providerId === defaultId));
}

/**
 * The state of one connection: the tool-level pauses (re-approval, incompatible files, paused by
 * a person) and the provider's own risk acknowledgement, AI key, key and last check. A paused
 * state that comes from a failed check is `failed`; a keyed provider whose key is saved but whose
 * check has not run yet is `failed` too ("run check"), as the migration's backfill reads it.
 */
async function connectionState(
  tx: Tx,
  manifest: ManifestV1,
  tool: InstallSettings,
  c: ToolConnectionData,
): Promise<{ state: ToolConnectionState; reason: string }> {
  if (tool.incompatible) return { state: 'paused', reason: incompatibleReason(tool) };
  if (tool.loadFailed) return { state: 'paused', reason: tool.loadFailed };
  if (tool.reapproval) return { state: 'paused', reason: 're-approval required' };
  const p = manifest.providers.find((x) => x.id === c.providerId);
  if (!p || p.mode === 'sidecar') return { state: 'paused', reason: `provider "${c.providerId}" is not available in this tool version` };
  if (await riskAckMissing(tx, manifest, p.id)) return { state: 'paused', reason: riskAckReason(p.id) };
  if (requiresAi(p) && !(await aiConfigured(tx))) return { state: 'needs_key', reason: 'AI key required' };
  const r = computeState({
    installed: true,
    mode: p.mode,
    authRequired: needsKey(p),
    hasCredential: await hasCredential(tx, manifest.id, p, c.credentialName),
    lastCheck: c.lastCheck,
    pausedByUser: tool.pausedByUser,
    ...(c.lastMessage !== null ? { lastMessage: c.lastMessage } : {}),
  });
  switch (r.state) {
    case 'active':
    case 'needs_key':
      return { state: r.state, reason: r.reason };
    case 'paused':
      return { state: c.lastCheck === 'failed' && !tool.pausedByUser ? 'failed' : 'paused', reason: r.reason };
    default:
      return { state: 'failed', reason: r.reason };
  }
}

async function liveConnections(
  tx: Tx,
  defaultId: string | null,
  tool: InstallSettings,
  manifest: ManifestV1,
  conns: ToolConnectionData[],
): Promise<LiveConnection[]> {
  const out: LiveConnection[] = [];
  for (const conn of defaultFirst(conns, defaultId)) out.push({ conn, ...(await connectionState(tx, manifest, tool, conn)) });
  return out;
}

/**
 * The tool's state: its default provider's (`deriveState`, exactly as before connections), except
 * that a tool not paused as a whole is `active` while any of its connections is active.
 */
async function toolState(
  tx: Tx,
  row: { providerId: string | null; mode: 'code' | 'api' },
  s: InstallSettings,
  manifest: ManifestV1,
  live: LiveConnection[],
): Promise<{ state: ToolStatusView['state']; reason: string }> {
  const base = await deriveState(tx, row, s, manifest);
  if (base.state === 'active' || s.incompatible || s.loadFailed || s.reapproval || s.pausedByUser) return base;
  if (live.some((l) => l.state === 'active')) return { state: 'active', reason: 'ok' };
  return base;
}

function connectionViews(live: LiveConnection[], defaultId: string | null): ConnectionView[] {
  return live.map((l) => ({
    providerId: l.conn.providerId,
    state: l.state,
    message: l.state === 'active' ? null : l.reason,
    checkedAt: l.conn.healthCheckedAt,
    default: l.conn.providerId === defaultId,
  }));
}

/** Stored connections as they are (for an install whose manifest cannot be read). */
function storedConnectionViews(conns: ToolConnectionData[], defaultId: string | null): ConnectionView[] {
  return defaultFirst(conns, defaultId).map((c) => ({
    providerId: c.providerId,
    state: c.state,
    message: c.state === 'active' ? null : c.lastMessage,
    checkedAt: c.healthCheckedAt,
    default: c.providerId === defaultId,
  }));
}

async function viewOf(tx: Tx, row: InstallRow, manifest: ManifestV1): Promise<ToolStatusView> {
  const s = settingsOf(row);
  const live = await liveConnections(tx, row.providerId, s, manifest, await readToolConnections(tx, row));
  const st = await toolState(tx, row, s, manifest, live);
  return {
    id: row.toolId,
    name: manifest.name,
    version: row.version,
    schemaVersion: row.schemaVersion,
    state: st.state,
    reason: st.reason,
    providerId: row.providerId,
    mode: row.providerId ? row.mode : null,
    credentialName: s.credentialName,
    healthCheckedAt: row.healthCheckedAt,
    lastError: s.lastCheck === 'failed' ? s.lastMessage : null,
    recommendedProviderId: recommendedOf(manifest),
    providers: providerViews(manifest, row.version),
    connections: connectionViews(live, row.providerId),
    newPermissions: newPermissionsOf(s, manifest),
  };
}

function egressFetch(hosts: readonly string[]): typeof fetch {
  // `public:*`: any public host, every hop re-checked and pinned (see egress.ts).
  if (hosts.includes('public:*')) return publicEgressFetch();
  const allowed = new Set(hosts.map((h) => h.toLowerCase()));
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== 'https:' || !allowed.has(url.hostname.toLowerCase())) {
      throw new ZtrError('forbidden', `egress to ${url.hostname} is not declared by this provider`);
    }
    return fetch(input, { ...init, redirect: 'error' });
  }) as typeof fetch;
}

/**
 * Runs the provider's `check()` from the loaded tool code. A check is free, and what it reports is ignored, unless
 * the provider declares `checkCost`: then one that passes, or runs out of time (the vendor may have served it), is
 * recorded as money spent. The key-value store belongs to capability calls, so a check that reaches for it fails.
 * A thrown error or a timeout counts as a failed check; messages pass through `redact`.
 */
export async function runProviderCheck(
  tx: Tx,
  workspaceId: string,
  manifest: ManifestV1,
  def: ToolDef,
  providerId: string,
  s: Pick<InstallSettings, 'values' | 'credentialName'>,
): Promise<{ ok: boolean; message: string | null }> {
  const decl = manifest.providers.find((p) => p.id === providerId);
  const impl = def.providers[providerId];
  if (!decl || !impl) return { ok: false, message: `provider "${providerId}" is not in this tool version` };
  let reported = 0;
  const pctx = checkCtx(tx, workspaceId, manifest, decl, s, async (u) => {
    if (Number.isFinite(u.costMicros) && u.costMicros > 0) reported += u.costMicros;
  });
  const { timedOut, ...r } = await timedRun(() => impl.check(pctx), 'check');
  const max = impl.checkCost?.maxMicros;
  const costMicros = max === undefined ? 0 : reported || (r.ok || timedOut ? Math.ceil(max) : 0);
  if (costMicros > 0) {
    await recordUsage(tx, { kind: 'provider', toolId: manifest.id, provider: providerId, units: { checks: 1 }, costMicros, billing: billingOf(manifest, providerId) });
  }
  return r;
}

/** The provider context of a check or probe: no tool store, usage as given. */
function checkCtx(
  tx: Tx,
  workspaceId: string,
  manifest: ManifestV1,
  decl: ProviderDecl,
  s: Pick<InstallSettings, 'values' | 'credentialName'>,
  usage: ProviderCtx['usage'],
): ProviderCtx {
  const refuse = (what: string) => async (): Promise<never> => {
    throw new ZtrError('unavailable', `${what} is not available during a health check`);
  };
  return {
    workspaceId,
    settings: s.values,
    secret: async () => toolSecret(tx, manifest.id, decl.id, s.credentialName, providerVendor(decl)),
    fetch: egressFetch(decl.egress),
    usage,
    store: { get: refuse('the tool store'), set: refuse('the tool store'), delete: refuse('the tool store') },
    ...(requiresAi(decl)
      ? {
          ai: {
            status: async () => {
              const row = await aiCredentialRow(tx);
              return { configured: !!row?.meta, status: row?.status ?? null };
            },
          },
        }
      : {}),
  };
}

/** Runs a check or probe under the check timeout; a throw or timeout is a failure, messages redacted. */
async function timedRun(
  fn: () => Promise<{ ok: boolean; message?: string }>,
  what: 'check' | 'test call',
): Promise<{ ok: boolean; message: string | null; timedOut: boolean }> {
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    const r = await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`${what} timed out after ${CHECK_TIMEOUT_MS} ms`));
        }, CHECK_TIMEOUT_MS);
      }),
    ]);
    return r.ok ? { ok: true, message: null, timedOut } : { ok: false, message: String(redact(r.message ?? `${what} failed`)), timedOut };
  } catch (err) {
    return { ok: false, message: String(redact((err as Error).message ?? `${what} failed`)), timedOut };
  } finally {
    clearTimeout(timer);
  }
}

/** A provider's probe as its loaded code declares it, with what it costs; null without one. */
export interface ProbeInfo {
  free: boolean;
  maxMicros: number;
  basis: string | null;
}

/** The probe of `providerId` in the loaded tool code; null when it declares none. */
export function probeInfo(def: ToolDef, providerId: string): ProbeInfo | null {
  const probe = def.providers[providerId]?.probe;
  if (!probe) return null;
  const free = probeIsFree(probe);
  return {
    free,
    maxMicros: probeMaxMicros(probe),
    basis: probe.cost !== 'free' && typeof probe.cost.basis === 'string' ? probe.cost.basis.slice(0, 200) : null,
  };
}

/** What `tools.check` (and a connect) learned from the provider's probe. */
export const ProbeResult = z.object({
  /** False when it did not run: no passing check first, or a paid probe without `deep: true`. */
  ran: z.boolean(),
  /** The probe can cost money: it runs only from `tools.check` with `deep: true`. */
  paid: z.boolean(),
  /** The most one run can cost, in micro-USD (0 when free). */
  maxMicros: z.number(),
  /** Null when it did not run. */
  ok: z.boolean().nullable(),
  /** Why it failed, or why it did not run; null when it passed. */
  message: z.string().nullable(),
});
export type ProbeResult = z.infer<typeof ProbeResult>;

/** The prefix of a connection's message when its check passed but the probe failed. */
export const PROBE_FAILED_PREFIX = 'The key signs in, but a test call failed: ';

/**
 * Runs the provider's probe (one real work call) like a check: no tool store, egress-checked
 * fetch, check timeout, redacted messages. What the probe reports through `ctx.usage` is
 * recorded in the usage ledger (a free probe reports nothing). Exported for tests.
 *
 * With `db` (the app-role pool), a paid probe first reserves its declared
 * maximum on its own committed connection (`usage/reserve.ts`); a refused reservation throws
 * `budget_exceeded` before the call. The hold is then settled with what the probe reports, or at
 * the held amount when it reports nothing (a vendor that reports nothing cannot pass the caps unseen).
 */
export async function runProviderProbe(
  tx: Tx,
  workspaceId: string,
  manifest: ManifestV1,
  def: ToolDef,
  providerId: string,
  s: Pick<InstallSettings, 'values' | 'credentialName'>,
  db?: Db,
): Promise<{ ok: boolean; message: string | null; costMicros: number }> {
  const decl = manifest.providers.find((p) => p.id === providerId);
  const probe = def.providers[providerId]?.probe;
  if (!decl || !probe) return { ok: false, message: `provider "${providerId}" has no test call`, costMicros: 0 };
  const held = probeIsFree(probe) ? 0 : probeMaxMicros(probe);
  // The spending limit counts money, not the credits of a plan.
  const billing = billingOf(manifest, providerId);
  let reservationId: string | null = null;
  if (db && held > 0) {
    const r = await reserve(db, workspaceId, { kind: 'provider', micros: held, toolId: manifest.id, provider: providerId, billing });
    if (!r.ok) {
      throw new ZtrError('budget_exceeded', `the ${r.reason} spend limit is reached`, { reason: r.reason, estimateMicros: held, remainingMicros: r.remainingMicros });
    }
    reservationId = r.reservationId;
  }
  let costMicros = 0;
  const pctx = checkCtx(tx, workspaceId, manifest, decl, s, async (u) => {
    if (Number.isFinite(u.costMicros) && u.costMicros > 0) costMicros += u.costMicros;
  });
  const { timedOut: _timedOut, ...r } = await timedRun(() => probe.run(pctx), 'test call');
  if (reservationId !== null && db) {
    costMicros = costMicros > 0 ? costMicros : held;
    await settle(db, workspaceId, reservationId, { kind: 'provider', toolId: manifest.id, provider: providerId, units: { probes: 1 }, costMicros });
  } else if (costMicros > 0) await recordUsage(tx, { kind: 'provider', toolId: manifest.id, provider: providerId, units: { probes: 1 }, costMicros, billing });
  return { ...r, costMicros };
}

/**
 * After a passing check: runs the connection's probe when it is free, or when it is paid and
 * `paid` allows it (only `tools.check` with `deep: true`, behind the spend gate). A failing
 * probe turns the connection `failed` with `PROBE_FAILED_PREFIX` and the vendor's reason.
 */
async function maybeProbe(
  ctx: ActionCtx,
  manifest: ManifestV1,
  def: ToolDef,
  c: ToolConnectionData,
  opts: { paid: boolean; db?: Db | undefined },
): Promise<{ c: ToolConnectionData; probe: ProbeResult | null }> {
  const info = probeInfo(def, c.providerId);
  if (!info) return { c, probe: null };
  const base = { paid: !info.free, maxMicros: info.maxMicros };
  if (c.lastCheck !== 'ok') return { c, probe: { ...base, ran: false, ok: null, message: 'the check did not pass, so the test call did not run' } };
  if (!info.free && !opts.paid) {
    return { c, probe: { ...base, ran: false, ok: null, message: 'the test call costs money: run tools.check with deep: true to run it' } };
  }
  const r = await runProviderProbe(ctx.tx, ctx.workspaceId, manifest, def, c.providerId, { values: c.settings ?? null, credentialName: c.credentialName }, opts.db);
  const probe: ProbeResult = { ...base, ran: true, ok: r.ok, message: r.message };
  if (r.ok) return { c, probe };
  return { c: { ...c, lastCheck: 'failed', lastMessage: `${PROBE_FAILED_PREFIX}${r.message ?? 'no reason given'}` }, probe };
}

/** True for a person in the web app or the CLI (their spend is not ticketed). */
function humanSession(ctx: ActionCtx): boolean {
  return ctx.principal.kind === 'user' && (ctx.principal.via === 'web' || ctx.principal.via === 'cli');
}

/**
 * The paid probe a `tools.check` with these inputs would run (the named connection's, else the
 * default's), or null when it would run none: no `deep`, no probe, or a free one. The spend gate
 * (`tools.check`'s conditional spend) and its cost estimate read it; the handler reads it again.
 */
export async function deepProbeCost(
  tx: Tx,
  rt: ToolRuntime,
  input: { id: string; providerId?: string | undefined; deep?: boolean | undefined },
): Promise<(ProbeInfo & { toolId: string; providerId: string; billing: Billing }) | null> {
  if (input.deep !== true || isBuiltinTool(input.id)) return null;
  const t = schema.toolInstall;
  const [row] = await tx.select().from(t).where(eq(t.toolId, input.id)).limit(1);
  // A tool that waits for new permissions runs nothing (`checkTool` refuses), so there is nothing to ask a person.
  if (!row || settingsOf(row).reapproval) return null;
  const providerId = input.providerId ?? row.providerId;
  if (!providerId) return null;
  const dir = toolDir(rt, row.toolId, row.version);
  const manifest = await readInstalledManifest(dir);
  const info = probeInfo(await importToolEntry(dir, manifest), providerId);
  return info && !info.free ? { ...info, toolId: row.toolId, providerId, billing: billingOf(manifest, providerId) } : null;
}

/** Runs a connection's check when its credential (if needed) is present; `checked` false when it did not run. */
async function maybeCheck(
  ctx: ActionCtx,
  manifest: ManifestV1,
  def: ToolDef,
  tool: InstallSettings,
  c: ToolConnectionData,
): Promise<{ c: ToolConnectionData; checked: boolean }> {
  const provider = manifest.providers.find((p) => p.id === c.providerId);
  if (!provider || tool.reapproval) return { c, checked: false };
  if (needsKey(provider) && !(await hasCredential(ctx.tx, manifest.id, provider, c.credentialName))) return { c, checked: false };
  if (requiresAi(provider) && !(await aiConfigured(ctx.tx))) return { c, checked: false };
  const r = await runProviderCheck(ctx.tx, ctx.workspaceId, manifest, def, provider.id, { values: c.settings ?? null, credentialName: c.credentialName });
  return { c: checkedConnection(c, r, ctx.now()), checked: true };
}

/** A connection after a check a person (or the lifecycle) ran: a pass also clears the health failures. */
function checkedConnection(c: ToolConnectionData, r: { ok: boolean; message: string | null }, now: Date): ToolConnectionData {
  return { ...c, lastCheck: r.ok ? 'ok' : 'failed', lastMessage: r.message, healthCheckedAt: now, ...(r.ok ? { failedChecks: 0 } : {}) };
}

/** A connection that has never been saved. */
function newConnection(providerId: string, credentialName: string | null, settings: unknown): ToolConnectionData {
  return {
    providerId,
    state: 'needs_key',
    credentialName,
    settings,
    lastCheck: 'never',
    lastMessage: null,
    failedChecks: 0,
    healthCheckedAt: null,
    createdAt: null,
  };
}

/**
 * Saves an install and all of its connections (`conns`, already patched). Every connection's
 * state is derived again and stored; the default connection (`providerId`) is mirrored into
 * `tool_install.settings` (values, key name, last check, failures, health pause), so everything
 * that reads the install row keeps working; the install's state is `toolState`. Stored
 * connections not in `conns` are deleted.
 */
export async function saveToolConnections(
  tx: Tx,
  now: Date,
  row: InstallRow,
  manifest: ManifestV1,
  patch: Partial<Omit<InstallRow, 'settings'>> & { settings: InstallSettings },
  conns: ToolConnectionData[],
): Promise<ToolStatusView> {
  const next = { ...row, ...patch };
  const def = conns.find((c) => c.providerId === next.providerId);
  let s: InstallSettings = patch.settings;
  if (def) {
    s = {
      ...s,
      values: def.settings ?? null,
      credentialName: def.credentialName,
      lastCheck: def.lastCheck,
      lastMessage: def.lastMessage,
      failedChecks: def.failedChecks,
      pausedByHealth: connectionHealthPaused(def),
    };
    if (def.healthCheckedAt) next.healthCheckedAt = def.healthCheckedAt;
  }
  const live = await liveConnections(tx, next.providerId, s, manifest, conns);
  const st = await toolState(tx, next, s, manifest, live);
  const settings: InstallSettings = {
    ...s,
    needsKey: st.state === 'needs_key' ? needsKeyTarget(manifest, next.providerId) : null,
  };
  const c = schema.toolConnection;
  const keep = conns.map((x) => x.providerId);
  await tx
    .delete(c)
    .where(and(eq(c.toolId, row.toolId), ...(keep.length > 0 ? [notInArray(c.providerId, keep)] : [])));
  for (const l of live) {
    const fields = {
      state: l.state,
      credentialName: l.conn.credentialName,
      settings: l.conn.settings ?? null,
      lastCheck: l.conn.lastCheck,
      lastMessage: l.conn.lastMessage,
      failedChecks: l.conn.failedChecks,
      healthCheckedAt: l.conn.healthCheckedAt,
      updatedAt: now,
    };
    await tx
      .insert(c)
      .values({
        workspaceId: row.workspaceId,
        toolId: row.toolId,
        providerId: l.conn.providerId,
        ...fields,
        createdAt: l.conn.createdAt ?? sql`clock_timestamp()`,
      })
      .onConflictDoUpdate({ target: [c.workspaceId, c.toolId, c.providerId], set: fields });
  }
  const t = schema.toolInstall;
  const [saved] = await tx
    .update(t)
    .set({ ...patch, healthCheckedAt: next.healthCheckedAt, settings, state: st.state === 'available' ? 'installed' : st.state, reason: st.reason, updatedAt: now })
    .where(eq(t.id, row.id))
    .returning();
  return viewOf(tx, saved!, manifest);
}

/** `saveToolConnections` with the install's current connections. */
async function saveRow(
  ctx: ActionCtx,
  row: InstallRow,
  manifest: ManifestV1,
  patch: Partial<Omit<InstallRow, 'settings'>> & { settings: InstallSettings },
  conns?: ToolConnectionData[],
): Promise<ToolStatusView> {
  return saveToolConnections(ctx.tx, ctx.now(), row, manifest, patch, conns ?? (await readToolConnections(ctx.tx, row)));
}

/** The provider that becomes the default when the default goes: the first active connection in connect order, else the first one. */
async function nextDefault(tx: Tx, tool: InstallSettings, manifest: ManifestV1, rest: ToolConnectionData[]): Promise<ToolConnectionData | null> {
  const live = await liveConnections(tx, null, tool, manifest, rest);
  return (live.find((l) => l.state === 'active') ?? live[0])?.conn ?? null;
}

/** Install settings without the loader's load-failure pause: a person's check passed or the tool was reinstalled. */
function withoutLoadFailure(s: InstallSettings): InstallSettings {
  const { loadFailed: _cleared, ...rest } = s;
  return rest;
}

/** The loader paused this install because its files were missing (also in the words of an older core). */
const pausedForFiles = (s: InstallSettings): boolean => s.loadFailed?.includes(FILES_MISSING) ?? false;

/**
 * The files in `dir` are of another package than the one this install had. Only asked where that can happen:
 * they were missing, or an update of them was cut off (`stopped`). A folder that does not name its package is
 * from before that was noted, so nothing replaced it since.
 */
async function filesOfAnotherPackage(row: InstallRow, dir: string, stopped = settingsOf(row).loadFailed === UPDATE_STOPPED): Promise<boolean> {
  if (!stopped && !pausedForFiles(settingsOf(row))) return false;
  const now = await packageOf(dir);
  return now === '' ? !stopped : now !== row.checksum;
}

/**
 * Missing files that another workspace fetched again: this one's key is used with them only when they are
 * of the package it had. Otherwise its own upgrade decides (and asks for approval).
 */
async function assertOwnFiles(row: InstallRow, dir: string): Promise<void> {
  if (await filesOfAnotherPackage(row, dir)) {
    throw new ZtrError('conflict', `the files of tool "${row.toolId}" come from another build than before; upgrade the tool`);
  }
}

/** Install settings with no default provider (the last connection went). */
function withoutDefault(s: InstallSettings): InstallSettings {
  return { ...s, values: null, credentialName: null, lastCheck: 'never', lastMessage: null, failedChecks: 0, pausedByHealth: false };
}

/**
 * Runtime (un)loading for install, upgrade and uninstall (implemented by loader.ts and passed in
 * by the `tools.*` actions). `load` and `unloadUnused` return an undo used when the action then fails.
 */
export interface LifecycleLoader {
  load(toolId: string, version: string): Promise<() => void>;
  /** Proves that a version loads, and changes nothing that runs until `swap`. */
  prepare(toolId: string, version: string): Promise<{ swap(): void }>;
  unloadUnused(toolId: string, keepPrivacy: boolean): () => void;
}

// ---------------------------------------------------------------------------------------------

export async function installTool(
  ctx: ActionCtx,
  rt: ToolRuntime,
  input: { id: string; version?: string | undefined },
  loader?: LifecycleLoader,
): Promise<ToolStatusView> {
  if (isBuiltinTool(input.id)) return builtinStatus(input.id); // always present: idempotent
  await lockToolFiles(ctx.tx, rt, input.id);
  const existing = await getRow(ctx.tx, input.id);
  if (existing) {
    if (input.version !== undefined && input.version !== existing.version) {
      throw new ZtrError('conflict', `tool "${input.id}" is installed at ${existing.version}; use tools.upgrade`, {
        installed: existing.version,
      });
    }
    const manifest = await readInstalledManifest(toolDir(rt, existing.toolId, existing.version)).catch((err: unknown) => {
      if (isFilesMissing(err)) return null;
      throw err;
    });
    if (!manifest || pausedForFiles(settingsOf(existing))) {
      // A repair brings back exactly the version that was there. Another version is other code: a person's click.
      const listed = (await loadIndex(rt)).index.tools.find((t) => t.id === input.id)?.versions.find((v) => v.version === existing.version);
      if (!listed || !coreApiSatisfied(listed.coreApi)) {
        throw new ZtrError(
          'conflict',
          `The files of module "${input.id}" are missing, and version ${existing.version} is no longer offered for this version of ProjectZTR. Update it to fetch its files again.`,
          { installed: existing.version },
        );
      }
      return withRecommended(ctx, rt, await upgradeTool(ctx, rt, { id: input.id, version: existing.version }, loader));
    }
    // Idempotent, and an install from before install applied a provider gets the recommended one now.
    return withRecommended(ctx, rt, await viewOf(ctx.tx, existing, manifest));
  }

  const f = await fetchTool(rt, input.id, input.version, { keepReplaced: true, unused: () => unusedElsewhere(ctx, rt, input.id) });
  const schemaName = toolSchemaName(f.manifest.id);
  let undo: (() => void) | undefined;
  let installed: ToolStatusView;
  try {
    installed = await rt.ownerDb.transaction(async (otx) => {
      const schemaVersion = await runToolMigrations(otx, schemaName, f.dir);
      await assertSchemaConforms(otx, schemaName);
      await importToolEntry(f.dir, f.manifest);
      const settings = InstallSettings.parse({});
      const st = await deriveState(ctx.tx, { providerId: null, mode: 'code' }, settings, f.manifest);
      const [row] = await ctx.tx
        .insert(schema.toolInstall)
        .values({
          workspaceId: ctx.workspaceId,
          toolId: f.manifest.id,
          version: f.manifest.version,
          schemaVersion,
          state: st.state === 'available' ? 'installed' : st.state,
          reason: st.reason,
          providerId: null,
          settings,
          checksum: f.sha256,
        })
        .returning();
      // Load so the tool's actions work as soon as it turns active, then emit.
      if (loader) undo = await loader.load(f.manifest.id, f.manifest.version);
      await ctx.emit('tool.installed', { toolId: f.manifest.id, version: f.manifest.version, state: st.state });
      return viewOf(ctx.tx, row!, f.manifest);
    });
  } catch (err) {
    undo?.();
    await undoFetched(rt, f);
    throw err;
  }
  await settleFetched(f);
  // After the schema is committed: saving the recommended provider (under its own savepoint)
  // never fails the install.
  return withRecommended(ctx, rt, installed);
}

/** What the list calls these tools; the id of one that it does not have, or when it cannot be read. */
async function toolNames(rt: ToolRuntime, ids: readonly string[]): Promise<string[]> {
  const tools = await loadIndex(rt).then((l) => l.index.tools, () => []);
  return ids.map((id) => tools.find((t) => t.id === id)?.name ?? id);
}

/** False for a tool that the list does not have, only plans, or has for another core. */
async function isOffered(rt: ToolRuntime, id: string): Promise<boolean> {
  const mod = (await loadIndex(rt)).index.tools.find((t) => t.id === id);
  return mod !== undefined && mod.status === 'published' && newestForCore(mod.versions) !== null;
}

/**
 * Installs what is missing of the module that `id`, which is installed, belongs to. A tool that is there is left as
 * it is. One that cannot be installed takes nothing back: `note` says so, and the next install or update tries again.
 */
export async function completeModule(ctx: ActionCtx, rt: ToolRuntime, id: string, loader?: LifecycleLoader): Promise<{ added: string[]; note?: string }> {
  const added: string[] = [];
  let note: string | undefined;
  for (const other of moduleMembers(id).filter((m) => m !== id)) {
    if (await getRow(ctx.tx, other)) continue;
    try {
      if (!(await isOffered(rt, other))) continue;
      await underSavepoint(ctx.tx, () => installTool(ctx, rt, { id: other }, loader));
      added.push(other);
    } catch (err) {
      console.error(`[tools] ${other}: not installed with ${id}: ${inOneLine(err)}`);
      const [name, asked] = await toolNames(rt, [other, id]);
      note = `${name} comes with ${asked} and could not be installed now. What is installed keeps working. Install ${name} again to add it, or to see what is wrong.`;
    }
  }
  return { added, ...(note === undefined ? {} : { note }) };
}

/**
 * The only credential name an install of `toolId` with `providerId` may use (the wizard and the
 * web app save the key under it). Binding the name to the tool and provider keeps one tool's
 * check or call from decrypting another service's key and sending it to its own host.
 */
export function toolCredentialName(toolId: string, providerId: string): string {
  return `tool.${toolId}.${providerId}`;
}

/**
 * The credential every provider of one vendor shares (`vendor.<vendor>`): saved once,
 * it serves that vendor's provider in every installed tool that has no key of its own for it.
 */
export function vendorCredentialName(vendor: string): string {
  return `vendor.${vendor}`;
}

const VENDOR_NAME = /^vendor\.([a-z][a-z0-9-]*)$/;

/** The vendor a `vendor.<vendor>` credential name belongs to; null for any other name. */
export function vendorOfCredential(name: string): string | null {
  return VENDOR_NAME.exec(name)?.[1] ?? null;
}

/**
 * Decrypts an install's credential: the tool's own key (`tool.<id>.<provider>`) when it is saved,
 * else the vendor's key (`vendor.<vendor>`; `vendor` defaults to the provider id). Refuses any
 * saved name other than those two, so one tool's check or call never decrypts another service's
 * key and sends it to its own host.
 */
export async function toolSecret(
  tx: Tx,
  toolId: string,
  providerId: string,
  name: string | null,
  vendor: string = providerId,
): Promise<string | null> {
  if (!name) return null;
  const derived = toolCredentialName(toolId, providerId);
  const vendorName = vendorCredentialName(vendor);
  if (name !== derived && name !== vendorName) {
    throw new ZtrError('forbidden', `credential "${name}" is not bound to this tool and provider`);
  }
  return (await getCredential(tx, derived)) ?? getCredential(tx, vendorName);
}

const isHuman = (ctx: ActionCtx): boolean => ctx.principal.kind === 'user';

/**
 * Saved settings with `next` merged over them: a key keeps its stored value unless `next` names
 * it, and only an explicit `null` removes it. A non-object `next` replaces the settings.
 */
function mergeSettings(prev: unknown, next: unknown): unknown {
  if (!next || typeof next !== 'object' || Array.isArray(next)) return next;
  const base = prev && typeof prev === 'object' && !Array.isArray(prev) ? { ...(prev as Record<string, unknown>) } : {};
  for (const [k, v] of Object.entries(next as Record<string, unknown>)) {
    if (v === null) delete base[k];
    else base[k] = v;
  }
  return base;
}

const SECRET_KEY = /key|token|secret|password|credential/i;

/**
 * The saved settings a settings form may show: no secret field (by schema), no secret-looking key, and nothing
 * that the settings schema of the installed version does not name (an older version saved it; it stays stored).
 */
function visibleSettings(values: unknown, schema: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return null;
  const props = isRecord(schema?.properties) ? (schema.properties as Record<string, { format?: unknown; 'x-secret'?: unknown } | undefined>) : null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values as Record<string, unknown>)) {
    if (props && !Object.hasOwn(props, k)) continue;
    const p = props?.[k];
    if (SECRET_KEY.test(k) || p?.['x-secret'] === true || p?.format === 'password') continue;
    out[k] = v;
  }
  return out;
}

function baseUrlOf(values: unknown, key: string): string | null {
  const v = values && typeof values === 'object' ? (values as Record<string, unknown>)[key] : undefined;
  return typeof v === 'string' ? v : null;
}

let savepointSeq = 0;

/** Runs `fn` under a savepoint of `tx`: on error only its writes roll back and the error is rethrown. */
export async function underSavepoint<T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
  const name = sql.raw(`ztr_tool_auto_${++savepointSeq}`);
  await tx.execute(sql`savepoint ${name}`);
  try {
    const out = await fn();
    await tx.execute(sql`release savepoint ${name}`);
    return out;
  } catch (err) {
    await tx.execute(sql`rollback to savepoint ${name}`);
    throw err;
  }
}

/** Result of `applyRecommendedProvider`: the saved view, or why nothing was saved (null: nothing to do). */
export type AutoConfigureResult = { view: ToolStatusView; skipped: null } | { view: null; skipped: string | null };

/**
 * Saves the recommended provider of an install that has none yet (state `installed`, no
 * provider, not paused, not waiting for re-approval), through `configureTool` so every check of
 * `tools.configure` applies. A provider with its own API key gets the setup surfaces'
 * credential name (`tool.<id>.<provider>`) and no health check here: a check talks to the
 * vendor with the key, so a person runs it (`tools.check`). A keyless provider is checked
 * (checks get no usage metering, so they cannot spend) and turns `active`; a failing check rolls
 * the save back. A `risk: high` or sidecar recommendation is never applied. Never throws for a
 * tool it cannot configure: the reason comes back in `skipped` and the install stays as it was.
 */
export async function applyRecommendedProvider(ctx: ActionCtx, rt: ToolRuntime, id: string): Promise<AutoConfigureResult> {
  if (isBuiltinTool(id)) return { view: null, skipped: null };
  await lockTool(ctx.tx, id);
  const row = await getRow(ctx.tx, id);
  if (!row || row.providerId !== null || row.state !== 'installed') return { view: null, skipped: null };
  const s = settingsOf(row);
  if (s.pausedByUser || s.incompatible || s.reapproval || s.lastCheck === 'failed' || s.disconnected) return { view: null, skipped: null };
  let manifest: ManifestV1;
  try {
    manifest = await readInstalledManifest(toolDir(rt, row.toolId, row.version));
  } catch {
    return { view: null, skipped: FILES_MISSING };
  }
  const provider = manifest.providers.find((p) => p.id === recommendedProviderId(manifest));
  if (!provider) return { view: null, skipped: null };
  if (provider.mode === 'sidecar') return { view: null, skipped: `the recommended provider "${provider.id}" runs as a sidecar, which is not built yet` };
  if (provider.risk === 'high') {
    return {
      view: null,
      skipped: `the recommended provider "${provider.id}" is marked risk high: a person acknowledges the risk and chooses it in the web app`,
    };
  }
  const keyed = needsKey(provider);
  try {
    const view = await underSavepoint(ctx.tx, async () => {
      const v = await configureTool(
        ctx,
        rt,
        { id, providerId: provider.id, ...(keyed ? { credentialName: toolCredentialName(id, provider.id) } : {}) },
        { check: !keyed },
      );
      if (v.lastError !== null) throw new ZtrError('unavailable', `its check failed: ${v.lastError}`);
      return v;
    });
    return { view, skipped: null };
  } catch (err) {
    const msg = String(redact((err as Error).message ?? 'unknown error'));
    return { view: null, skipped: `the recommended provider "${provider.id}" was not applied: ${msg}` };
  }
}

/** `applyRecommendedProvider` after an install: its view, or `view` with the reason it was not applied. */
async function withRecommended(ctx: ActionCtx, rt: ToolRuntime, view: ToolStatusView): Promise<ToolStatusView> {
  const r = await applyRecommendedProvider(ctx, rt, view.id);
  if (r.view) return r.view;
  return r.skipped ? { ...view, reason: `${view.reason} (${r.skipped})` } : view;
}

interface ConnectInput {
  id: string;
  providerId?: string | undefined;
  settings?: unknown;
  credentialName?: string | undefined;
  /** A person's yes to the new permissions the tool waits for, as they saw them (`newPermissions`). */
  allowNewPermissions?: readonly string[] | undefined;
}

/**
 * `tools.configure`: connects the provider (the recommended one when none is named) and makes it
 * the tool's default, in place of the previous default (whose connection goes; its saved key
 * stays). A tool with one connection therefore behaves exactly as before connections. The
 * tool's other connections stay. Adding a provider next to the default is `connectProvider`.
 */
export async function configureTool(
  ctx: ActionCtx,
  rt: ToolRuntime,
  input: ConnectInput,
  opts: { check?: boolean } = {},
): Promise<ToolStatusView> {
  return connectProvider(ctx, rt, input, { ...opts, makeDefault: true, replaceDefault: true });
}

/**
 * Connects one provider of an installed tool (creates or updates its connection) and runs its
 * check when its key (if it needs one) is saved. Every rule of `tools.configure` applies (risk
 * acknowledgement, sidecar, the derived credential name, base URL changes). The connection
 * becomes the default with `makeDefault`, or when the tool has no default yet; otherwise the
 * default stays. `replaceDefault` (with `makeDefault`) removes the previous default's connection.
 * `check: false` saves without running the check. A tool that waits for new permissions keeps waiting,
 * and nothing of it runs, unless a person says yes to exactly those (`allowNewPermissions`): saving
 * settings or a key is not that yes. An assistant can do neither.
 */
export async function connectProvider(
  ctx: ActionCtx,
  rt: ToolRuntime,
  input: ConnectInput,
  opts: { check?: boolean; makeDefault?: boolean; replaceDefault?: boolean; onProbe?: (p: ProbeResult | null) => void } = {},
): Promise<ToolStatusView> {
  assertNotBuiltin(input.id);
  await lockTool(ctx.tx, input.id);
  const row = await requireRow(ctx.tx, input.id);
  const dir = toolDir(rt, row.toolId, row.version);
  const manifest = await readInstalledManifest(dir);
  await assertOwnFiles(row, dir);
  const before = settingsOf(row);
  // Allowing them is for whoever may also update without asking.
  if (before.reapproval && !updatesAtOnce(ctx.principal, false)) throw newPermissionsError(before, manifest);
  if (before.reapproval && input.allowNewPermissions) assertAllNamed(input.allowNewPermissions, before, manifest);
  const waits = before.reapproval && !input.allowNewPermissions;
  const wanted = input.providerId ?? recommendedProviderId(manifest);
  const provider = manifest.providers.find((p) => p.id === wanted);
  if (!provider) {
    throw new ZtrError('invalid_input', `tool "${input.id}" has no provider "${wanted}"`, {
      providers: manifest.providers.map((p) => p.id),
    });
  }
  if (provider.mode === 'sidecar') throw new ZtrError('unavailable', 'sidecar runtime is not built yet');
  if (await riskAckMissing(ctx.tx, manifest, provider.id)) throw riskAckRequiredError(row.toolId, provider.id);
  const conns = await readToolConnections(ctx.tx, row);
  const prevConn = conns.find((c) => c.providerId === provider.id);
  const prevValues = prevConn ? (prevConn.settings ?? null) : null;
  const derived = toolCredentialName(row.toolId, provider.id);
  const vendorName = vendorCredentialName(providerVendor(provider));
  if (input.credentialName !== undefined && input.credentialName !== derived && input.credentialName !== vendorName) {
    throw new ZtrError('forbidden', `tool "${row.toolId}" with provider "${provider.id}" only uses the credential "${derived}" or "${vendorName}"`, {
      credentialName: derived,
      vendorCredentialName: vendorName,
    });
  }
  // A keyed provider always stores its derived name (read as: the tool's own key, else the
  // vendor's key); a keyless one keeps none.
  const credentialName = needsKey(provider) || input.credentialName !== undefined ? derived : null;
  const values = input.settings !== undefined ? mergeSettings(prevValues, input.settings) : prevValues;
  // A saved key was entered for the base URL a person chose: only a person may point it elsewhere.
  if (provider.baseUrlSetting && !isHuman(ctx) && (await hasCredential(ctx.tx, row.toolId, provider, derived))) {
    const url = prevConn ? baseUrlOf(prevValues, provider.baseUrlSetting) : null;
    if (baseUrlOf(values, provider.baseUrlSetting) !== url) {
      throw new ZtrError(
        'forbidden',
        `changing "${provider.baseUrlSetting}" while a key is saved needs a person: re-enter the key for the new address through secrets.request_link`,
        { setting: provider.baseUrlSetting, hint: 'use secrets.request_link' },
      );
    }
  }
  const { disconnected: _gone, allowed, ...kept } = before;
  let tool: InstallSettings = waits ? { ...kept, allowed } : { ...kept, reapproval: false };
  let c: ToolConnectionData = prevConn ? { ...prevConn, settings: values, credentialName } : newConnection(provider.id, credentialName, values);
  if (!prevConn || credentialName !== prevConn.credentialName) c = { ...c, lastCheck: 'never', lastMessage: null };
  if (opts.check !== false) {
    const def = await importToolEntry(dir, manifest);
    const r = await maybeCheck(ctx, manifest, def, tool, c);
    c = r.c;
    if (r.checked && c.lastCheck === 'ok') tool = withoutLoadFailure(tool);
    // After a passing check, a free probe (one real work call) runs too; a paid one never does here.
    if (r.checked) {
      const p = await maybeProbe(ctx, manifest, def, c, { paid: false });
      c = p.c;
      opts.onProbe?.(p.probe);
    }
  }
  let next = prevConn ? conns.map((x) => (x.providerId === provider.id ? c : x)) : [...conns, c];
  if (opts.makeDefault && opts.replaceDefault && row.providerId !== provider.id) next = next.filter((x) => x.providerId !== row.providerId);
  const makeDefault = opts.makeDefault === true || row.providerId === null || !conns.some((x) => x.providerId === row.providerId);
  const view = await saveRow(ctx, row, manifest, { ...(makeDefault ? { providerId: provider.id, mode: provider.mode } : {}), settings: tool }, next);
  if (opts.makeDefault) await ctx.emit('tool.configured', { toolId: row.toolId, providerId: provider.id, state: view.state });
  else await ctx.emit('tool.connected', { toolId: row.toolId, providerId: provider.id, default: makeDefault, state: view.state });
  return view;
}

/**
 * Removes one connection of an installed tool (its saved key stays). When it was the default,
 * the next active connection in connect order becomes the default (else the next one); when it
 * was the last one, the tool has no provider any more (state `installed`) and the startup
 * reconcile leaves it so.
 */
export async function disconnectProvider(ctx: ActionCtx, rt: ToolRuntime, input: { id: string; providerId: string }): Promise<ToolStatusView> {
  assertNotBuiltin(input.id);
  await lockTool(ctx.tx, input.id);
  const row = await requireRow(ctx.tx, input.id);
  const manifest = await readInstalledManifest(toolDir(rt, row.toolId, row.version));
  const conns = await readToolConnections(ctx.tx, row);
  if (!conns.some((c) => c.providerId === input.providerId)) {
    throw new ZtrError('not_found', `provider "${input.providerId}" is not connected to tool "${input.id}"`, {
      connected: conns.map((c) => c.providerId),
    });
  }
  const c = schema.toolConnection;
  await ctx.tx.delete(c).where(and(eq(c.toolId, row.toolId), eq(c.providerId, input.providerId)));
  const rest = conns.filter((x) => x.providerId !== input.providerId);
  const s = settingsOf(row);
  let view: ToolStatusView;
  if (row.providerId !== input.providerId) {
    view = await saveRow(ctx, row, manifest, { settings: s }, rest);
  } else {
    const nd = await nextDefault(ctx.tx, s, manifest, rest);
    const mode = manifest.providers.find((p) => p.id === nd?.providerId)?.mode;
    view = nd
      ? await saveRow(ctx, row, manifest, { providerId: nd.providerId, ...(mode && mode !== 'sidecar' ? { mode } : {}), settings: s }, rest)
      : await saveRow(ctx, row, manifest, { providerId: null, settings: { ...withoutDefault(s), disconnected: true } }, rest);
  }
  await ctx.emit('tool.disconnected', { toolId: row.toolId, providerId: input.providerId, defaultProviderId: view.providerId, state: view.state });
  return view;
}

/** Makes a connected provider the tool's default (used first). */
export async function setDefaultProvider(ctx: ActionCtx, rt: ToolRuntime, input: { id: string; providerId: string }): Promise<ToolStatusView> {
  assertNotBuiltin(input.id);
  await lockTool(ctx.tx, input.id);
  const row = await requireRow(ctx.tx, input.id);
  const manifest = await readInstalledManifest(toolDir(rt, row.toolId, row.version));
  const conns = await readToolConnections(ctx.tx, row);
  const provider = manifest.providers.find((p) => p.id === input.providerId);
  if (!provider || provider.mode === 'sidecar' || !conns.some((c) => c.providerId === input.providerId)) {
    throw new ZtrError('invalid_input', `provider "${input.providerId}" is not connected to tool "${input.id}"`, {
      connected: conns.map((c) => c.providerId),
      hint: 'connect it first',
    });
  }
  if (row.providerId === input.providerId) return viewOf(ctx.tx, row, manifest);
  const view = await saveRow(ctx, row, manifest, { providerId: provider.id, mode: provider.mode, settings: settingsOf(row) }, conns);
  await ctx.emit('tool.default_changed', { toolId: row.toolId, providerId: provider.id, state: view.state });
  return view;
}

/**
 * Runs the check of one connection (the default one when no provider is named) and records it.
 * After a passing check the provider's probe runs when it is free; a paid probe runs only with
 * `deep: true`, which `tools.check` gates as spend (an approved ticket, or a person in the app).
 */
export async function checkTool(
  ctx: ActionCtx,
  rt: ToolRuntime,
  input: { id: string; providerId?: string | undefined; deep?: boolean | undefined },
  /** The app-role pool a paid probe reserves its maximum on. */
  db?: Db,
): Promise<ToolStatusView & { probe: ProbeResult | null }> {
  assertNotBuiltin(input.id);
  await lockTool(ctx.tx, input.id);
  const row = await requireRow(ctx.tx, input.id);
  if (!row.providerId) throw new ZtrError('invalid_input', `choose a provider for "${input.id}" with tools.configure first`);
  const providerId = input.providerId ?? row.providerId;
  const dir = toolDir(rt, row.toolId, row.version);
  const manifest = await readInstalledManifest(dir);
  if (settingsOf(row).reapproval) throw newPermissionsError(settingsOf(row), manifest);
  const conns = await readToolConnections(ctx.tx, row);
  const conn = conns.find((c) => c.providerId === providerId);
  if (!conn) throw new ZtrError('invalid_input', `provider "${providerId}" is not connected to tool "${input.id}"`, { connected: conns.map((c) => c.providerId) });
  await assertOwnFiles(row, dir);
  const def = await importToolEntry(dir, manifest);
  const info = probeInfo(def, providerId);
  const paid = input.deep === true && info !== null && !info.free;
  if (paid && !humanSession(ctx)) {
    // The gate decided on this call before the lock: only an approved ticket covering this
    // probe's maximum may run it (a version change in between asks again).
    if (ctx.approvedMaxMicros === undefined || ctx.approvedMaxMicros < info.maxMicros) {
      throw new ZtrError('conflict', `the paid test call of "${input.id}" needs an approval for up to ${info.maxMicros} micro-USD: run tools.check with deep: true again`, {
        maxMicros: info.maxMicros,
      });
    }
  }
  const r = await runProviderCheck(ctx.tx, ctx.workspaceId, manifest, def, providerId, {
    values: conn.settings ?? null,
    credentialName: conn.credentialName,
  });
  const p = await maybeProbe(ctx, manifest, def, checkedConnection(conn, r, ctx.now()), { paid, db });
  const checked = p.c;
  const ok = checked.lastCheck === 'ok';
  const cur = settingsOf(row);
  // A check says nothing about an update that stopped halfway, so the sentence that asks for the update stays.
  // Connecting the tool again is how a person goes on with the old version.
  const settings = r.ok && cur.loadFailed !== UPDATE_STOPPED ? withoutLoadFailure(cur) : cur;
  const view = await saveRow(ctx, row, manifest, { settings }, conns.map((c) => (c.providerId === providerId ? checked : c)));
  await ctx.emit('tool.checked', {
    toolId: row.toolId,
    ok,
    state: view.state,
    ...(input.providerId !== undefined ? { providerId } : {}),
    ...(p.probe?.ran ? { probe: { ok: p.probe.ok, paid: p.probe.paid } } : {}),
  });
  return { ...view, probe: p.probe };
}

/** One tool's connection for a vendor after its key was saved or removed (`connectVendor`, `disconnectVendor`). */
export const VendorToolResult = z.object({
  toolId: z.string(),
  providerId: z.string(),
  /** The connection's state now; `skipped` when it was left alone (see `message`). */
  state: z.union([z.enum(TOOL_CONNECTION_STATES), z.literal('skipped')]),
  /** Why it is not active or was skipped; null when active. */
  message: z.string().nullable(),
  /** The tool has a key of its own for this provider (`tool.<id>.<provider>`): that key wins. */
  ownKey: z.boolean(),
});
export type VendorToolResult = z.infer<typeof VendorToolResult>;

/** The installed tools (not built in) with their manifest; a tool whose files cannot be read is left out. */
async function installedWithManifests(tx: Tx, runtime: ToolRuntime | (() => ToolRuntime)): Promise<{ rt: ToolRuntime | null; tools: Array<{ row: InstallRow; manifest: ManifestV1 }> }> {
  const t = schema.toolInstall;
  const rows = (await tx.select().from(t).orderBy(asc(t.toolId))).filter((r) => !isBuiltinTool(r.toolId));
  if (rows.length === 0) return { rt: null, tools: [] };
  // Resolved only when a tool is installed: a workspace without tools needs no tool runtime.
  const rt = typeof runtime === 'function' ? runtime() : runtime;
  const out: Array<{ row: InstallRow; manifest: ManifestV1 }> = [];
  for (const row of rows) {
    const manifest = await readInstalledManifest(toolDir(rt, row.toolId, row.version)).catch(() => null);
    if (manifest) out.push({ row, manifest });
  }
  return { rt, tools: out };
}

/** The keyed providers of `vendor` in a manifest (sidecars excluded). */
function vendorProviders(manifest: ManifestV1, vendor: string): ProviderDecl[] {
  return manifest.providers.filter((p) => needsKey(p) && p.mode !== 'sidecar' && providerVendor(p) === vendor);
}

/**
 * After `vendor.<vendor>` was saved or changed: every installed tool with a provider of that
 * vendor gets a connection for it (or keeps the one it has) and its check runs, through
 * `connectProvider`, so every rule of `tools.connect` applies. A tool with its own key for that
 * provider is left alone (its key wins). Skipped: a provider marked risk high and not
 * acknowledged, and a tool waiting for re-approval or whose files do not load (a person deals
 * with those). Each tool runs under its own savepoint: one failure does not stop the others.
 * `activated` lists the tools whose connection for the vendor is active now.
 */
export async function connectVendor(
  ctx: ActionCtx,
  runtime: ToolRuntime | (() => ToolRuntime),
  vendor: string,
): Promise<{ vendor: string; tools: VendorToolResult[]; activated: string[] }> {
  const tools: VendorToolResult[] = [];
  const { rt, tools: installed } = await installedWithManifests(ctx.tx, runtime);
  for (const { row, manifest } of installed) {
    const s = settingsOf(row);
    for (const p of vendorProviders(manifest, vendor)) {
      const base = { toolId: row.toolId, providerId: p.id };
      if (await credentialExists(ctx.tx, toolCredentialName(row.toolId, p.id))) {
        const conn = (await viewOf(ctx.tx, row, manifest)).connections.find((c) => c.providerId === p.id);
        tools.push({ ...base, state: conn?.state ?? 'skipped', message: conn ? conn.message : 'not connected', ownKey: true });
        continue;
      }
      const skip = s.reapproval
        ? 're-approval required'
        : s.incompatible || s.loadFailed
          ? 'the tool needs an upgrade'
          : (await riskAckMissing(ctx.tx, manifest, p.id))
            ? riskAckReason(p.id)
            : null;
      if (skip) {
        tools.push({ ...base, state: 'skipped', message: skip, ownKey: false });
        continue;
      }
      try {
        const view = await underSavepoint(ctx.tx, () => connectProvider(ctx, rt!, { id: row.toolId, providerId: p.id }));
        const conn = view.connections.find((c) => c.providerId === p.id);
        tools.push({ ...base, state: conn?.state ?? 'skipped', message: conn ? conn.message : 'not connected', ownKey: false });
      } catch (err) {
        tools.push({ ...base, state: 'skipped', message: String(redact((err as Error).message ?? 'unknown error')), ownKey: false });
      }
    }
  }
  const activated = [...new Set(tools.filter((t) => t.state === 'active').map((t) => t.toolId))];
  return { vendor, tools, activated };
}

/** Read only: every installed tool's connection for `vendor` as it is now, and the tools it serves (`activated`). */
export async function vendorConnections(
  tx: Tx,
  runtime: ToolRuntime | (() => ToolRuntime),
  vendor: string,
): Promise<{ vendor: string; tools: VendorToolResult[]; activated: string[] }> {
  const tools: VendorToolResult[] = [];
  for (const { row, manifest } of (await installedWithManifests(tx, runtime)).tools) {
    const ids = vendorProviders(manifest, vendor).map((p) => p.id);
    if (ids.length === 0) continue;
    const view = await viewOf(tx, row, manifest);
    for (const id of ids) {
      const c = view.connections.find((x) => x.providerId === id);
      if (!c) continue;
      tools.push({ toolId: row.toolId, providerId: id, state: c.state, message: c.message, ownKey: await credentialExists(tx, toolCredentialName(row.toolId, id)) });
    }
  }
  return { vendor, tools, activated: [...new Set(tools.filter((t) => t.state === 'active').map((t) => t.toolId))] };
}

/**
 * After `vendor.<vendor>` was removed: the connections of that vendor's providers are saved again
 * so their state follows the missing key (`needs_key`). Connections that use a tool's own key
 * keep it and are not touched.
 */
export async function disconnectVendor(
  ctx: ActionCtx,
  runtime: ToolRuntime | (() => ToolRuntime),
  vendor: string,
): Promise<{ vendor: string; tools: VendorToolResult[] }> {
  const tools: VendorToolResult[] = [];
  for (const { row: listed, manifest } of (await installedWithManifests(ctx.tx, runtime)).tools) {
    const ids = new Set(vendorProviders(manifest, vendor).map((p) => p.id));
    if (ids.size === 0) continue;
    await lockTool(ctx.tx, listed.toolId);
    const row = await requireRow(ctx.tx, listed.toolId);
    const conns = await readToolConnections(ctx.tx, row);
    const mine = conns.filter((c) => ids.has(c.providerId));
    if (mine.length === 0) continue;
    const own = new Set<string>();
    for (const c of mine) if (await credentialExists(ctx.tx, toolCredentialName(row.toolId, c.providerId))) own.add(c.providerId);
    const view = own.size === mine.length ? await viewOf(ctx.tx, row, manifest) : await saveRow(ctx, row, manifest, { settings: settingsOf(row) }, conns);
    for (const c of mine) {
      const v = view.connections.find((x) => x.providerId === c.providerId);
      tools.push({ toolId: row.toolId, providerId: c.providerId, state: v?.state ?? 'skipped', message: v ? v.message : null, ownKey: own.has(c.providerId) });
    }
  }
  return { vendor, tools };
}

/**
 * `tools.acknowledge_risk`: a person records that they accept the risk of a `risk: high`
 * provider of an installed tool. Then `tools.configure` may choose it. Re-derives the states
 * when that provider is already connected (e.g. paused after an upgrade).
 */
export async function acknowledgeToolRisk(
  ctx: ActionCtx,
  rt: ToolRuntime,
  input: { id: string; providerId: string },
): Promise<{ toolId: string; providerId: string; acknowledgedAt: Date; acknowledgedBy: string; created: boolean; state: ToolStatusView['state'] }> {
  assertNotBuiltin(input.id);
  await lockTool(ctx.tx, input.id);
  const row = await requireRow(ctx.tx, input.id);
  const manifest = await readInstalledManifest(toolDir(rt, row.toolId, row.version));
  const ack = await acknowledgeRisk(ctx, manifest, row.version, input.providerId);
  const conns = await readToolConnections(ctx.tx, row);
  const view = conns.some((c) => c.providerId === input.providerId)
    ? await saveRow(ctx, row, manifest, { settings: settingsOf(row) }, conns)
    : await viewOf(ctx.tx, row, manifest);
  return { ...ack, state: view.state };
}

export async function setToolPaused(
  ctx: ActionCtx,
  rt: ToolRuntime,
  input: { id: string },
  paused: boolean,
): Promise<ToolStatusView> {
  assertNotBuiltin(input.id);
  await lockTool(ctx.tx, input.id);
  const row = await requireRow(ctx.tx, input.id);
  const manifest = await readInstalledManifest(toolDir(rt, row.toolId, row.version));
  const s = settingsOf(row);
  // Resuming allows nothing new, so it would answer as done and leave the tool paused.
  if (!paused && s.reapproval && !updatesAtOnce(ctx.principal, false)) throw newPermissionsError(s, manifest);
  if (!paused && s.reapproval) throw new ZtrError('conflict', `${manifest.name} asks for new permissions. Allow them in the web app: Settings, Tools & integrations, Connect.`);
  const view = await saveRow(ctx, row, manifest, { settings: { ...s, pausedByUser: paused } });
  await ctx.emit(paused ? 'tool.paused' : 'tool.resumed', { toolId: row.toolId, state: view.state });
  return view;
}

/** How an update hears that the transaction it is part of was saved, or was not. */
export interface UpdateEnds {
  afterCommit(fn: () => unknown): void;
  afterRollback(fn: () => unknown): void;
}

/** Core repeats an update that a stopped server left open (update-recovery.ts). No action sets this. */
export interface UpdateRepeat {
  ends: UpdateEnds;
  /** Exactly this package: nobody asked for another one. */
  checksum: string;
  /** Limit on each statement that changes the tables. */
  stepMs: number;
}

const inOneLine = (err: unknown): string => String(redact((err as Error)?.message ?? 'unknown error')).replace(/\s+/g, ' ');

/**
 * Takes care of what an update has outside the database, on every way it can end. Registered before the first
 * change, because a caller that cannot tell the end is refused by `ends`.
 */
function beginUpdate(tx: Tx, rt: ToolRuntime, id: string, version: string, ends: UpdateEnds) {
  const key = updateKey(rt, id);
  let close!: () => void;
  const running: RunningUpdate = { tx, closed: new Promise<void>((r) => (close = r)), overtaken: false };
  let over = false;
  const once = async (fn: () => Promise<void>): Promise<void> => {
    if (over) return;
    over = true;
    try {
      await fn();
    } finally {
      if (runningUpdates.get(key) === running) runningUpdates.delete(key);
      close();
    }
  };
  const update = {
    files: undefined as Fetched | undefined,
    swap: undefined as (() => void) | undefined,
    /** The version was saved earlier and only its code is still to come: nothing of it is ever taken back. */
    saved: false,
    /** Files and marker as before the update. Without the marker the next start does not install it by itself. */
    undo: () =>
      once(async () => {
        if (running.overtaken || update.saved) return;
        const kept = (what: string) => (err: unknown) => console.error(`[tools] ${id}: ${what} of the failed update to ${version} could not be taken back: ${inOneLine(err)}`);
        if (update.files) await undoFetched(rt, update.files).catch(kept('the files'));
        await removeUpdateMarker(rt, id).catch(kept('the marker'));
      }),
  };
  ends.afterCommit(() =>
    once(async () => {
      try {
        update.swap?.();
      } catch (err) {
        // Saved, so there is no way back: the marker stays, and the next start loads the new code.
        console.error(`[tools] ${id}: version ${version} is installed, but its code did not start: ${inOneLine(err)}. The version before it runs until the next restart`);
        return;
      }
      if (update.files) await settleFetched(update.files);
      if (!running.overtaken) await removeUpdateMarker(rt, id);
    }),
  );
  ends.afterRollback(() => update.undo());
  runningUpdates.set(key, running);
  return update;
}

/** The installed version is saved, but its code could not be swapped in: the version before it still runs. */
async function awaitsRestart(rt: ToolRuntime, row: InstallRow): Promise<boolean> {
  if (runningUpdates.has(updateKey(rt, row.toolId))) return false;
  return (await openUpdateMarkers(rt)).some(
    (m) => m.toolId === row.toolId && m.workspaceId === row.workspaceId && m.to === row.version && m.checksum === row.checksum,
  );
}

/**
 * Updates a tool so that it is never left half done. In this order: a marker on disk; the new files, checked;
 * proof that their code loads (nothing is swapped yet); the tables, in one owner transaction; the install row.
 * Once the caller's transaction is saved: the running code, the replaced files, the marker. An error before that,
 * or a rollback of the caller's transaction later, takes files and marker back and leaves the old version as it
 * was; only new tables may stay, which the old version does not look at and the next try skips. A server that
 * stops in between finds the marker at its next start (`finishStoppedUpdates`). Every failure leaves one line in
 * the log.
 *
 * No provider is asked: a vendor that is down says nothing about the new version, and must not keep
 * a fix from being installed. Every connection keeps its last result and its state, and the health
 * job reports a vendor that fails.
 *
 * An install whose files are missing (a backup restored on a new server) gets them again the same way,
 * also at the same version.
 */
export async function upgradeTool(
  ctx: ActionCtx,
  rt: ToolRuntime,
  /** `onlyInstalled`: nobody was asked, because there was nothing newer. A version that came since is refused. */
  input: { id: string; version?: string | undefined; onlyInstalled?: boolean },
  loader?: Pick<LifecycleLoader, 'prepare'>,
  repeat?: UpdateRepeat,
): Promise<ToolStatusView> {
  assertNotBuiltin(input.id);
  await lockToolFiles(ctx.tx, rt, input.id);
  const row = await requireRow(ctx.tx, input.id);
  const ends = repeat?.ends ?? { afterCommit: (fn) => afterCommit(ctx, fn), afterRollback: (fn) => afterRollback(ctx, fn) };
  const oldDir = toolDir(rt, row.toolId, row.version);
  const logged = <E>(wanted: string, err: E): E => {
    console.error(`[tools] ${row.toolId}: update from ${row.version} to ${wanted} failed: ${inOneLine(err)}`);
    return err;
  };
  // A manifest this core cannot read at all (written for an older tool API) makes the install
  // stale: it is replaced from the registry, and with no baseline to compare authority against,
  // the new version waits for re-approval. The same goes for one whose files are missing.
  let missing = false;
  const oldManifest = await readInstalledManifest(oldDir).catch((err: unknown) => {
    missing = isFilesMissing(err);
    if (missing || (err instanceof ZtrError && err.code === 'tool_incompatible')) return null;
    throw err;
  });
  let v: ReturnType<typeof pickVersion>['v'];
  let loaded: Awaited<ReturnType<typeof loadIndex>>;
  try {
    loaded = await loadIndex(rt);
    assertInstallable(loaded);
    const picked = pickVersion(loaded.index, input.id, input.version);
    v = picked.v;
    if (input.onlyInstalled && compareVersions(v.version, row.version) > 0) {
      throw new ZtrError('conflict', `A new version of ${picked.mod.name} came out just now. Nothing was changed. Ask for the update again.`);
    }
    if (repeat && v.sha256 !== repeat.checksum) {
      throw new ZtrError('conflict', `the list has another package for ${v.version} than the one this update began with`);
    }
  } catch (err) {
    throw logged(input.version ?? 'the newest version', err);
  }
  // Files this core cannot load (`tool_incompatible`): reinstall from the registry, even at the same version.
  // `lost`: the files are missing, or were and another workspace fetched them again.
  const stopped = (repeat !== undefined && v.version === row.version) || settingsOf(row).loadFailed === UPDATE_STOPPED;
  const lost = missing || pausedForFiles(settingsOf(row)) || (await filesOfAnotherPackage(row, oldDir, stopped));
  const stale =
    oldManifest === null ||
    lost ||
    stopped ||
    settingsOf(row).incompatible;
  if (v.version === row.version && !stale && oldManifest) {
    if (loader && (await awaitsRestart(rt, row))) {
      const next = await loader.prepare(input.id, row.version).catch((err: unknown) => {
        throw logged(row.version, err);
      });
      Object.assign(beginUpdate(ctx.tx, rt, input.id, row.version, ends), { swap: next.swap, saved: true });
    }
    return viewOf(ctx.tx, row, oldManifest);
  }
  if (compareVersions(v.version, row.version) < 0) {
    throw logged(v.version, new ZtrError('conflict', `tool "${input.id}" is at ${row.version}; downgrading to ${v.version} is not supported`));
  }
  // Same version: the stale files are replaced by a fresh copy of the package; put back on failure.
  const reinstall = v.version === row.version;

  const fail = (err: unknown): ZtrError => {
    logged(v.version, err);
    const e = err instanceof ZtrError ? err : new ZtrError('unavailable', (err as Error).message);
    return new ZtrError(e.code, `upgrade of ${input.id} to ${v.version} failed: ${e.message}`, e.details);
  };
  const schemaName = toolSchemaName(input.id);
  let update: ReturnType<typeof beginUpdate>;
  try {
    update = beginUpdate(ctx.tx, rt, input.id, v.version, ends);
  } catch (err) {
    throw fail(err);
  }
  try {
    await writeUpdateMarker(rt, { workspaceId: ctx.workspaceId, toolId: input.id, from: row.version, to: v.version, checksum: v.sha256 });
    const f = await fetchTool(rt, input.id, v.version, {
      fresh: reinstall && (missing || !lost),
      keepReplaced: true,
      unused: () => unusedElsewhere(ctx, rt, input.id),
      // The list the marker was written from, not a second look at it.
      list: async () => loaded,
    });
    update.files = f;
    if (loader) update.swap = (await loader.prepare(input.id, v.version)).swap;
    else await importToolEntry(f.dir, f.manifest);
    const schemaVersion = await rt.ownerDb.transaction(async (otx) => {
      if (repeat) await otx.execute(sql`select set_config('statement_timeout', ${String(repeat.stepMs)}, true)`);
      const n = await runToolMigrations(otx, schemaName, f.dir);
      await assertSchemaConforms(otx, schemaName);
      return n;
    });
    const cur = settingsOf(row);
    const { allowed: allowedBefore, ...prev }: InstallSettings = withoutLoadFailure({ ...cur, incompatible: false });
    // The loader's pause goes, and with it the failed "check" it wrote into the install row. What the
    // provider's own last check said is still in the connection's row. Without that (an install from
    // before connections, or saved while it was paused) the connection counts as working: the health job
    // looks at active connections only, so anything else would wait for a person for ever.
    const pausedByLoader = cur.incompatible || cur.loadFailed !== undefined || lost;
    const loaderMark = (m: string | null): boolean =>
      m !== null &&
      (m.startsWith('tool_incompatible: ') || m === NEEDS_UPGRADE || m === UPDATE_STOPPED || m.startsWith('failed to load: ') || m.includes(FILES_MISSING));
    const c = schema.toolConnection;
    const stored = pausedByLoader ? await ctx.tx.select().from(c).where(eq(c.toolId, row.toolId)) : [];
    const withOwnResult = (conn: ToolConnectionData): ToolConnectionData => {
      if (!pausedByLoader || !loaderMark(conn.lastMessage)) return conn;
      const own = stored.find((x) => x.providerId === conn.providerId);
      if (!own || loaderMark(own.lastMessage)) return { ...conn, lastCheck: 'ok', lastMessage: null };
      return { ...conn, lastCheck: own.lastCheck, lastMessage: own.lastMessage, failedChecks: own.failedChecks };
    };
    // What lost files were allowed to do is only known when the new ones are of the same package.
    const approved = lost ? (row.checksum === f.sha256 ? f.manifest : null) : oldManifest;
    // While an earlier update still waits, its files were never allowed: what counts is what was before it.
    const allowed = prev.reapproval ? (allowedBefore ?? null) : approved && authorityOf(approved);
    const reapproval = allowed === null || permissionWords(newAuthority(allowed, f.manifest)).length > 0;
    // Connections whose provider the new version no longer has (or runs as a sidecar) go; when
    // the default goes, the next connection takes its place.
    const runnable = (id: string) => f.manifest.providers.some((p) => p.id === id && p.mode !== 'sidecar');
    const conns = (await readToolConnections(ctx.tx, row)).map(withOwnResult);
    const kept = conns.filter((x) => runnable(x.providerId));
    const tool: InstallSettings = { ...prev, reapproval, ...(reapproval ? { allowed } : {}) };
    let defConn = kept.find((x) => x.providerId === row.providerId) ?? (row.providerId ? null : undefined);
    if (defConn === null) defConn = await nextDefault(ctx.tx, tool, f.manifest, kept);
    const provider = f.manifest.providers.find((p) => p.id === defConn?.providerId && p.mode !== 'sidecar');
    const s: InstallSettings = provider ? tool : withoutDefault(tool);
    for (const gone of conns.filter((x) => !runnable(x.providerId))) {
      await ctx.tx.delete(c).where(and(eq(c.toolId, row.toolId), eq(c.providerId, gone.providerId)));
    }
    const view = await saveRow(
      ctx,
      row,
      f.manifest,
      {
        version: f.manifest.version,
        schemaVersion,
        checksum: f.sha256,
        providerId: provider?.id ?? null,
        ...(provider && provider.mode !== 'sidecar' ? { mode: provider.mode } : {}),
        settings: s,
      },
      kept,
    );
    await ctx.emit('tool.upgraded', {
      toolId: input.id,
      from: row.version,
      to: f.manifest.version,
      state: view.state,
      reapproval,
      ...(reinstall ? { reinstalled: true } : {}),
    });
    return view;
  } catch (err) {
    // At once, not only when the caller's transaction ends: what follows in it finds the old files again.
    await update.undo();
    throw fail(err);
  }
}

/**
 * Removes the install for this workspace and cancels its queued/running jobs. The tool's
 * actions then refuse with `tool_inactive` (the executor reads `tool_install`). Without
 * `purgeData` the schema, its rows and the credential stay (so `privacy.export_person` still
 * finds them); with it the credential and this workspace's rows go, and the schema and files
 * are dropped once no other workspace has the tool installed. `email` is refused (`conflict`,
 * reason `mailbox_connected`) while a mailbox is active. A module that waits for new permissions is removed only by
 * a person (`conflict`, reason `new_permissions`).
 */
export async function uninstallTool(
  ctx: ActionCtx,
  rt: ToolRuntime,
  input: { id: string; purgeData: boolean },
  loader?: LifecycleLoader,
): Promise<{ id: string; uninstalled: boolean; purged: boolean }> {
  assertNotBuiltin(input.id);
  await lockToolFiles(ctx.tx, rt, input.id);
  // `email`: refused while a mailbox is connected (the core transports register through it).
  await assertEmailUninstallable(ctx.tx, input.id);
  const row = await getRow(ctx.tx, input.id);
  if (row) await assertMayRemoveWaiting(ctx, rt, row);
  // Read before the install row goes (its connections go with it).
  const conns = row ? await readToolConnections(ctx.tx, row) : [];
  if (row) {
    // Left open, the next start would make this update on whatever is installed by then.
    const open = (await openUpdateMarkers(rt)).find((m) => m.toolId === row.toolId && m.workspaceId === row.workspaceId);
    if (open) afterCommit(ctx, () => dropUpdate(rt, open, row));
    const j = schema.toolJob;
    await ctx.tx
      .update(j)
      .set({ state: 'cancelled', updatedAt: ctx.now() })
      .where(and(eq(j.toolId, input.id), inArray(j.state, ['queued', 'running'])));
    await ctx.tx.delete(schema.toolInstall).where(eq(schema.toolInstall.id, row.id));
  }
  if (!input.purgeData) {
    if (row) await ctx.emit('tool.uninstalled', { toolId: input.id, version: row.version, purged: false });
    // Installed nowhere else: drop the runtime wiring, keep the privacy hooks (the schema stays).
    if (row && loader && (await otherInstalls(ctx, rt, input.id)) === 0) loader.unloadUnused(input.id, true);
    return { id: input.id, uninstalled: row !== undefined, purged: false };
  }

  // The key of every connected provider (and the one the install row names).
  const names = new Set([...(row ? [settingsOf(row).credentialName] : []), ...conns.map((c) => c.credentialName)]);
  for (const name of names) if (name) await deleteCredential(ctx.tx, name);
  // The provider's key-value store (`tool_kv`, ProviderCtx.store) of this workspace.
  await ctx.tx.delete(schema.toolKv).where(eq(schema.toolKv.toolId, input.id));
  // Risk acknowledgements of its providers: a reinstall asks the person again.
  await ctx.tx.delete(schema.toolRiskAck).where(eq(schema.toolRiskAck.toolId, input.id));
  const schemaName = toolSchemaName(input.id);
  // The schema and files go only when no other workspace has the tool installed and no row of
  // another workspace is left in it (one may have uninstalled keeping its data). Otherwise only
  // this workspace's rows are deleted (RLS scopes each delete).
  const tables = await schemaTables(ctx.tx, schemaName);
  const others = await otherInstalls(ctx, rt, input.id);
  const drop = others === 0 && (await otherWorkspaceRows(ctx, rt, schemaName, tables)) === 0;
  if (drop) {
    await rt.ownerDb.transaction(async (otx) => {
      await otx.execute(sql`drop schema if exists ${sql.identifier(schemaName)} cascade`);
    });
    await removeToolFiles(rt, input.id);
  } else {
    for (const table of tables) {
      await ctx.tx.execute(sql`delete from ${sql.identifier(schemaName)}.${sql.identifier(table)}`);
    }
  }
  await ctx.emit('tool.uninstalled', { toolId: input.id, version: row?.version ?? null, purged: true });
  // Schema and files are gone: nothing of the tool stays loaded, privacy hooks included. Rows
  // another workspace kept stay reachable for its privacy export.
  if (loader && drop) loader.unloadUnused(input.id, false);
  else if (loader && others === 0) loader.unloadUnused(input.id, true);
  return { id: input.id, uninstalled: row !== undefined, purged: true };
}

/**
 * Removes a module with its parts (`uninstallTool` for each), with `purgeData` the data of all of them. Whatever
 * speaks against it is looked for in all of them before the first one goes. A part is not removed alone.
 */
export async function uninstallModule(
  ctx: ActionCtx,
  rt: ToolRuntime,
  input: { id: string; purgeData: boolean },
  loader?: LifecycleLoader,
): Promise<{ id: string; uninstalled: boolean; purged: boolean }> {
  const whole = moduleOf(input.id);
  if (whole !== input.id) {
    const [name, wholeName] = await toolNames(rt, [input.id, whole]);
    throw new ZtrError('conflict', `${name} is part of ${wholeName} and is not removed alone. Disconnect it, or remove ${wholeName}.`, { reason: 'part_of_module', partOf: whole });
  }
  const members = moduleMembers(whole);
  if (members.length > 1) {
    await lockModule(ctx.tx, whole);
    for (const id of members) {
      const row = await getRow(ctx.tx, id);
      if (row) await assertMayRemoveWaiting(ctx, rt, row);
    }
  }
  let uninstalled = false;
  for (const id of members) uninstalled = (await uninstallTool(ctx, rt, { ...input, id }, loader)).uninstalled || uninstalled;
  return { id: whole, uninstalled, purged: input.purgeData };
}

/** Ends an update that was left open, for an install (`row`) that is gone: its marker and what a reinstall moved aside. */
async function dropUpdate(rt: ToolRuntime, open: UpdateMarker, row: InstallRow): Promise<void> {
  // The lock again: the one of the uninstall went with its commit, and the next update writes a marker of its own.
  await rt.ownerDb.transaction(async (otx) => {
    await lockToolFiles(otx, rt, open.toolId);
    if (!(await openUpdateMarkers(rt)).some((m) => m.toolId === open.toolId && m.workspaceId === open.workspaceId && m.checksum === open.checksum)) return;
    const saved = row.version === open.to && row.checksum === open.checksum;
    if (!saved && (await installsElsewhere(rt, open.workspaceId, open.toolId)) !== 0) await restoreReplaced(rt, open.toolId, open.to, open.checksum);
    await dropReplaced(rt, open.toolId, open.to);
    await removeUpdateMarker(rt, open.toolId);
  });
}

/**
 * Rows of other workspaces left in the tool's tables, counted as the owner role (which sees
 * every workspace), or null when it cannot see them all (then the schema is never dropped).
 */
async function otherWorkspaceRows(ctx: ActionCtx, rt: ToolRuntime, schemaName: string, tables: string[]): Promise<number | null> {
  return rt.ownerDb.transaction(async (otx) => {
    const role = await otx.execute<{ sees_all: boolean }>(
      sql`select (rolsuper or rolbypassrls) as sees_all from pg_roles where rolname = current_user`,
    );
    if (!role.rows[0]?.sees_all) return null;
    let n = 0;
    for (const table of tables) {
      const col = await otx.execute<{ n: number }>(
        sql`select count(*)::int as n from information_schema.columns where table_schema = ${schemaName} and table_name = ${table} and column_name = 'workspace_id'`,
      );
      // A table without a workspace column cannot tell whose rows it holds: count them all.
      const scoped = Number(col.rows[0]?.n ?? 0) > 0;
      const res = await otx.execute<{ n: number }>(
        scoped
          ? sql`select count(*)::int as n from ${sql.identifier(schemaName)}.${sql.identifier(table)} where workspace_id is distinct from ${ctx.workspaceId}`
          : sql`select count(*)::int as n from ${sql.identifier(schemaName)}.${sql.identifier(table)}`,
      );
      n += Number(res.rows[0]?.n ?? 0);
    }
    return n;
  });
}

/** No other workspace has `id` installed; false also when nobody can tell. */
async function unusedElsewhere(ctx: ActionCtx, rt: ToolRuntime, id: string): Promise<boolean> {
  return (await otherInstalls(ctx, rt, id)) === 0;
}

const otherInstalls = (ctx: ActionCtx, rt: ToolRuntime, id: string): Promise<number | null> => installsElsewhere(rt, ctx.workspaceId, id);

/**
 * How many workspaces other than `workspaceId` have `id` (at `version`) installed, or null when the owner role
 * cannot see every workspace's rows (then nobody can tell that the tool is unused).
 */
export async function installsElsewhere(rt: ToolRuntime, workspaceId: string, id: string, version?: string): Promise<number | null> {
  const t = schema.toolInstall;
  return rt.ownerDb.transaction(async (otx) => {
    const role = await otx.execute<{ sees_all: boolean }>(
      sql`select (rolsuper or rolbypassrls) as sees_all from pg_roles where rolname = current_user`,
    );
    if (!role.rows[0]?.sees_all) return null;
    const res = await otx
      .select({ n: sql<number>`count(*)::int` })
      .from(t)
      .where(and(eq(t.toolId, id), ne(t.workspaceId, workspaceId), ...(version === undefined ? [] : [eq(t.version, version)])));
    return res[0]?.n ?? 0;
  });
}

/** Why an install without a readable manifest is paused: the loader's stored reason, else missing files. */
function unreadableReason(row: InstallRow): string {
  return row.state === 'paused' && row.reason ? row.reason : FILES_MISSING;
}

/**
 * Status of an install whose manifest this core cannot read (built for an older tool API: the stored
 * reason, the loader's "needs an upgrade") or whose files are missing (`missing`): no providers.
 */
function unreadableView(row: InstallRow, conns: ToolConnectionData[], missing: boolean): ToolStatusView {
  const s = settingsOf(row);
  return {
    id: row.toolId,
    name: row.toolId,
    version: row.version,
    schemaVersion: row.schemaVersion,
    state: 'paused',
    reason: missing ? FILES_MISSING : (row.reason ?? NEEDS_UPGRADE),
    providerId: row.providerId,
    mode: row.providerId ? row.mode : null,
    credentialName: s.credentialName,
    healthCheckedAt: row.healthCheckedAt,
    lastError: missing ? FILES_MISSING : s.lastCheck === 'failed' ? s.lastMessage : NEEDS_UPGRADE,
    recommendedProviderId: null,
    providers: [],
    connections: storedConnectionViews(conns, row.providerId),
  };
}

function builtinStatus(id: string): ToolStatusView {
  const m = BUILTIN_MANIFESTS.find((b) => b.id === id)!;
  return {
    id: m.id,
    name: m.name,
    version: m.version,
    schemaVersion: null,
    state: 'active',
    reason: 'built into the core',
    providerId: 'builtin',
    mode: 'code',
    credentialName: null,
    healthCheckedAt: null,
    lastError: null,
    recommendedProviderId: recommendedOf(m),
    providers: providerViews(m),
    connections: [],
  };
}

export async function toolStatus(ctx: ActionCtx, rt: ToolRuntime, input: { id: string }): Promise<ToolStatusView> {
  if (isBuiltinTool(input.id)) return builtinStatus(input.id);
  const row = await getRow(ctx.tx, input.id);
  if (row) {
    const dir = toolDir(rt, row.toolId, row.version);
    let missing = false;
    const manifest = await readInstalledManifest(dir).catch((err: unknown) => {
      missing = isFilesMissing(err);
      // Missing, or written for an older tool API and unreadable by this core: report the stored row.
      if (missing || (err instanceof ZtrError && err.code === 'tool_incompatible')) return null;
      throw err;
    });
    if (!manifest) return unreadableView(row, await readToolConnections(ctx.tx, row), missing);
    const view = await viewOf(ctx.tx, row, manifest);
    const schema = await settingsSchemaOf(dir, manifest);
    // Each connection's own settings (a provider card shows what was saved for that provider).
    const own = new Map((await readToolConnections(ctx.tx, row)).map((c) => [c.providerId, visibleSettings(c.settings, schema)]));
    return {
      ...view,
      ...((await awaitsRestart(rt, row))
        ? { lastError: `Version ${row.version} is installed, but the version before it is still running. The new one starts with the next restart of ProjectZTR.` }
        : {}),
      connections: view.connections.map((c) => ({ ...c, settings: own.get(c.providerId) ?? null })),
      settings: visibleSettings(settingsOf(row).values, schema),
    };
  }
  const { index } = await loadIndex(rt);
  const mod = index.tools.find((m) => m.id === input.id);
  if (!mod) throw new ZtrError('not_found', `tool "${input.id}" is not in the registry`);
  return {
    id: mod.id,
    name: mod.name,
    version: null,
    schemaVersion: null,
    state: 'available',
    reason: 'not installed',
    providerId: null,
    mode: null,
    credentialName: null,
    healthCheckedAt: null,
    lastError: null,
    recommendedProviderId: recommendedOf(null, mod),
    providers: [],
    connections: [],
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The settings JSON Schema an installed manifest points at (`settings.$ref`, a path inside the
 * tool directory). A missing, unreadable or escaping reference yields null.
 */
async function settingsSchemaOf(dir: string, manifest: ManifestV1 | null): Promise<Record<string, unknown> | null> {
  const ref = manifest?.settings?.$ref;
  if (!ref) return null;
  const root = resolve(dir);
  const file = resolve(root, ref);
  if (!file.startsWith(root + sep)) return null;
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** An install's state (null without a readable manifest) and its connections, for `tools.list`. */
async function installedConnections(
  tx: Tx,
  row: InstallRow,
  manifest: ManifestV1 | null,
): Promise<{ state: { state: ToolStatusView['state']; reason: string } | null; connections: ConnectionView[]; newPermissions: string[] | null }> {
  const conns = await readToolConnections(tx, row);
  if (!manifest) return { state: null, connections: storedConnectionViews(conns, row.providerId), newPermissions: null };
  const s = settingsOf(row);
  const live = await liveConnections(tx, row.providerId, s, manifest, conns);
  return { state: await toolState(tx, row, s, manifest, live), connections: connectionViews(live, row.providerId), newPermissions: newPermissionsOf(s, manifest) };
}

/**
 * A tool's group, icon and provider logos for `tools.list`. Logos come from the index entry first
 * (inline `data:` URLs, always as current as the deployed image), so a new or corrected logo shows
 * without a tool version bump or upgrade; an installed manifest's own logo file (served by core) is
 * the fallback for a tool or provider the index has no logo for. The group prefers the manifest.
 */
export function brandingOf(
  manifest: ManifestV1 | null,
  version: string | null,
  indexed: Pick<IndexTool, 'category' | 'logo' | 'providers'> | null,
): Pick<ToolListItem, 'category' | 'logo' | 'brands'> {
  const fromFile = (path: string | undefined) => (manifest && version !== null ? installedLogoUrl(manifest.id, version, path) : null);
  const indexedProvider = (id: string) => indexed?.providers.find((p) => p.id === id);
  // Card copy and prices, like logos, come from the index first: a corrected line or price shows
  // without a tool upgrade.
  const brands: Brand[] = manifest
    ? manifest.providers.map((p) => {
        const ix = indexedProvider(p.id);
        return {
          providerId: p.id,
          name: p.name,
          logo: ix?.logo ?? fromFile(p.logo) ?? null,
          vendor: providerVendor(p),
          needsKey: p.auth?.type === 'api_key',
          shortName: ix?.shortName ?? p.shortName ?? null,
          tagline: ix?.tagline ?? p.tagline ?? null,
          listPrice: ix?.listPrice ?? p.listPrice ?? null,
          signupUrl: p.signupUrl ?? ix?.signupUrl ?? null,
          // An index that lists the provider decides alone: an old install must not keep a dropped pick.
          recommendedReason: (ix ? ix.recommendedReason : p.recommendedReason) ?? null,
        };
      })
    : (indexed?.providers ?? []).map((p) => ({
        providerId: p.id,
        name: p.name,
        logo: p.logo ?? null,
        vendor: p.vendor,
        needsKey: p.needsKey,
        shortName: p.shortName ?? null,
        tagline: p.tagline ?? null,
        listPrice: p.listPrice ?? null,
        signupUrl: p.signupUrl ?? null,
        recommendedReason: p.recommendedReason ?? null,
      }));
  return {
    category: manifest?.category ?? indexed?.category ?? DEFAULT_TOOL_CATEGORY,
    logo: indexed?.logo ?? fromFile(manifest?.logo) ?? null,
    brands,
  };
}

const partOf = (id: string): { partOf?: string } => (moduleOf(id) === id ? {} : { partOf: moduleOf(id) });

/**
 * Every index tool merged with this workspace's installs (plus installs no longer listed), whether installs from the
 * registry are allowed (and why not), whether other workspaces share this server, and which list this is: from when,
 * and whether it came with this version or was found since.
 */
export async function listToolsDetailed(
  ctx: ActionCtx,
  rt: ToolRuntime,
): Promise<{
  modules: ToolListItem[];
  registryTrusted: boolean;
  registryUntrustedReason: string | null;
  severalWorkspaces: boolean;
  list: { date: string | null; source: 'image' | 'live'; old: boolean };
}> {
  const loaded = await loadIndex(rt);
  const { index } = loaded;
  const rows = await ctx.tx.select().from(schema.toolInstall);
  const byId = new Map(rows.filter((r) => !isBuiltinTool(r.toolId)).map((r) => [r.toolId, r]));
  const out: ToolListItem[] = [];
  for (const mod of index.tools) {
    if (isBuiltinTool(mod.id)) continue; // the core's own entry below wins
    const row = byId.get(mod.id);
    byId.delete(mod.id);
    const manifest = row ? await readInstalledManifest(toolDir(rt, row.toolId, row.version)).catch(() => null) : null;
    const cs = row ? await installedConnections(ctx.tx, row, manifest) : null;
    const st = cs?.state ?? null;
    // What an install or upgrade would bring: never a version for another core, never an older one.
    const newest = newestForCore(mod.versions)?.version ?? null;
    const latestVersion = newest !== null && row && compareVersions(newest, row.version) < 0 ? row.version : newest;
    const unfit = mod.versions.length > 0 && newest === null;
    out.push({
      id: mod.id,
      name: mod.name,
      ...partOf(mod.id),
      summary: mod.summary,
      kind: mod.kind,
      provides: mod.provides,
      state: st?.state ?? (row ? 'paused' : 'available'),
      reason: st?.reason ?? (row ? unreadableReason(row) : unfit ? 'no version works with this version of ProjectZTR yet' : 'not installed'),
      version: row?.version ?? null,
      latestVersion,
      recommendedProviderId: recommendedOf(manifest, mod),
      providers: row ? providerViews(manifest, row.version) : [],
      connections: cs?.connections ?? [],
      settingsSchema: row ? await settingsSchemaOf(toolDir(rt, row.toolId, row.version), manifest) : null,
      status: mod.status,
      source: 'registry',
      ...brandingOf(manifest, row?.version ?? null, mod),
      newPermissions: cs?.newPermissions ?? null,
    });
  }
  for (const row of byId.values()) {
    const manifest = await readInstalledManifest(toolDir(rt, row.toolId, row.version)).catch(() => null);
    const cs = await installedConnections(ctx.tx, row, manifest);
    const st = cs.state;
    out.push({
      id: row.toolId,
      name: manifest?.name ?? row.toolId,
      ...partOf(row.toolId),
      summary: manifest?.summary ?? '',
      kind: manifest?.kind ?? 'embedded',
      provides: manifest?.provides ?? [],
      state: st?.state ?? 'paused',
      reason: st?.reason ?? unreadableReason(row),
      version: row.version,
      latestVersion: null,
      recommendedProviderId: recommendedOf(manifest),
      providers: providerViews(manifest, row.version),
      connections: cs.connections,
      settingsSchema: await settingsSchemaOf(toolDir(rt, row.toolId, row.version), manifest),
      status: 'published',
      source: 'registry',
      ...brandingOf(manifest, row.version, null),
      newPermissions: cs.newPermissions,
    });
  }
  for (const m of BUILTIN_MANIFESTS) {
    out.push({
      id: m.id,
      name: m.name,
      summary: m.summary,
      kind: m.kind,
      provides: m.provides,
      state: 'active',
      reason: 'built into the core',
      version: m.version,
      latestVersion: m.version,
      recommendedProviderId: recommendedOf(m),
      providers: providerViews(m),
      connections: [],
      settingsSchema: null,
      status: 'published',
      source: 'core',
      ...brandingOf(m, null, null),
    });
  }
  const workspaces = await ctx.tx.select({ id: schema.organization.id }).from(schema.organization).limit(2);
  return {
    modules: out,
    registryTrusted: loaded.trusted,
    registryUntrustedReason: loaded.untrustedReason ?? null,
    severalWorkspaces: workspaces.length > 1,
    list: { ...listAge(index.generatedAt, ctx.now()), source: loaded.source },
  };
}
