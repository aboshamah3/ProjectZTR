import type { z } from 'zod';
import type { Tx } from '@ztr/db';
import { ZtrError } from './errors.js';
import type { CapabilityOptions } from './capabilities.js';

export type Effect = 'read' | 'write' | 'outbound' | 'spend' | 'discloses_pii' | 'admin';
export type Via = 'web' | 'rest' | 'mcp' | 'cli' | 'job';

export interface Principal {
  kind: 'user' | 'api_key' | 'oauth_client' | 'system' | 'ai_run';
  id: string;
  workspaceId: string;
  userId?: string;
  role: 'owner' | 'admin' | 'member' | null;
  permissions: ReadonlySet<string>;
  operator: boolean;
  via: Via;
}

/** Augmentable by later tasks via declaration merging. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface Capabilities {}

export interface ActionCtx {
  principal: Principal;
  workspaceId: string;
  tx: Tx;
  now(): Date;
  idempotencyKey?: string;
  emit(type: string, payload: unknown): Promise<void>;
  enqueue(
    queue: string,
    payload: object,
    opts?: { startAfter?: Date; singletonKey?: string },
  ): Promise<void>;
  run<I2, O2>(id: string, input: I2): Promise<O2>;
  secrets: { get(name: string): Promise<string | null> };
  /**
   * The capability, routed over the workspace's active connections with fallback; with
   * `{ providerId }` only that connected provider, no fallback (see `CapabilityOptions`).
   */
  capability<C extends keyof Capabilities>(name: C, options?: CapabilityOptions): Promise<Capabilities[C]>;
  /**
   * The most this run may spend, in micro-USD: set only while executing an approved ticket that
   * carried a cost estimate. Core does not enforce it: the handler must. A handler that pages
   * through a paid provider should stop before its running cost would pass it and return what it
   * has, with `stoppedAtBudget: true` (docs/mcp.md lists the actions that do so today).
   */
  approvedMaxMicros?: number;
}

/** The most a paid action can cost, shown on its approval ticket. */
export type CostEstimate = {
  maxMicros: number;
  /**
   * The part of `maxMicros` that is paid in money; the rest comes out of a plan's credits (a provider
   * with `pricing.billing` `credits`). Missing: all of it is money.
   */
  moneyMicros?: number;
  currency: 'USD';
  /** Plain words, e.g. "up to 50 records at $0.02". */
  basis: string;
  /**
   * A purchase that cannot happen as things are now; `basis` says why. The maximum is 0, and a yes to this
   * ticket never buys, also when the reason is gone by then: the person is asked again, with the price.
   */
  buysNothing?: true;
};

/** What `estimateCost` may use: the transaction, read actions and capabilities. */
export type EstimateCtx = Pick<ActionCtx, 'tx' | 'workspaceId' | 'run' | 'capability'>;

/** Optional field of a paid action's output: it stopped at `ctx.approvedMaxMicros`. */
export interface BudgetStop {
  stoppedAtBudget?: true;
}

export interface ActionDef<I, O> {
  id: string;
  version: number;
  title: string;
  description: string;
  input: z.ZodType<I>;
  output: z.ZodType<O>;
  effects: Effect[];
  permissions: string[];
  idempotent: boolean;
  mcp?: 'pinned' | 'listed' | 'hidden';
  toolId?: string;
  /**
   * Opt-in (default off): this read only looks at data the tool already stored (its own tables,
   * core read actions); it never calls a provider. Such a read still runs while its tool is paused
   * (a failed health check or a person's pause), so stored threads stay readable. Core then
   * refuses `ctx.capability`, `ctx.secrets`, `ctx.enqueue`, `ctx.emit` and any `ctx.run` of an
   * action that is not read-only. Only allowed when every effect is `read`.
   */
  storedDataOnly?: boolean;
  /**
   * The most this call can cost, for the approval ticket. Called before the ticket is created;
   * it must not spend or write. When it throws, the ticket is created with `cost: null`.
   */
  estimateCost?(ctx: EstimateCtx, input: I): Promise<CostEstimate>;
  /**
   * A paid start action of a run that moves forward on the server (a source's
   * search). Names the run its output started; core then records the run's authority with this
   * execution's budget maximum, and the tool's job ticks (`JobCtx.withRun`) spend from it. Return
   * null when the output started no run.
   */
  opensRun?(output: O): { runId: string } | null;
  /**
   * A paid action that continues a run `opensRun` started (a manual refresh). Core
   * then spends it from that run's authority, so the refresh and the job ticks share one maximum.
   * Return null when the input names no run.
   */
  usesRun?(input: I): { runId: string } | null;
  handler(ctx: ActionCtx, input: I): Promise<O>;
}

export const ACTION_ID_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export function defineAction<I, O>(def: ActionDef<I, O>): ActionDef<I, O> {
  if (!ACTION_ID_PATTERN.test(def.id)) {
    throw new ZtrError('invalid_input', `invalid action id "${def.id}"`);
  }
  if (def.effects.includes('admin') && def.mcp === 'pinned') {
    throw new ZtrError('invalid_input', `action "${def.id}": admin actions cannot be mcp: 'pinned'`);
  }
  if (def.storedDataOnly && !def.effects.every((e) => e === 'read')) {
    throw new ZtrError('invalid_input', `action "${def.id}": storedDataOnly is only for actions whose effects are all read`);
  }
  return def;
}
