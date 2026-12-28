// Tool health (queue `toolHealth`, every 15 min). The scheduled job carries
// no workspace and fans out one job per workspace; each per-workspace job runs `check()` for
// every active connection (one per connected provider of a tool), and for every connection it
// paused itself. A connection is paused only after HEALTH_PAUSE_AFTER consecutive failed
// scheduled checks (one blip does not pause it); a connection the health job paused is checked
// again on every run and reactivated when the check passes. The tool's state follows its
// connections (active while one is). A tool a person paused (or that waits for re-approval, or
// whose files cannot load) is left alone.
//
// A check that costs money (`checkCost`) is not run for a working connection: its key is checked when it is saved
// and when somebody asks. One this job paused is looked at again once a day.
//
// A vendor can take many seconds to answer. Nothing is locked meanwhile, so a person can save a key or
// update the tool; an answer about a connection that changed after the check began is dropped.
import { asc, eq, inArray } from 'drizzle-orm';
import type { PgBoss } from 'pg-boss';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { providerVendor, type ManifestV1, type ToolDef } from '@ztr/sdk';
import { AI_CREDENTIAL } from '../ai/service.js';
import { emitEvent } from '../registry/events.js';
import { assertWorkspacePayload } from '../jobs/boss.js';
import { QUEUES } from '../jobs/queues.js';
import { importToolEntry, toolDir, readInstalledManifest, type ToolRuntime } from './install.js';
import {
  HEALTH_PAUSE_AFTER,
  InstallSettings,
  connectionHealthPaused,
  readToolConnections,
  requiresAi,
  runProviderCheck,
  saveToolConnections,
  toolCredentialName,
  tryLockTool,
  vendorCredentialName,
  type ToolConnectionData,
} from './lifecycle.js';

export { HEALTH_PAUSE_AFTER };

export interface HealthDeps {
  db: Db;
  modules: ToolRuntime;
  clock?: { now(): Date };
}

export interface ToolHealthPayload {
  workspaceId: string;
}

const PAID_RECHECK_MS = 24 * 3_600_000;

/** Whether this run leaves the connection out because its check costs money. */
function paidCheckWaits(deps: HealthDeps, def: ToolDef, conn: ToolConnectionData): boolean {
  if (!def.providers[conn.providerId]?.checkCost) return false;
  const now = (deps.clock?.now() ?? new Date()).getTime();
  return !connectionHealthPaused(conn) || now - (conn.healthCheckedAt?.getTime() ?? 0) < PAID_RECHECK_MS;
}

/** A tool-level pause the health job leaves alone. */
const pausedAsWhole = (s: InstallSettings) => s.pausedByUser || s.reapproval || s.incompatible || !!s.loadFailed;

/** Whether the health job checks this connection: active, or paused by the health job itself. */
const due = (c: ToolConnectionData) => c.state === 'active' || (c.state === 'failed' && connectionHealthPaused(c));

/** Checks each active (or health-paused) connection of one workspace, one after the other; `checked` counts the answers that were saved. */
export async function runToolHealth(
  deps: HealthDeps,
  payload: ToolHealthPayload,
): Promise<{ checked: number; paused: number; resumed: number }> {
  const { workspaceId } = payload;
  const t = schema.toolInstall;
  const candidates = await withWorkspace(deps.db, workspaceId, async (tx) => {
    const out: { toolId: string; providerId: string }[] = [];
    for (const row of await tx.select().from(t)) {
      if (pausedAsWhole(InstallSettings.parse(row.settings ?? {}))) continue;
      for (const c of await readToolConnections(tx, row)) if (due(c)) out.push({ toolId: row.toolId, providerId: c.providerId });
    }
    return out;
  });
  let checked = 0;
  let paused = 0;
  let resumed = 0;
  for (const { toolId, providerId } of candidates) {
    const outcome = await checkConnection(deps, workspaceId, toolId, providerId);
    if (outcome === null) continue;
    checked++;
    if (outcome === 'paused') paused++;
    if (outcome === 'resumed') resumed++;
  }
  return { checked, paused, resumed };
}

interface DueConnection {
  row: typeof schema.toolInstall.$inferSelect;
  settings: InstallSettings;
  conns: ToolConnectionData[];
  conn: ToolConnectionData;
  /** What the check is about, to compare afterwards: the installed files, and the connection with its settings and last result. */
  seen: string;
}

/** The connection as it is now, or null when there is nothing (more) to check. `forSave` keeps the install row until the end of `tx`. */
async function readDue(tx: Tx, toolId: string, providerId: string, forSave = false): Promise<DueConnection | null> {
  const t = schema.toolInstall;
  const query = tx.select().from(t).where(eq(t.toolId, toolId));
  const [row] = await (forSave ? query.for('update') : query);
  if (!row) return null;
  const settings = InstallSettings.parse(row.settings ?? {});
  if (pausedAsWhole(settings)) return null;
  const conns = await readToolConnections(tx, row);
  const conn = conns.find((c) => c.providerId === providerId);
  if (!conn || !due(conn)) return null;
  return { row, settings, conns, conn, seen: JSON.stringify([row.id, row.version, row.checksum, conn]) };
}

/** The names of every key the check of a connection may read: the tool's own, the vendor's and the AI key. */
function keyNames(manifest: ManifestV1, conn: ToolConnectionData): string[] {
  const p = manifest.providers.find((x) => x.id === conn.providerId);
  if (!p) return [];
  return [
    ...(conn.credentialName ? [toolCredentialName(manifest.id, p.id), vendorCredentialName(providerVendor(p))] : []),
    ...(requiresAi(p) ? [AI_CREDENTIAL] : []),
  ];
}

/** Which keys are saved under `names`, and when each was saved last: never a value. */
async function keysNow(tx: Tx, names: string[]): Promise<string> {
  if (names.length === 0) return '';
  const c = schema.credential;
  return JSON.stringify(await tx.select({ id: c.id, at: c.updatedAt }).from(c).where(inArray(c.name, names)).orderBy(asc(c.name)));
}

async function checkConnection(
  deps: HealthDeps,
  workspaceId: string,
  toolId: string,
  providerId: string,
): Promise<'ok' | 'paused' | 'resumed' | null> {
  const before = await withWorkspace(deps.db, workspaceId, (tx) => readDue(tx, toolId, providerId));
  if (!before) return null;
  let manifest: ManifestV1 | null = null;
  let def: ToolDef | null = null;
  let r: { ok: boolean; message: string | null } = { ok: false, message: null };
  try {
    const dir = toolDir(deps.modules, toolId, before.row.version);
    manifest = await readInstalledManifest(dir);
    def = await importToolEntry(dir, manifest);
  } catch (err) {
    r = { ok: false, message: (err as Error).message ?? 'check failed' };
  }
  if (def && paidCheckWaits(deps, def, before.conn)) return null;
  const names = manifest ? keyNames(manifest, before.conn) : [];
  let keys = '';
  // A transaction of its own, for the key: it locks nothing while the vendor answers.
  await withWorkspace(deps.db, workspaceId, async (tx) => {
    keys = await keysNow(tx, names);
    if (!manifest || !def) return;
    r = await runProviderCheck(tx, workspaceId, manifest, def, providerId, {
      values: before.conn.settings ?? null,
      credentialName: before.conn.credentialName,
    });
  });
  return withWorkspace(deps.db, workspaceId, async (tx) => {
    // Somebody is changing the tool at this moment: what they save counts, and the next run checks that.
    if (!(await tryLockTool(tx, toolId))) return null;
    const current = await readDue(tx, toolId, providerId, true);
    if (!current || current.seen !== before.seen || (await keysNow(tx, names)) !== keys) return null;
    return saveResult(deps, tx, current, manifest, r);
  });
}

/** Records the answer of a check, pausing or resuming the connection when that is due. */
async function saveResult(
  deps: HealthDeps,
  tx: Tx,
  { row, settings: s, conns, conn }: DueConnection,
  manifest: ManifestV1 | null,
  r: { ok: boolean; message: string | null },
): Promise<'ok' | 'paused' | 'resumed'> {
  const { workspaceId } = row;
  const { providerId } = conn;
  const wasHealthPaused = conn.state !== 'active';
  const now = deps.clock?.now() ?? new Date();
  let next: ToolConnectionData;
  let outcome: 'ok' | 'paused' | 'resumed';
  const reason = r.message ?? 'last health check failed';
  if (r.ok) {
    next = { ...conn, lastCheck: 'ok', lastMessage: null, failedChecks: 0, healthCheckedAt: now };
    outcome = wasHealthPaused ? 'resumed' : 'ok';
  } else {
    const failedChecks = conn.failedChecks + 1;
    // Still paused, or not failing long enough to pause: record the failure only.
    if (wasHealthPaused || failedChecks < HEALTH_PAUSE_AFTER) {
      next = { ...conn, failedChecks, healthCheckedAt: now, ...(wasHealthPaused ? { lastMessage: reason } : {}) };
      outcome = 'ok';
    } else {
      next = { ...conn, state: 'failed', lastCheck: 'failed', lastMessage: reason, failedChecks, healthCheckedAt: now };
      outcome = 'paused';
    }
  }
  const wasActive = row.state === 'active';
  let state: string;
  if (manifest) {
    const view = await saveToolConnections(tx, now, row, manifest, { settings: s }, conns.map((c) => (c.providerId === providerId ? next : c)));
    state = view.state;
  } else {
    state = await saveWithoutManifest(tx, now, row, s, next, outcome, reason);
  }
  const isActive = state === 'active';
  if (outcome === 'paused') {
    await emitEvent(tx, workspaceId, {
      type: wasActive && !isActive ? 'tool.paused' : 'tool.connection_paused',
      actor: 'system:module-health',
      payload: { toolId: row.toolId, providerId, reason, source: 'health' },
    });
  } else if (outcome === 'resumed') {
    await emitEvent(tx, workspaceId, {
      type: !wasActive && isActive ? 'tool.resumed' : 'tool.connection_resumed',
      actor: 'system:module-health',
      payload: { toolId: row.toolId, providerId, state: isActive ? 'active' : state, source: 'health' },
    });
  }
  return outcome;
}

/**
 * The tool's files cannot be read, so nothing can be derived: the connection's result is stored
 * as it is, and when it is the default the install follows it as before connections (paused once
 * the health job pauses it, active again when a check passes).
 */
async function saveWithoutManifest(
  tx: Tx,
  now: Date,
  row: typeof schema.toolInstall.$inferSelect,
  s: InstallSettings,
  next: ToolConnectionData,
  outcome: 'ok' | 'paused' | 'resumed',
  reason: string,
): Promise<string> {
  const c = schema.toolConnection;
  const fields = {
    state: outcome === 'resumed' ? ('active' as const) : next.state,
    credentialName: next.credentialName,
    settings: next.settings ?? null,
    lastCheck: next.lastCheck,
    lastMessage: next.lastMessage,
    failedChecks: next.failedChecks,
    healthCheckedAt: next.healthCheckedAt,
    updatedAt: now,
  };
  await tx
    .insert(c)
    .values({ workspaceId: row.workspaceId, toolId: row.toolId, providerId: next.providerId, ...fields, createdAt: next.createdAt ?? now })
    .onConflictDoUpdate({ target: [c.workspaceId, c.toolId, c.providerId], set: fields });
  if (row.providerId !== next.providerId) return row.state;
  const t = schema.toolInstall;
  const settings: InstallSettings = {
    ...s,
    lastCheck: next.lastCheck,
    lastMessage: next.lastMessage,
    failedChecks: next.failedChecks,
    pausedByHealth: connectionHealthPaused(next),
  };
  const state = outcome === 'paused' ? 'paused' : outcome === 'resumed' ? 'active' : row.state;
  await tx
    .update(t)
    .set({ ...(state !== row.state ? { state, reason: state === 'paused' ? reason : 'ok' } : {}), settings, healthCheckedAt: now, updatedAt: now })
    .where(eq(t.id, row.id));
  return state;
}

/** One `toolHealth` job per workspace (singleton per workspace for a minute). */
async function fanOut(deps: HealthDeps & { boss: PgBoss }): Promise<void> {
  const workspaces = await deps.db.select({ id: schema.organization.id }).from(schema.organization);
  for (const { id: workspaceId } of workspaces) {
    await deps.boss.send(QUEUES.toolHealth, { workspaceId } satisfies ToolHealthPayload, {
      singletonKey: `${QUEUES.toolHealth}:${workspaceId}`,
      singletonSeconds: 60,
    });
  }
}

/** Registers the `toolHealth` worker and its every-15-minutes schedule. Returns a stop function. */
export async function registerToolHealth(deps: HealthDeps & { boss: PgBoss }): Promise<() => Promise<void>> {
  await deps.boss.work(QUEUES.toolHealth, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      const data = (job.data ?? {}) as Partial<ToolHealthPayload>;
      if (!data.workspaceId) {
        await fanOut(deps);
        continue;
      }
      assertWorkspacePayload(job.data, QUEUES.toolHealth);
      await runToolHealth(deps, { workspaceId: data.workspaceId });
    }
  });
  await deps.boss.schedule(QUEUES.toolHealth, '*/15 * * * *', {});
  return async () => {
    await deps.boss.offWork(QUEUES.toolHealth);
  };
}
