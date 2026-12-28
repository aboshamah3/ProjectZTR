// Run authority: a started run moves forward on the server within the cost confirmed
// at its start. When a paid start action that declares `opensRun` succeeds, the executor writes one
// `run_authority` row with the execution budget's maximum. A job tick of the tool (`JobCtx.withRun`) and a
// manual refresh of the same run then spend from that one row: every priced provider call claims its
// money here first (on its own committed connection), so together they never pass the maximum. The tool's
// system principal gains no permission from this; a job without `withRun` makes no priced call.
//
// The row only bounds money: a vendor call may still repeat after a crash, and the ledger then over-counts.
import { and, eq, sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { newExecBudget, type ExecBudget } from '../registry/exec-budget.js';

export type RunAuthorizedBy = 'person' | 'chat' | 'limits';

export interface RunAuthorityRow {
  toolId: string;
  runId: string;
  maxMicros: number;
  spentMicros: number;
  startedBy: string;
  authorizedBy: RunAuthorizedBy;
  createdAt: Date;
}

const ra = schema.runAuthority;
const key = (toolId: string, runId: string) => and(eq(ra.toolId, toolId), eq(ra.runId, runId));

/**
 * Opens a run in the caller's workspace transaction. Opening the same run again (a retried start)
 * keeps the first row and its spend.
 */
export async function openRun(
  tx: Tx,
  a: { toolId: string; runId: string; maxMicros: number; spentMicros?: number; startedBy: string; authorizedBy: RunAuthorizedBy },
): Promise<void> {
  if (!a.toolId || !a.runId) throw new ZtrError('invalid_input', 'a run needs a tool id and a run id');
  const max = Number.isFinite(a.maxMicros) ? Math.max(0, Math.ceil(a.maxMicros)) : 0;
  await tx
    .insert(ra)
    .values({
      workspaceId: sql`nullif(current_setting('app.workspace_id', true), '')` as unknown as string,
      toolId: a.toolId,
      runId: a.runId,
      maxMicros: max,
      spentMicros: Math.max(0, Math.min(max, Math.ceil(a.spentMicros ?? 0))),
      startedBy: a.startedBy,
      authorizedBy: a.authorizedBy,
    })
    .onConflictDoNothing();
}

/** The run's authority row, or null. */
export async function getRunAuthority(db: Db, workspaceId: string, toolId: string, runId: string): Promise<RunAuthorityRow | null> {
  const [row] = await withWorkspace(db, workspaceId, (tx) => tx.select().from(ra).where(key(toolId, runId)).limit(1));
  return row ? { ...row, authorizedBy: row.authorizedBy as RunAuthorizedBy } : null;
}

/** Every authority row of `toolId` (or of every tool), keyed `<toolId>/<runId>`. */
export async function runAuthorities(tx: Tx, toolId?: string): Promise<Map<string, RunAuthorityRow>> {
  const rows = await tx.select().from(ra).where(toolId !== undefined ? eq(ra.toolId, toolId) : sql`true`);
  return new Map(rows.map((r) => [`${r.toolId}/${r.runId}`, { ...r, authorizedBy: r.authorizedBy as RunAuthorizedBy }]));
}

/**
 * The execution budget of a run (source `run`): its maximum and what it has spent. `null` when the run
 * has no authority: then its paid calls are refused (`exec_budget`).
 */
export async function budgetForRun(db: Db, workspaceId: string, toolId: string, runId: string): Promise<ExecBudget | null> {
  const row = await getRunAuthority(db, workspaceId, toolId, runId);
  if (!row) return null;
  const b = newExecBudget(row.maxMicros, 'run');
  b.spentMicros = row.spentMicros;
  b.run = { db, workspaceId, toolId, runId };
  return b;
}

/** Adds `micros` (may be negative to hand back an unused claim; never below 0) to what the run spent. */
export async function chargeRun(db: Db, workspaceId: string, toolId: string, runId: string, micros: number): Promise<void> {
  if (!Number.isFinite(micros) || micros === 0) return;
  const m = Math.ceil(micros);
  await withWorkspace(db, workspaceId, (tx) =>
    tx
      .update(ra)
      .set({ spentMicros: sql`greatest(0, ${ra.spentMicros} + ${m})` })
      .where(key(toolId, runId)),
  );
}

/**
 * Claims up to `micros` of what the run has left before a priced call, atomically on its own committed
 * connection, so two callers of one run (a manual refresh and a job tick) never both pass the maximum.
 * Returns what was claimed (0: nothing left, or no authority). The caller settles the difference with
 * `chargeRun` once the call's real cost is known.
 */
export async function claimRun(db: Db, workspaceId: string, toolId: string, runId: string, micros: number): Promise<{ claimed: number; spentMicros: number; maxMicros: number } | null> {
  const want = Math.max(0, Math.ceil(micros));
  return withWorkspace(db, workspaceId, async (tx) => {
    const [row] = await tx.select().from(ra).where(key(toolId, runId)).for('update');
    if (!row) return null;
    const left = Math.max(0, row.maxMicros - row.spentMicros);
    const claimed = Math.min(want, left);
    if (claimed > 0) await tx.update(ra).set({ spentMicros: row.spentMicros + claimed }).where(key(toolId, runId));
    return { claimed, spentMicros: row.spentMicros + claimed, maxMicros: row.maxMicros };
  });
}
