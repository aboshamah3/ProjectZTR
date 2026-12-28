import { eq } from 'drizzle-orm';
import {
  ZtrError,
  needsKeyError,
  type ActionCtx,
  type ActionDef,
  type ActionRegistry,
  type Capabilities,
  type CapabilityOptions,
  type EstimateCtx,
  type Principal,
} from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { authorize } from './authorize.js';
import {
  aiLedgerTotal,
  cappedSpendOf,
  estimateCostOf,
  isPurchase,
  chargeSpendGrant,
  createActionApproval,
  decideApproval,
  isHumanSession,
  lockSpendGrant,
  reserveSpendGrant,
  settleSpendGrant,
} from './approval.js';
import { assertHandlerSecret } from './handler-allowlist.js';
import { assertJobScope, noteJobOutput, stampJobGrant, type JobGrantMint } from './job-allowlist.js';
import { emitEvent } from './events.js';
import { bindCtxBudget, newExecBudget, requiresExecBudget, type ExecBudget } from './exec-budget.js';
import { budgetForRun, openRun, type RunAuthorizedBy } from '../runs/authority.js';
import { unfilled } from '../next/placeholder.js';
import { hashInput, lookupIdempotent, storeIdempotent, type IdempotencyScope } from './idempotency.js';
import { noticeCapRefused } from '../usage/reserve.js';
import { log } from '../log.js';

export type EnqueueOpts = { startAfter?: Date; singletonKey?: string };

/** Enqueues a job in the caller's transaction (`enqueueWith(boss)` from `jobs/boss.ts`). */
export type EnqueueInTx = (tx: Tx, queue: string, payload: object, opts?: EnqueueOpts) => Promise<void>;

export interface ExecuteDeps {
  db: Db;
  registry: ActionRegistry;
  clock?: { now(): Date };
  /**
   * Backs `ctx.enqueue` (the app passes `enqueueWith(deps.boss)`): the job is sent in the action's
   * transaction, so it never runs if the handler throws. Without it `ctx.enqueue` throws `unavailable`.
   */
  enqueue?: EnqueueInTx;
  /** Secret lookup for `ctx.secrets.get`; without it the call throws `unavailable`. */
  secrets?: (tx: Tx, workspaceId: string, name: string) => Promise<string | null>;
  /** Capability resolver for `ctx.capability`; without it the call throws `unavailable`. */
  capability?: (
    tx: Tx,
    workspaceId: string,
    name: keyof Capabilities,
    caller?: {
      toolId?: string | undefined;
      providerId?: string | undefined;
      approvedMaxMicros?: number | undefined;
      approvalId?: string | undefined;
      /** The execution budget of this call's execution tree (shared object, charged by the router). */
      budget?: ExecBudget | undefined;
      /** A priced call without `budget` is refused (`exec_budget`); set for owner assistants. */
      requireBudget?: boolean | undefined;
      /** An estimate may call only methods priced `maxUsd: 0`. */
      freeOnly?: boolean | undefined;
      /** The app-role pool provider calls reserve their money on (`ExecuteDeps.db`). */
      db?: Db | undefined;
      /** This call is one of `PURCHASE_ACTIONS` itself; only then the router serves the buying methods. */
      purchase?: true | undefined;
    },
  ) => Promise<unknown>;
}

/** Who asks for a capability (the action's tool) and the provider it named, if any. */
function callerOf(def: Pick<ActionDef<unknown, unknown>, 'toolId'>, options?: CapabilityOptions): { toolId?: string | undefined; providerId?: string } {
  const providerId = options?.providerId;
  if (providerId !== undefined && (typeof providerId !== 'string' || providerId === '')) {
    throw new ZtrError('invalid_input', 'providerId must be a non-empty string');
  }
  return { toolId: def.toolId, ...(providerId !== undefined ? { providerId } : {}) };
}

export interface ExecuteOpts {
  idempotencyKey?: string;
  approvalId?: string;
  tx?: Tx;
  /** Set by `ctx.run`: the call is made by another action or by tool code, not by a client. */
  nested?: boolean;
  /**
   * Set by `approvals.decide` from the ticket's cost estimate; reaches the handler as
   * `ctx.approvedMaxMicros`, and only together with `approvalId`.
   */
  approvedMaxMicros?: number;
  /**
   * Set only by the executor itself, for a nested call a capped-spend action covers and has
   * already checked against a capped approval. Never set from a client route.
   */
  spendCovered?: boolean;
  /**
   * Set only by the executor itself, for nested calls: the job-grant mint of the top-level
   * execution, so one execution tree starts at most one granted run. Never from a client.
   */
  grantMint?: JobGrantMint;
  /**
   * The execution budget of the execution tree this call belongs to. Set only by the
   * executor (nested `ctx.run`) and the tool loader (a granted run); never from a client route.
   */
  budget?: ExecBudget;
  /**
   * A priced call of this tree without `budget` is refused (`exec_budget`). Set only by the
   * tool loader for a background job's context (a job outside `JobCtx.withRun`), and carried to nested calls.
   */
  requireBudget?: true;
  /**
   * Set only by the MCP `approve` tool's handler (`mcp/tools-approve.ts`) for its one
   * top-level `approvals.decide` call. It reaches that handler as `isChatDecision(ctx)`; a nested call,
   * `propose_action`, REST and the CLI client never carry it.
   */
  chatDecision?: true;
  /**
   * Set only by core itself, together with `tx`: the call this one is part of, whose transaction
   * `afterCommit` waits for. Without it that function refuses.
   */
  scope?: CallScope;
}

/** One `executeAction` call and the call it is part of; the one without a parent owns the transaction. */
interface CallScope {
  parent: CallScope | null;
  /** `dropped`: it threw, or became a ticket. Then nothing below it counts either. */
  state: 'open' | 'done' | 'dropped';
  /** One list for the whole tree, so it is in the order of registering. */
  later: { on: TxEnd; scope: CallScope; actionId: string; fn: () => unknown }[];
}
type TxEnd = 'commit' | 'rollback';

const newScope = (parent: CallScope | null): CallScope => ({ parent, state: 'open', later: parent?.later ?? [] });

/** True when the call and every call around it are in `state`. */
function allIn(scope: CallScope, state: CallScope['state']): boolean {
  for (let s: CallScope | null = scope; s; s = s.parent) if (s.state !== state) return false;
  return true;
}

/** The handler contexts whose transaction reports its end, with their action. */
const callScopes = new WeakMap<ActionCtx, { scope: CallScope; actionId: string }>();

/**
 * Runs `fn` once the transaction this action is part of is saved: in the order registered, each awaited,
 * before the top-level `executeAction` answers. What a call registered goes with that call: when it throws,
 * becomes a ticket or is rolled back, `fn` never runs. `fn` has no transaction and no lock of the action any
 * more; when it throws, that is logged and the action still answers, because its work is saved.
 *
 * Throws `unavailable` at once, so call it before doing anything, when the transaction belongs to somebody who
 * does not report its end (a tool's own context, a cost estimate). A savepoint the handler opens itself is not seen.
 */
export function afterCommit(ctx: ActionCtx, fn: () => unknown): void {
  runAfter(ctx, 'commit', fn);
}

/**
 * The other way round: `fn` runs where a function given to `afterCommit` at the same place is dropped, so one of
 * the two runs, never both. It too waits for the end of the whole transaction. Neither runs when the process dies
 * or the connection is lost during the commit: then nobody knows whether the work is saved.
 */
export function afterRollback(ctx: ActionCtx, fn: () => unknown): void {
  runAfter(ctx, 'rollback', fn);
}

function runAfter(ctx: ActionCtx, on: TxEnd, fn: () => unknown): void {
  const call = callScopes.get(ctx);
  if (!call || !allIn(call.scope, 'open')) {
    throw new ZtrError('unavailable', 'this cannot run as part of this call, because it has to know when its changes are saved; run it on its own');
  }
  call.scope.later.push({ on, fn, ...call });
}

/** For core code that runs an action in its own handler's transaction without `ctx.run`: the options that make both end together. */
export function sameEnd(ctx: ActionCtx): Pick<ExecuteOpts, 'scope'> {
  const call = callScopes.get(ctx);
  return call ? { scope: call.scope } : {};
}

/** Runs what is due after the transaction ended; never throws. */
async function runLater(top: CallScope, end: TxEnd): Promise<void> {
  for (const { on, scope, actionId, fn } of top.later) {
    if (on !== (end === 'commit' && allIn(scope, 'done') ? 'commit' : 'rollback')) continue;
    try {
      await fn();
    } catch (err) {
      log.error(`"${actionId}": a step after the ${on} failed`, { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/** The database answered the commit with a refusal, or never got it: nothing is saved. */
function commitRefused(err: unknown): boolean {
  for (let e = err; e instanceof Error; e = e.cause) {
    if (/^Client .* is not queryable$/.test(e.message)) return true;
    const { severity, code } = e as { severity?: unknown; code?: unknown };
    // Only the server's own errors have a severity. Classes 08 and 57P: the connection or the server went away.
    if (typeof severity === 'string') return !/^(08|57P)/.test(String(code));
  }
  return false;
}

/** `body` in a transaction of its own, then what the calls in it asked for after its end. */
async function inOwnTransaction(deps: ExecuteDeps, workspaceId: string, scope: CallScope, body: (tx: Tx) => Promise<unknown>): Promise<unknown> {
  let committing = false;
  let result: unknown;
  try {
    result = await withWorkspace(deps.db, workspaceId, async (tx) => {
      const out = await body(tx);
      committing = true;
      return out;
    });
  } catch (err) {
    if (!committing || commitRefused(err)) await runLater(scope, 'rollback');
    else if (scope.later.length > 0) log.error('the connection was lost while changes were being saved; the steps after it did not run', { actions: [...new Set(scope.later.map((l) => l.actionId))] });
    throw err;
  }
  await runLater(scope, 'commit');
  return result;
}

/** The handler contexts of `approvals.decide` runs the `approve` tool started. */
const chatDecisionCtxs = new WeakSet<ActionCtx>();

/** True when this `approvals.decide` run was started by the MCP `approve` tool. */
export function isChatDecision(ctx: ActionCtx): boolean {
  return chatDecisionCtxs.has(ctx);
}

/**
 * SR-4: hidden outbound host actions an agent (API key, OAuth client) may not call directly over
 * REST. `sequence.delegate` is reached only from inside a sequencer tool's own action (e.g. its
 * launch, which binds the campaign it created), never with a client-picked campaign id.
 * `usage.reserve` / `usage.settle` are reached only from tool code through ctx.run.
 */
export const NO_DIRECT_AGENT_CALL: ReadonlySet<string> = new Set(['sequence.delegate', 'usage.reserve', 'usage.settle']);
/** Spend ledger writes: refused to every client principal (keys, OAuth clients and browser sessions) unless nested. */
export const INTERNAL_LEDGER_ACTIONS: ReadonlySet<string> = new Set(['usage.reserve', 'usage.settle']);
/**
 * Erasure is browser-only (owner decision): actions only a person signed in to
 * the web app may run. A key or OAuth client is refused over REST, the CLI client and MCP alike.
 */
export const HUMAN_ONLY_ACTIONS: ReadonlySet<string> = new Set(['privacy.erase_person', 'suppression.remove']);

/**
 * Updates of ZTR itself (owner decision): whoever starts one changes the code of the whole
 * installation. Only the workspace owner may, signed in to the web app, with a call of their own. Refused
 * before anything else is looked at, so no ticket is ever raised: every key and assistant (the owner's
 * too), the terminal, the CLI, other members, tools, jobs, core itself, a call made by another action and
 * the approval of a ticket. Never add a way around it here.
 */
export const OWNER_IN_PERSON_ACTIONS: ReadonlySet<string> = new Set(['system.update.check', 'system.update.settings', 'system.update.install']);

/** The workspace owner, signed in to the web app. */
export function isOwnerInWebApp(principal: Principal): boolean {
  return principal.kind === 'user' && principal.via === 'web' && principal.role === 'owner';
}

function assertOwnerInPerson(def: Pick<ActionDef<any, any>, 'id'>, principal: Principal, opts: ExecuteOpts): void {
  if (!OWNER_IN_PERSON_ACTIONS.has(def.id)) return;
  const direct = !opts.nested && opts.tx === undefined && opts.approvalId === undefined;
  if (direct && isOwnerInWebApp(principal)) return;
  throw ownerInPersonRefusal(def.id);
}

/** Says why, to whoever is refused one of `OWNER_IN_PERSON_ACTIONS`. */
export function ownerInPersonRefusal(id: string): ZtrError {
  return new ZtrError('forbidden', `"${id}" is done only by the workspace owner, signed in to the web app`, {
    hint: 'the owner does this in the web app (Settings, Workspace); an assistant can only read the state with system.update.get',
  });
}

export interface ApprovalDecisionArgs {
  deps: ExecuteDeps;
  tx: Tx;
  def: ActionDef<any, any>;
  input: unknown;
  principal: Principal;
  approvalId?: string;
  estimateCtx?: Omit<EstimateCtx, 'tx'>;
  spendCovered?: boolean;
  nested?: boolean;
}

/**
 * Approval decision (rule 7): with `approvalId` the call must be the execution of a
 * ticket this principal is approving; otherwise `approvalRequirement` (the
 * workspace's approval mode for an owner assistant, `needsApproval` for everyone else) decides
 * whether it runs, gets a ticket or is refused (`budget_exceeded`, thrown).
 * Returns the ticket to raise as `approval_required`, or `null` to proceed.
 */
export async function approvalDecision(args: ApprovalDecisionArgs): Promise<ApprovalTicket | null> {
  return decideApproval({
    tx: args.tx,
    def: args.def,
    input: args.input,
    principal: args.principal,
    now: args.deps.clock?.now() ?? new Date(),
    ...(args.approvalId !== undefined ? { approvalId: args.approvalId } : {}),
    ...(args.estimateCtx !== undefined ? { estimateCtx: args.estimateCtx } : {}),
    ...(args.spendCovered ? { spendCovered: true } : {}),
    ...(args.nested ? { nested: true } : {}),
  });
}

/** Thrown inside a capped-spend action when a paid step has no approval left to run under. */
class CapExhausted extends Error {}

type ApprovalTicket = { approvalId: string; expiresAt: Date };

/** Marks an `executeInTx` result that is a fresh ticket rather than the handler's output. */
const TICKET = Symbol('approval-ticket');
type TicketResult = { [TICKET]: ApprovalTicket };

function isTicket(v: unknown): v is TicketResult {
  return typeof v === 'object' && v !== null && TICKET in v;
}

function approvalRequired(def: ActionDef<any, any>, t: ApprovalTicket): ZtrError {
  return new ZtrError('approval_required', `"${def.id}" needs approval`, {
    approvalId: t.approvalId,
    expiresAt: t.expiresAt,
  });
}

/**
 * Runs action `id` for `principal`. Rules, in order: unknown id → `not_found`; non-active
 * tool → `tool_inactive` (`needs_key` while its provider waits for a key); input parse → `invalid_input`; authorisation → `forbidden`;
 * approval decision; then the handler, its events and jobs in one workspace transaction.
 */
export async function executeAction(
  deps: ExecuteDeps,
  id: string,
  rawInput: unknown,
  principal: Principal,
  opts: ExecuteOpts = {},
): Promise<unknown> {
  const def = deps.registry.get(id);
  if (!def) throw new ZtrError('not_found', `action "${id}" not found`);

  const scope = opts.tx === undefined ? newScope(null) : opts.scope && newScope(opts.scope);
  const body = async (tx: Tx) => {
    if (!scope) return executeInTx(deps, tx, def, rawInput, principal, opts);
    try {
      const out = await executeInTx(deps, tx, def, rawInput, principal, { ...opts, scope });
      scope.state = isTicket(out) ? 'dropped' : 'done';
      return out;
    } catch (err) {
      scope.state = 'dropped';
      throw err;
    }
  };
  // Inside a caller's transaction the ticket error propagates there (and rolls back with it).
  // On our own transaction the ticket row commits first, then `approval_required` is thrown.
  let result: unknown;
  try {
    result = opts.tx ? await body(opts.tx) : await inOwnTransaction(deps, principal.workspaceId, scope!, body);
  } catch (err) {
    // A call refused over a spend cap tells the owner once per cap and day (`budget.exhausted`), also
    // when the gate refused it by its estimate before any reservation (reserve() notices its own refusals).
    const cap = err instanceof ZtrError && err.code === 'budget_exceeded' ? (err.details as { reason?: unknown } | undefined)?.reason : undefined;
    if (cap === 'per_day' || cap === 'per_month') await noticeCapRefused(deps.db, principal.workspaceId, cap).catch(() => undefined);
    throw err;
  }
  if (isTicket(result)) throw approvalRequired(def, result[TICKET]);
  return result;
}

async function executeInTx(
  deps: ExecuteDeps,
  tx: Tx,
  def: ActionDef<any, any>,
  rawInput: unknown,
  principal: Principal,
  opts: ExecuteOpts,
): Promise<unknown> {
  const workspaceId = principal.workspaceId;
  assertOwnerInPerson(def, principal, opts);

  // `storedOnly` is set when the tool is paused and this is an opted-in stored-data read.
  const storedOnly = def.toolId !== undefined && (await assertToolActive(tx, def)) === 'stored_only';

  const parsed = def.input.safeParse(rawInput);
  if (!parsed.success) {
    throw new ZtrError('invalid_input', `invalid input for "${def.id}"`, { issues: parsed.error.issues });
  }
  const input: unknown = parsed.data;
  // A step of `system.next` made without the person's answers: its example values are never stored.
  const left = opts.nested ? [] : unfilled(input);
  if (left.length > 0) {
    throw new ZtrError('invalid_input', 'this call still has a placeholder where the answer of the person belongs; ask them, fill it in and call again', { fields: left });
  }

  authorize(def, principal);
  assertJobScope(def, input, principal);
  if (
    NO_DIRECT_AGENT_CALL.has(def.id) &&
    def.toolId === undefined &&
    !opts.nested &&
    (principal.kind === 'api_key' || principal.kind === 'oauth_client')
  ) {
    throw new ZtrError('forbidden', `"${def.id}" is a hidden host operation; agents reach it only through a tool action`);
  }
  // The spend ledger's write actions are internal: only tool code (a nested ctx.run) or core's own
  // principals reach them. A signed-in browser member is refused like a key, so nobody can fill the
  // ledger with fake costs or hold the whole budget from the REST route.
  if (INTERNAL_LEDGER_ACTIONS.has(def.id) && !opts.nested && principal.kind === 'user') {
    throw new ZtrError('forbidden', `"${def.id}" is an internal spend operation; it is reached only through a tool action`);
  }
  if (HUMAN_ONLY_ACTIONS.has(def.id) && principal.kind !== 'system' && !(principal.kind === 'user' && principal.via === 'web')) {
    throw new ZtrError('forbidden', `"${def.id}" is done only by a person in the web app`, { hint: 'a person does this in the web app (Contacts)' });
  }

  // An estimate only looks things up, so its providers may serve only methods priced 0.
  const freeCapability = async <C extends keyof Capabilities>(name: C, options?: CapabilityOptions) => {
    if (storedOnly) throw pausedReadRefusal(def, `capability "${String(name)}"`);
    if (!deps.capability) throw new ZtrError('unavailable', `capability "${String(name)}" is not configured`);
    return (await deps.capability(tx, workspaceId, name, { ...callerOf(def, options), freeOnly: true })) as Capabilities[C];
  };
  const estimateCtx: Omit<EstimateCtx, 'tx'> = {
    workspaceId,
    // An estimate only looks things up: it may run read actions, nothing that writes or spends.
    run: async <I2, O2>(nestedId: string, nestedInput: I2) => {
      const nestedDef = deps.registry.get(nestedId);
      if (nestedDef && !nestedDef.effects.every((e) => e === 'read')) {
        throw new ZtrError('forbidden', `a cost estimate may only run read actions, not "${nestedId}"`);
      }
      return (await executeAction(deps, nestedId, nestedInput, principal, { tx, nested: true })) as O2;
    },
    capability: freeCapability,
  };
  const ticket = await approvalDecision({
    deps,
    tx,
    def,
    input,
    principal,
    ...(opts.approvalId !== undefined ? { approvalId: opts.approvalId } : {}),
    ...(opts.spendCovered ? { spendCovered: true } : {}),
    ...(opts.nested ? { nested: true } : {}),
    estimateCtx,
  });
  if (ticket) return { [TICKET]: ticket } satisfies TicketResult;

  // One execution budget per execution tree. A nested call keeps its parent's object; a
  // top-level paid action gets the maximum a person approved, else its own estimate.
  // A background job's call outside `withRun` (`requireBudget`) gets no budget of its own.
  if (opts.budget === undefined && def.effects.includes('spend') && !opts.requireBudget) {
    const budget = await topLevelBudget(deps, tx, def, input, principal, opts, estimateCtx);
    if (budget) opts = { ...opts, budget };
  }

  const capped = cappedSpendOf(def);
  if (capped && (opts.approvalId !== undefined || !isHumanSession(principal))) {
    // Run the handler in a savepoint. A covered paid step without an approval left to run
    // under rolls the whole call back, and this call is raised as one ticket for its maximum.
    let exhausted = false;
    try {
      return await tx.transaction(async (sp) => {
        const grantMint: JobGrantMint = opts.grantMint ?? { minted: false };
        const out = await runHandler(deps, sp, def, input, principal, { ...opts, grantMint }, storedOnly, {
          coveredRun: async (nestedId, nestedInput) => {
            const now = deps.clock?.now() ?? new Date();
            const stepMax = await capped.stepMaxMicros(sp);
            const conflict = () =>
              new ZtrError('conflict', `the approved maximum of "${def.id}" no longer covers one paid step`, { approvalId: opts.approvalId });
            let grantId: string | null = null;
            let reserved = 0;
            if (opts.approvalId !== undefined) {
              // A person's approved run: the ticket being decided right now, locked in this transaction.
              const grant = await lockSpendGrant(sp, { actionId: def.id, principalId: principal.id, now, stepMaxMicros: stepMax, approvalId: opts.approvalId });
              if (stepMax > 0 && (!grant || grant.maxMicros - grant.spentMicros < stepMax)) {
                exhausted = true;
                throw conflict();
              }
              grantId = grant?.approvalId ?? null;
            } else {
              // A key's step: one step's maximum is reserved on the grant and committed before the
              // step runs, so a step followed by a throw (and a rollback) still counts.
              const grant = await reserveSpendGrant(deps.db, workspaceId, { actionId: def.id, principalId: principal.id, now, stepMaxMicros: stepMax });
              if (stepMax > 0 && !grant) {
                exhausted = true;
                throw new CapExhausted();
              }
              grantId = grant?.approvalId ?? null;
              reserved = grant ? stepMax : 0;
            }
            const before = await aiLedgerTotal(sp);
            const out = await executeAction(deps, nestedId, nestedInput, principal, {
              tx: sp,
              nested: true,
              spendCovered: true,
              grantMint,
              ...(opts.scope ? { scope: opts.scope } : {}),
              ...(opts.budget ? { budget: opts.budget } : {}),
            });
            const cost = (await aiLedgerTotal(sp)) - before;
            if (grantId === null) {
              if (cost > 0) {
                // Its maximum said free, yet it spent: keep nothing and ask a person.
                exhausted = true;
                throw opts.approvalId !== undefined ? conflict() : new CapExhausted();
              }
            } else if (opts.approvalId !== undefined) {
              await chargeSpendGrant(sp, grantId, cost);
            } else {
              await settleSpendGrant(deps.db, workspaceId, grantId, cost - reserved);
            }
            return out;
          },
          covers: capped.covers,
        });
        // A handler that caught the refusal and went on still does not keep what it did.
        if (exhausted) throw opts.approvalId !== undefined ? new ZtrError('conflict', `the approved maximum of "${def.id}" no longer covers one paid step`) : new CapExhausted();
        return out;
      });
    } catch (err) {
      // The handler may have caught and rethrown something else; the flag is what counts.
      if (!exhausted || opts.approvalId !== undefined) throw err;
      const raised = await createActionApproval(tx, def, input, principal, deps.clock?.now() ?? new Date(), estimateCtx);
      return { [TICKET]: raised } satisfies TicketResult;
    }
  }
  return runHandler(deps, tx, def, input, principal, opts, storedOnly);
}

/** The handler run proper: idempotency, context, output parse, events. */
async function runHandler(
  deps: ExecuteDeps,
  tx: Tx,
  def: ActionDef<any, any>,
  input: unknown,
  principal: Principal,
  opts: ExecuteOpts,
  storedOnly: boolean,
  cover?: { covers: ReadonlySet<string>; coveredRun: (id: string, input: unknown) => Promise<unknown> },
): Promise<unknown> {
  const workspaceId = principal.workspaceId;
  // One grant per execution tree, however many times its handlers enqueue.
  const grantMint: JobGrantMint = opts.grantMint ?? { minted: false };
  // A stored-data read of a paused tool reaches no provider, secret, job or write.
  const refuse = (what: string) => {
    if (storedOnly) throw pausedReadRefusal(def, what);
  };
  const capability = async <C extends keyof Capabilities>(name: C, options?: CapabilityOptions) => {
    refuse(`capability "${String(name)}"`);
    if (!deps.capability) throw new ZtrError('unavailable', `capability "${String(name)}" is not configured`);
    // The run of a person's approval that carried a maximum is budgeted at that maximum.
    const approved =
      opts.approvalId !== undefined && opts.approvedMaxMicros !== undefined ? { approvedMaxMicros: opts.approvedMaxMicros, approvalId: opts.approvalId } : {};
    // The tree's execution budget travels with every capability call.
    const budget = {
      db: deps.db,
      ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
      ...(requiresExecBudget(principal) || opts.requireBudget ? { requireBudget: true } : {}),
    };
    const purchase = isPurchase(def) && !opts.nested ? { purchase: true as const } : {};
    return (await deps.capability(tx, workspaceId, name, { ...callerOf(def, options), ...approved, ...budget, ...purchase })) as Capabilities[C];
  };

  let idem: { scope: IdempotencyScope; inputHash: string } | undefined;
  if (def.idempotent && opts.idempotencyKey !== undefined) {
    idem = {
      scope: { workspaceId, actionId: def.id, principalId: principal.id, key: opts.idempotencyKey },
      inputHash: hashInput(input),
    };
    const found = await lookupIdempotent(tx, idem.scope, idem.inputHash);
    if (found.hit) return found.response;
  }

  const ctx: ActionCtx = {
    principal,
    workspaceId,
    tx,
    now: () => deps.clock?.now() ?? new Date(),
    ...(opts.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}),
    emit: async (type, payload) => {
      refuse(`event "${type}"`);
      await emitEvent(tx, workspaceId, { type, actor: principal.id, payload });
    },
    enqueue: async (queue, payload, enqueueOpts) => {
      refuse(`job "${queue}"`);
      if (!deps.enqueue) throw new ZtrError('unavailable', 'job queue is not configured');
      // A job of `TOOL_JOB_GRANTS` gets its run's grant only from its starting action.
      const approvedMaxMicros = opts.approvalId !== undefined ? opts.approvedMaxMicros : undefined;
      await deps.enqueue(tx, queue, stampJobGrant(queue, payload, { def, input, principal, approvedMaxMicros, mint: grantMint }), enqueueOpts);
    },
    run: async <I2, O2>(nestedId: string, nestedInput: I2) => {
      if (storedOnly) {
        const nestedDef = deps.registry.get(nestedId);
        if (!nestedDef || !nestedDef.effects.every((e) => e === 'read')) refuse(`action "${nestedId}"`);
      }
      return (cover?.covers.has(nestedId)
        ? await cover.coveredRun(nestedId, nestedInput)
        : await executeAction(deps, nestedId, nestedInput, principal, {
            tx,
            nested: true,
            grantMint,
            ...(opts.scope ? { scope: opts.scope } : {}),
            ...(opts.budget ? { budget: opts.budget } : {}),
            ...(opts.requireBudget ? { requireBudget: true as const } : {}),
          })) as O2;
    },
    secrets: {
      get: async (name) => {
        refuse('a secret');
        assertHandlerSecret(principal, name);
        if (!deps.secrets) throw new ZtrError('unavailable', 'secrets are not configured');
        return deps.secrets(tx, workspaceId, name);
      },
    },
    capability,
    // Only the execution of an approved ticket that carried a cost has a maximum: its approved
    // budget's maximum. An estimate budget is not shown to handlers as an approval (note:
    // `tools.check` deep reads `approvedMaxMicros` as a person's approval of a paid probe).
    ...(opts.approvalId !== undefined && opts.budget?.source === 'approved'
      ? { approvedMaxMicros: opts.budget.maxMicros }
      : opts.approvalId !== undefined && opts.approvedMaxMicros !== undefined
        ? { approvedMaxMicros: opts.approvedMaxMicros }
        : {}),
  };

  if (opts.chatDecision === true && !opts.nested && def.id === 'approvals.decide' && def.toolId === undefined) chatDecisionCtxs.add(ctx);
  if (opts.scope) callScopes.set(ctx, { scope: opts.scope, actionId: def.id });
  if (opts.budget) bindCtxBudget(ctx, opts.budget);
  const raw = await def.handler(ctx, input);
  const output: unknown = def.output.parse(raw);
  noteJobOutput(def, output, principal);
  // A paid start action opens its run with this execution's budget (and what it already spent).
  if (def.opensRun && def.toolId !== undefined && opts.budget && opts.budget.source !== 'run') {
    const r = def.opensRun(output);
    if (r && typeof r.runId === 'string' && r.runId !== '') {
      await openRun(tx, {
        toolId: def.toolId,
        runId: r.runId,
        maxMicros: opts.budget.maxMicros,
        spentMicros: opts.budget.spentMicros,
        startedBy: principal.id,
        authorizedBy: runAuthorizedBy(principal, opts),
      });
    }
  }

  if (idem) await storeIdempotent(tx, idem.scope, idem.inputHash, output);

  await emitEvent(tx, workspaceId, {
    type: 'action.executed',
    actor: principal.id,
    entityType: 'action',
    entityId: def.id,
    payload: { actionId: def.id, principalId: principal.id, effects: def.effects },
  });

  return output;
}

/**
 * The execution budget of a top-level paid action: the maximum a person approved on the
 * ticket it runs under, else its own estimate (`estimateCost`, run with the free-only context).
 * `undefined` when it has neither: the router then applies the workspace limits alone, and refuses
 * an owner assistant's priced call (`exec_budget`).
 */
async function topLevelBudget(
  deps: ExecuteDeps,
  tx: Tx,
  def: ActionDef<any, any>,
  input: unknown,
  principal: Principal,
  opts: ExecuteOpts,
  estimateCtx: Omit<EstimateCtx, 'tx'>,
): Promise<ExecBudget | undefined> {
  // A manual refresh of a started run spends from that run's authority (shared with its job ticks).
  if (def.usesRun && def.toolId !== undefined) {
    const r = def.usesRun(input);
    if (r && typeof r.runId === 'string' && r.runId !== '') {
      const run = await budgetForRun(deps.db, principal.workspaceId, def.toolId, r.runId);
      if (run) return run;
    }
  }
  if (opts.approvalId !== undefined && opts.approvedMaxMicros !== undefined) return newExecBudget(opts.approvedMaxMicros, 'approved');
  const estimate = await estimateCostOf(tx, def, input, principal, estimateCtx);
  return estimate ? newExecBudget(estimate.maxMicros, 'estimate') : undefined;
}

/**
 * Who let a run start: a signed-in person (or a person's approval of the ticket), an owner
 * assistant's approval decided in chat, or the workspace limits (no ticket).
 */
function runAuthorizedBy(principal: Principal, opts: ExecuteOpts): RunAuthorizedBy {
  if (isHumanSession(principal)) return 'person';
  return opts.approvalId !== undefined ? 'chat' : 'limits';
}

/** `tool_inactive` for something a stored-data read of a paused tool may not reach. */
function pausedReadRefusal(def: ActionDef<any, any>, what: string): ZtrError {
  return new ZtrError('tool_inactive', `tool "${def.toolId}" is paused: "${def.id}" may read stored data only, not ${what}`, {
    toolId: def.toolId,
    state: 'paused',
    reason: 'stored_data_only',
  });
}

/** An action that may run while its tool is paused: opted in, and every effect is `read`. */
function isStoredDataRead(def: ActionDef<any, any>): boolean {
  return def.storedDataOnly === true && def.effects.length > 0 && def.effects.every((e) => e === 'read');
}

/**
 * Reads `tool_install` (RLS scopes it to the workspace); anything but `active` is refused, with
 * one exception: a paused tool (failed health check or a person's pause, not an incompatible
 * build or one waiting for re-approval) still runs its opted-in stored-data reads, answered with
 * `'stored_only'` so the executor keeps that run away from providers, secrets, jobs and writes.
 * A tool that is not installed, never configured or waiting for a key is not widened.
 */
async function assertToolActive(tx: Tx, def: ActionDef<any, any>): Promise<'active' | 'stored_only'> {
  const toolId = def.toolId!;
  const t = schema.toolInstall;
  const [row] = await tx
    .select({ state: t.state, reason: t.reason, providerId: t.providerId, settings: t.settings })
    .from(t)
    .where(eq(t.toolId, toolId))
    .limit(1);
  if (row?.state === 'active') return 'active';
  if (row?.state === 'paused' && isStoredDataRead(def)) {
    const s = (row.settings ?? {}) as { incompatible?: unknown; reapproval?: unknown };
    if (s.incompatible !== true && s.reapproval !== true) return 'stored_only';
  }
  if (row?.state === 'needs_key') {
    // lifecycle.ts stores the provider waiting for a key (chosen or recommended) and its sign-up page.
    const nk = (row.settings as { needsKey?: { providerId?: unknown; signupUrl?: unknown; credentialName?: unknown } | null } | null)?.needsKey;
    throw needsKeyError({
      toolId,
      providerId: typeof nk?.providerId === 'string' ? nk.providerId : row.providerId,
      signupUrl: typeof nk?.signupUrl === 'string' ? nk.signupUrl : null,
      credentialName: typeof nk?.credentialName === 'string' ? nk.credentialName : null,
      ...(row.reason ? { reason: row.reason } : {}),
    });
  }
  throw new ZtrError('tool_inactive', `tool "${toolId}" is not active`, {
    toolId,
    state: row?.state ?? null,
    reason: row?.reason ?? null,
  });
}
