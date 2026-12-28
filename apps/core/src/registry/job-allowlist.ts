// ---- Tool job allow-list (owner decision) ---------------------------------------------
// A tool background job runs as the tool's system principal, which holds no permissions. This
// file names, per job queue, the exact core actions that principal may call, and binds them to
// one run: the job gets them only when a person's action started it, they reach only the people
// of that run, and every paid step is checked against the maximum that person approved for it.
//
// - Fixed list, keyed by queue: explicit tool id, the one tool action that may start the job,
//   explicit core action ids. No generic, manifest-declared or per-install mechanism. Another
//   tool's job, a job the tool enqueued itself, or a job started by any other action gets
//   nothing from here.
// - The grant: when `startedBy` (run by a person, or by a key or agent only after its approval
//   ticket was approved) enqueues the job, core writes a grant into the job payload under
//   `JOB_GRANT_KEY`: the run's target (who it works on) and its maximum (min of the action's
//   `maxMicros` input and the approved maximum). Any other enqueue has that key stripped, so a
//   tool cannot forge one. One execution mints one grant: a second grant-carrying enqueue from
//   it (or from an action it runs nested) is refused, so a run has one maximum in total.
// - Scope: `people.list` only with the run's target (paging and the 200-id chunks of picked
//   people allowed); `people.get` and `people.contact_points.add` only for a person that a
//   `people.list` call of this run returned.
// - Spend: `usage.check_budget` from the job also fails once what the run recorded
//   (`usage_ledger.run_id` = the grant id, or `<grant id>:<anything>`) plus the step would pass
//   the run's maximum, and a provider call through `ctx.capability` is refused the same way
//   (`quota_exhausted`, reason `approved_max`); the tool then stops the run. `usage.reserve` (a
//   key-only alternative's hold) refuses the same way (`approved_max`).
// - No approval is skipped or decided here. The guard below re-checks every listed action at
//   run time: a core action with only read/write effects and people permissions.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Target, ZtrError, targetListInput, type ActionDef, type Principal } from '@ztr/sdk';

export interface ToolJobGrantSpec {
  /** The tool whose job this is (the queue is `<toolId>.<name>`). */
  toolId: string;
  /** The only action whose enqueue carries a grant. */
  startedBy: string;
  /** The core actions the job's principal may call under the grant. */
  actions: ReadonlySet<string>;
}

/** queue → grant. Keep it short: each entry is an owner decision. */
export const TOOL_JOB_GRANTS: Readonly<Record<string, ToolJobGrantSpec>> = Object.freeze({
  'enrichment.bulk': {
    toolId: 'enrichment',
    startedBy: 'enrichment.enrich_bulk',
    actions: new Set(['people.list', 'people.get', 'people.contact_points.add', 'usage.check_budget', 'usage.reserve', 'usage.settle']),
  },
});

/** The only effects a granted action may have, and the only permissions it may require. */
export const JOB_ALLOWED_EFFECTS: ReadonlySet<string> = new Set(['read', 'write']);
export const JOB_GRANTABLE_PERMISSIONS: ReadonlySet<string> = new Set(['people:read', 'people:write']);

/** The payload key core owns. */
export const JOB_GRANT_KEY = 'ztrJobGrant';

export const JobGrant = z
  .object({
    /** Also the `usage_ledger.run_id` (prefix) the run's spend is recorded under. */
    id: z.string().regex(/^job:[0-9a-f-]{36}$/),
    queue: z.string(),
    target: Target,
    maxMicros: z.number().int().min(0),
    /** The principal whose action started the run. */
    startedBy: z.string(),
  })
  .strict();
export type JobGrant = z.infer<typeof JobGrant>;

/** Why a definition can never be granted to a job, or null when it may be. */
export function jobGrantViolation(def: Pick<ActionDef<any, any>, 'id' | 'effects' | 'permissions' | 'toolId'>): string | null {
  if (def.toolId !== undefined) return `"${def.id}" is a tool action, not a core action`;
  const badEffect = def.effects.find((e) => !JOB_ALLOWED_EFFECTS.has(e));
  if (badEffect) return `"${def.id}" has effect "${badEffect}"`;
  const badPerm = def.permissions.find((p) => !JOB_GRANTABLE_PERMISSIONS.has(p));
  if (badPerm) return `"${def.id}" needs permission "${badPerm}"`;
  return null;
}

/**
 * One action execution (with every action it runs nested) mints at most one grant: the run's one
 * maximum. The executor creates it per top-level execution and hands it to nested calls.
 */
export interface JobGrantMint {
  minted: boolean;
}

/**
 * The payload to enqueue: always without a caller-supplied grant; with a fresh one only when
 * `from` is the queue's `startedBy` action of the queue's tool and its input names a valid
 * target and a finite maximum. A second grant from the same execution (`from.mint`) is refused
 * with `forbidden`: N enqueues would otherwise get N times the approved maximum. Retries of a job
 * keep their payload, so they keep the grant id and its spend; a job the tool enqueues itself
 * (continuation, re-enqueue) gets no grant at all.
 */
export function stampJobGrant(
  queue: string,
  payload: object,
  from?: {
    def: Pick<ActionDef<any, any>, 'id' | 'toolId'>;
    input: unknown;
    principal: Principal;
    approvedMaxMicros?: number | undefined;
    mint: JobGrantMint;
  },
): object {
  const { [JOB_GRANT_KEY]: _dropped, ...rest } = payload as Record<string, unknown>;
  const spec = Object.prototype.hasOwnProperty.call(TOOL_JOB_GRANTS, queue) ? TOOL_JOB_GRANTS[queue]! : undefined;
  if (!spec || !from || from.def.id !== spec.startedBy || from.def.toolId !== spec.toolId) return rest;
  const input = (from.input ?? {}) as { target?: unknown; maxMicros?: unknown };
  const target = Target.safeParse(input.target);
  if (!target.success) return rest;
  const asked = typeof input.maxMicros === 'number' && Number.isFinite(input.maxMicros) ? input.maxMicros : Number.POSITIVE_INFINITY;
  const maxMicros = Math.min(asked, from.approvedMaxMicros ?? Number.POSITIVE_INFINITY);
  if (!Number.isFinite(maxMicros) || maxMicros < 0) return rest;
  if (from.mint.minted) {
    throw new ZtrError('forbidden', `"${spec.startedBy}" may start one "${queue}" run per execution: the run has one maximum`, { reason: 'job_grant_once' });
  }
  from.mint.minted = true;
  const grant: JobGrant = { id: `job:${randomUUID()}`, queue, target: target.data, maxMicros: Math.floor(maxMicros), startedBy: from.principal.id };
  return { ...rest, [JOB_GRANT_KEY]: grant };
}

/** The grant a job payload carries for `toolId`'s `queue`, or null. */
export function readJobGrant(toolId: string, queue: string, payload: unknown): JobGrant | null {
  const spec = Object.prototype.hasOwnProperty.call(TOOL_JOB_GRANTS, queue) ? TOOL_JOB_GRANTS[queue]! : undefined;
  if (!spec || spec.toolId !== toolId) return null;
  const raw = (payload as Record<string, unknown> | null)?.[JOB_GRANT_KEY];
  const g = JobGrant.safeParse(raw);
  if (!g.success || g.data.queue !== queue) return null;
  return g.data;
}

/** One job run under a grant: shared by every principal of that run (each transaction gets one). */
export interface JobScope {
  toolId: string;
  grant: JobGrant;
  /** People a `people.list` call of this run returned. */
  people: Set<string>;
}

export function newJobScope(toolId: string, grant: JobGrant): JobScope {
  return { toolId, grant, people: new Set() };
}

const jobPrincipals = new WeakMap<Principal, JobScope>();

/** Called by the job runner only, for the principal of a job context of `scope.toolId`. */
export function registerJobPrincipal(principal: Principal, scope: JobScope): void {
  if (principal.kind !== 'system' || principal.via !== 'job' || principal.operator || principal.id !== `tool:${scope.toolId}`) {
    throw new ZtrError('invalid_input', 'only tool system principals can be job principals');
  }
  jobPrincipals.set(principal, scope);
}

/** The scope of a registered job principal, or null (none, or tampered). */
export function jobScopeOf(principal: Principal): JobScope | null {
  const scope = jobPrincipals.get(principal);
  if (!scope) return null;
  if (principal.kind !== 'system' || principal.via !== 'job' || principal.operator) return null;
  if (principal.id !== `tool:${scope.toolId}`) return null;
  const spec = TOOL_JOB_GRANTS[scope.grant.queue];
  if (!spec || spec.toolId !== scope.toolId) return null;
  return scope;
}

/** True when `principal` is a job principal whose grant lists `def` and `def` passes the guard. */
export function jobMayRun(def: ActionDef<any, any>, principal: Principal): boolean {
  const scope = jobScopeOf(principal);
  if (!scope) return false;
  if (!TOOL_JOB_GRANTS[scope.grant.queue]!.actions.has(def.id)) return false;
  return jobGrantViolation(def) === null;
}

/** `JSON.stringify` with sorted keys and without undefined values. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

const outOfRun = (what: string) => new ZtrError('forbidden', `this job may only reach the people of its run: ${what}`, { reason: 'job_scope' });

/**
 * Throws `forbidden` when a job principal calls a granted action outside its run. No-op for any
 * other principal or action.
 */
export function assertJobScope(def: ActionDef<any, any>, input: unknown, principal: Principal): void {
  const scope = jobScopeOf(principal);
  if (!scope || !jobMayRun(def, principal)) return;
  const i = (input ?? {}) as Record<string, unknown>;
  if (def.id === 'people.list') {
    const { limit: _l, cursor: _c, ...filter } = i;
    const target = scope.grant.target;
    if ('personIds' in target) {
      const allowed = new Set(target.personIds);
      const ids = filter.personIds;
      const others = Object.keys(filter).filter((k) => k !== 'personIds' && filter[k] !== undefined);
      if (!Array.isArray(ids) || others.length > 0 || !ids.every((id) => allowed.has(id as string))) throw outOfRun('people.list outside the picked people');
      return;
    }
    if (canonical(filter) !== canonical(targetListInput(target))) throw outOfRun('people.list with another filter');
    return;
  }
  if (def.id === 'people.get' || def.id === 'people.contact_points.add') {
    if (typeof i.personId !== 'string' || !scope.people.has(i.personId)) throw outOfRun(`${def.id} for a person outside the run`);
  }
}

/** Records the people a job principal's `people.list` returned (its run's people). */
export function noteJobOutput(def: ActionDef<any, any>, output: unknown, principal: Principal): void {
  if (def.id !== 'people.list') return;
  const scope = jobScopeOf(principal);
  if (!scope) return;
  for (const p of (output as { people?: { id?: unknown }[] } | null)?.people ?? []) if (typeof p.id === 'string') scope.people.add(p.id);
}
