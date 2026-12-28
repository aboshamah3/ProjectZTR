// Startup reconcile: installs that predate "install applies the recommended provider" sit in
// state `installed` with no provider saved, so they never turn active. Once per core start, every
// workspace's such installs get `applyRecommendedProvider`, exactly what an install does now.
// It only ever fills a missing provider: a chosen provider, a paused or failed tool and a
// tool waiting for re-approval are left alone (`applyRecommendedProvider` re-reads the row
// under the tool lock), so running it again, or from two processes at once, changes nothing.
// It also writes the connection (`tool_connection`) of an install that has a provider but none
// yet (installs saved by an older core after the migration's backfill ran), as the backfill would.
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { ZtrError, type ActionCtx, type Principal } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { redact } from '../credentials/redact.js';
import { emitEvent } from '../registry/events.js';
import type { ToolRuntime } from './install.js';
import { applyRecommendedProvider, connectionFromInstall } from './lifecycle.js';

const ACTOR = 'system:module-reconcile';

/** A minimal action context for the reconcile: it saves tool rows and emits, nothing else. */
function reconcileCtx(tx: Tx, workspaceId: string, now: () => Date): ActionCtx {
  const principal: Principal = {
    kind: 'system',
    id: ACTOR,
    workspaceId,
    role: null,
    permissions: new Set(),
    operator: false,
    via: 'job',
  };
  const refuse = async (): Promise<never> => {
    throw new ZtrError('unavailable', 'not available while reconciling tool providers');
  };
  return {
    principal,
    workspaceId,
    tx,
    now,
    emit: (type, payload) => emitEvent(tx, workspaceId, { type, actor: ACTOR, payload }),
    enqueue: refuse,
    run: refuse,
    secrets: { get: refuse },
    capability: refuse,
  };
}

export interface ReconciledTool {
  workspaceId: string;
  toolId: string;
  state: string;
  providerId: string | null;
}

/**
 * Applies the recommended provider to every install without one, in every workspace. Returns
 * the installs it changed. Each tool runs in its own workspace transaction; a failure is
 * logged and skipped.
 */
export async function reconcileToolProviders(deps: {
  db: Db;
  modules: ToolRuntime;
  clock?: { now(): Date };
}): Promise<ReconciledTool[]> {
  const now = () => deps.clock?.now() ?? new Date();
  const t = schema.toolInstall;
  const out: ReconciledTool[] = [];
  const workspaces = await deps.db.select({ id: schema.organization.id }).from(schema.organization);
  for (const { id: workspaceId } of workspaces) {
    try {
      await withWorkspace(deps.db, workspaceId, (tx) => backfillConnections(tx, now()));
    } catch (err) {
      console.error(`[tools] connection backfill failed: ${String(redact((err as Error).message ?? 'unknown error'))}`);
    }
    const pending = await withWorkspace(deps.db, workspaceId, (tx) =>
      tx
        .select({ toolId: t.toolId })
        .from(t)
        .where(and(isNull(t.providerId), eq(t.state, 'installed'))),
    );
    for (const { toolId } of pending) {
      try {
        const r = await withWorkspace(deps.db, workspaceId, (tx) =>
          applyRecommendedProvider(reconcileCtx(tx, workspaceId, now), deps.modules, toolId),
        );
        if (r.view) out.push({ workspaceId, toolId, state: r.view.state, providerId: r.view.providerId });
        else if (r.skipped) console.warn(`[tools] ${toolId}: recommended provider not applied: ${r.skipped}`);
      } catch (err) {
        console.error(`[tools] ${toolId}: reconcile failed: ${String(redact((err as Error).message ?? 'unknown error'))}`);
      }
    }
  }
  return out;
}

/**
 * Writes the connection of every install that has a provider but no connection for it, from the
 * install row (`connectionFromInstall`). Never changes a connection that exists.
 */
export async function backfillConnections(tx: Tx, now: Date): Promise<number> {
  const t = schema.toolInstall;
  const c = schema.toolConnection;
  const rows = await tx
    .select()
    .from(t)
    .where(
      and(
        isNotNull(t.providerId),
        sql`not exists (select 1 from ${c} where ${c.toolId} = ${t.toolId} and ${c.providerId} = ${t.providerId})`,
      ),
    );
  let n = 0;
  for (const row of rows) {
    const conn = connectionFromInstall(row);
    if (!conn) continue;
    const inserted = await tx
      .insert(c)
      .values({
        workspaceId: row.workspaceId,
        toolId: row.toolId,
        providerId: conn.providerId,
        state: conn.state,
        credentialName: conn.credentialName,
        settings: conn.settings ?? null,
        lastCheck: conn.lastCheck,
        lastMessage: conn.lastMessage,
        failedChecks: conn.failedChecks,
        healthCheckedAt: conn.healthCheckedAt,
        createdAt: conn.createdAt ?? now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning({ providerId: c.providerId });
    n += inserted.length;
  }
  return n;
}
