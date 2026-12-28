import type { Principal } from '@ztr/sdk';
import type { Db } from '@ztr/db';

// One execution budget: the most one execution tree may spend. A top-level paid
// action gets one, equal to the maximum a person approved on its ticket (`approved`) or to its own
// estimate when it runs without a ticket (`estimate`); a granted background run gets its grant
// (`run`). Every nested `ctx.run` shares the parent's object, so a nested paid action never gets a
// second budget and its cost is counted once. The router (`tools/router.ts` `withFallback`) reserves
// at most `spendLeft` per provider attempt and charges what it settles. Money is micro-USD.

export interface ExecBudget {
  maxMicros: number;
  spentMicros: number;
  source: 'estimate' | 'approved' | 'run';
  /**
   * A started run's budget (`runs/authority.ts` `budgetForRun`). Its money lives in the run's
   * `run_authority` row: the router claims each priced call there first, so a manual refresh and job
   * ticks of the same run share one cumulative maximum.
   */
  run?: { db: Db; workspaceId: string; toolId: string; runId: string };
}

/** What the budget still allows (never negative). */
export function spendLeft(b: ExecBudget): number {
  return Math.max(0, b.maxMicros - b.spentMicros);
}

/** A fresh budget of `maxMicros` (rounded up to whole micros, never negative). */
export function newExecBudget(maxMicros: number, source: ExecBudget['source']): ExecBudget {
  return { maxMicros: Math.max(0, Math.ceil(Number.isFinite(maxMicros) ? maxMicros : 0)), spentMicros: 0, source };
}

/** Adds what an attempt really cost (settled) to the budget. */
export function chargeExecBudget(b: ExecBudget, micros: number): void {
  if (Number.isFinite(micros) && micros > 0) b.spentMicros += Math.ceil(micros);
}

/**
 * Whether a priced provider call of `principal` must carry an execution budget: an owner
 * assistant (an API key or OAuth client acting for the owner). Local stand-in until B1's
 * `isOwnerAssistant` exists; B1 replaces the body with that helper.
 */
export function requiresExecBudget(principal: Pick<Principal, 'kind' | 'role'>): boolean {
  return (principal.kind === 'api_key' || principal.kind === 'oauth_client') && principal.role === 'owner';
}

/** The execution budget of the tree a handler context runs in (read by `usage.reserve` / `usage.settle`). */
const ctxBudgets = new WeakMap<object, ExecBudget>();

/** Set by the executor when a handler runs under a budget. */
export function bindCtxBudget(ctx: object, b: ExecBudget): void {
  ctxBudgets.set(ctx, b);
}

/** The execution budget this handler context runs under, if its tree has one. */
export function execBudgetOf(ctx: object): ExecBudget | undefined {
  return ctxBudgets.get(ctx);
}
