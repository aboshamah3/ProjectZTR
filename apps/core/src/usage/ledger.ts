// Usage ledger: one row per metered call. Rows carry numeric units only, never
// prompt or response text.
import { sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import type { Billing } from './billing.js';
import { assertRunId } from './breaker.js';

export interface UsageInput {
  kind: 'ai' | 'provider';
  toolId?: string;
  provider?: string;
  /** Counts such as `{ inputTokens, outputTokens }`. Non-numeric values are dropped. */
  units?: Record<string, unknown>;
  costMicros: number;
  /** What the cost is paid with; `money` when left out. `settle` takes the reservation's instead. */
  billing?: Billing;
  runId?: string;
  /** Set only by the router and the sweep of its reservations: `runId` is a purchase's (`purchaseRunId`). */
  purchase?: true;
  occurredAt?: Date;
  /**
   * With `cumulative`: `costMicros` is a vendor run's total so far. Only the increase over what is
   * already recorded for (tool, provider, providerRunId) is recorded, under a lock on that key.
   */
  providerRunId?: string;
  cumulative?: boolean;
}

/** Keeps only finite numeric values: text (a prompt, a response) can never reach the ledger. */
function numericUnits(units: Record<string, unknown> | undefined): Record<string, number> | null {
  if (!units) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(units)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  return out;
}

export async function currentWorkspaceId(tx: Tx): Promise<string> {
  const res = await tx.execute<{ w: string | null }>(sql`select current_setting('app.workspace_id', true) as w`);
  const w = res.rows[0]?.w;
  if (!w) throw new ZtrError('unavailable', 'no workspace in scope (use withWorkspace)');
  return w;
}

/** Writes one ledger row. */
export async function recordUsage(tx: Tx, u: UsageInput): Promise<void> {
  await recordCost(tx, u);
}

/** `recordUsage`, returning the cost the row holds: the given one, or only the increase of a `cumulative` one. */
export async function recordCost(tx: Tx, u: UsageInput): Promise<number> {
  if (!Number.isFinite(u.costMicros) || u.costMicros < 0) {
    throw new ZtrError('invalid_input', 'costMicros must be a non-negative number', { fields: ['costMicros'] });
  }
  assertRunId(u);
  const workspaceId = await currentWorkspaceId(tx);
  let costMicros = Math.round(u.costMicros);
  if (u.cumulative && u.providerRunId) {
    const key = `ztr.usage:${workspaceId}:${u.toolId ?? ''}:${u.provider ?? ''}:${u.providerRunId}`;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    const l = schema.usageLedger;
    const res = await tx.execute<{ n: string }>(
      sql`select coalesce(sum(${l.costMicros}), 0)::text as n from ${l}
          where ${l.workspaceId} = ${workspaceId}
            and ${l.providerRunId} = ${u.providerRunId}
            and ${l.toolId} is not distinct from ${u.toolId ?? null}
            and ${l.provider} is not distinct from ${u.provider ?? null}`,
    );
    costMicros = Math.max(0, costMicros - Number(res.rows[0]?.n ?? 0));
  }
  await tx.insert(schema.usageLedger).values({
    workspaceId,
    kind: u.kind,
    toolId: u.toolId ?? null,
    provider: u.provider ?? null,
    units: numericUnits(u.units),
    costMicros,
    billing: u.billing ?? 'money',
    runId: u.runId ?? null,
    providerRunId: u.providerRunId ?? null,
    ...(u.occurredAt ? { occurredAt: u.occurredAt } : {}),
  });
  return costMicros;
}
