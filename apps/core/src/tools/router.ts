// Capability router: resolves a capability (`email.verify@1`, `lead.source@1`, `message.send@1`)
// to the active connections of this workspace's active tools, in preference order (tools in
// install order; inside a tool its default provider first, then the others in connect order), and
// falls back to the next provider on throttled / quota_exhausted / unavailable while the budget
// allows. Never after outcome_unknown, never for message.send@1. A caller that names a provider
// (`providerId`) gets only that one, with no fallback. Every attempt records usage.
import { asc, sql } from 'drizzle-orm';
import {
  ZtrError,
  HTTP_STATUS,
  providerVendor,
  methodMaxMicros,
  SERVED_PROVIDER,
  type Capabilities,
  type ServedProvider,
  type ErrorCode,
  type ManifestV1,
  type ProviderCtx,
  type ProviderImpl,
  type ProviderUsage,
} from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { redact } from '../credentials/redact.js';
import { billingOf } from '../usage/billing.js';
import { recordUsage } from '../usage/ledger.js';
import { checkBudget, purchaseRunId, spentByGrant } from '../usage/breaker.js';
import { release, reserve, settle } from '../usage/reserve.js';
import { chargeExecBudget, spendLeft, type ExecBudget } from '../registry/exec-budget.js';
import { purchaseOverCap } from '../registry/approval.js';
import { chargeRun, claimRun } from '../runs/authority.js';
import { importToolEntry, toolDir, readInstalledManifest, type ToolRuntime } from './install.js';
import { egressFetch } from './egress.js';
import { InstallSettings, connectionHealthPaused, readToolConnections, toolNeedsKey, toolSecret } from './lifecycle.js';
import { committedToolStore, toolStore } from './store.js';
import { SERVED_BY } from './served-by.js';
import { riskAckMissing, riskAckRequiredError } from './risk.js';

export interface RouterDeps {
  modules: ToolRuntime;
  clock?: { now(): Date };
  /** Groups usage rows of one run (`usage_ledger.run_id`) for the per-run budget. */
  runId?: string;
  /**
   * A granted job run: each attempt must fit what the run recorded under `runId` (see
   * `spentByGrant`) within `maxMicros`, and its usage row is recorded under that id.
   */
  cap?: { runId: string; maxMicros: number };
  /**
   * The maximum (> 0) a person approved on the ticket this execution runs under
   * (`approvals.decide` -> `ctx.approvedMaxMicros`). Each paid attempt is estimated at the smaller
   * of the manifest's default maximum and this amount; the run's total (`runId` =
   * `approval:<id>`) may reach this amount; a spending limit that is on still applies. Never set for
   * auto-runs, operator-key writes, agents or jobs.
   */
  approved?: { maxMicros: number };
  /**
   * The execution budget of the calling execution tree (shared object). Each attempt
   * reserves at most `spendLeft(budget)` and charges the budget what it settles.
   */
  budget?: ExecBudget;
  /** A priced call with no `budget` is refused with `budget_exceeded` (`exec_budget`). */
  requireBudget?: boolean;
  /**
   * The app-role pool reservations are made on (`usage/reserve.ts`; RLS scopes its sums to
   * the workspace, which the owner pool would not). Without it no reservation is made and usage is
   * recorded as before (on the owner pool).
   */
  db?: Db;
  /** A cost estimate's context: only methods priced `maxUsd: 0` are served. */
  freeOnly?: boolean;
  /** `PURCHASE_METHODS` are served, as purchases (`CapabilityCaller.purchase`). */
  purchase?: true;
}

/** Error codes after which the next provider of the same capability is tried. */
export const FALLBACK_CODES: ReadonlySet<ErrorCode> = new Set(['throttled', 'quota_exhausted', 'unavailable']);
/** Capabilities that never fall back: a second provider could send the same message, or buy the same thing, twice. */
export const NO_FALLBACK: ReadonlySet<string> = new Set(['message.send@1', 'mailbox.provision@1']);
/**
 * Capabilities `resolveCapability` (and so `ctx.capability` of tools and core actions) refuses:
 * outbound transports are bound only by core dispatch, which runs the gate and the approval.
 */
export const CORE_DISPATCH_ONLY: ReadonlySet<string> = new Set(['message.send@1']);
/**
 * Capabilities whose surface sends or dials (SR-3, SR-7): core code may resolve them (it runs the
 * gate and the auto-send limit, `sequence/delegate.ts`), and a tool only when it provides the capability
 * itself, and then only its own providers. Any other tool is refused with `core_dispatch_only`. The same
 * holds for `mailbox.provision@1`, whose buying methods are narrower still: `PURCHASE_METHODS`.
 */
export const PROVIDER_OR_CORE_ONLY: ReadonlySet<string> = new Set(['sequence.run@1', 'voice.call@1', 'mailbox.provision@1']);
/**
 * Capabilities whose providers differ in what they accept (e.g. `signal.watch@1`: social-sourcing
 * watches Reddit, intent-signals does not). A tool asking for one is served by its own providers
 * when it has any, and never handed to another tool's; core and tools without their own get
 * every provider as usual.
 */
export const OWN_PROVIDERS_FIRST: ReadonlySet<string> = new Set(['signal.watch@1']);
/** `<capability>.<method>` the router never serves, whoever asks: a call starts only from an approved dispatch. */
export const NEVER_SERVED: ReadonlySet<string> = new Set(['voice.call@1.start']);
/**
 * `<capability>.<method>` that hands over a mailbox password: served only to a call that carries
 * `MAILBOX_PASSWORD_PASS` as its context argument. Everyone else is refused, also the tool that provides it.
 */
export const PASSWORD_METHODS: ReadonlySet<string> = new Set(['mailbox.provision@1.credentials']);
/** Held by `mailboxes.connect_bought` alone (`email/connect.ts`). Never hand it to a tool. */
export const MAILBOX_PASSWORD_PASS = Symbol('mailbox-password');
/**
 * `<capability>.<method>` that buys one item. Served only to an action of `PURCHASE_ACTIONS`
 * (registry/approval.ts), which always asks a person: every other action, job, tool and core itself is refused,
 * whoever started it. And only under an execution budget (an approved
 * ticket's maximum or the action's own estimate). `maxMicros` of its input is lowered to the amount reserved,
 * the cost it answers is taken as it is, 0 included, and the spending limit (day and month) decides at the
 * reservation.
 */
export const PURCHASE_METHODS: ReadonlySet<string> = new Set(['mailbox.provision@1.buyDomain', 'mailbox.provision@1.buyMailbox']);

/** Who asks for a capability: tool code (`toolId`) or core (omitted), and the provider it names, if any. */
export interface CapabilityCaller {
  toolId?: string | undefined;
  /**
   * Use only this connected provider, with no fallback (`ctx.capability(name, { providerId })`).
   * A provider id (`leadocean`), or `<toolId>/<providerId>` when two tools share a provider id.
   */
  providerId?: string | undefined;
  /**
   * Set only by the executor, for the action that runs under a person's approval that carried a
   * cost (never from tool code): becomes `RouterDeps.approved`, with `approvalId` as the run.
   */
  approvedMaxMicros?: number | undefined;
  approvalId?: string | undefined;
  /** Set only by the executor / loader: see `RouterDeps.budget`, `requireBudget`, `freeOnly`. */
  budget?: ExecBudget | undefined;
  requireBudget?: boolean | undefined;
  freeOnly?: boolean | undefined;
  /** The app-role pool of the caller (`RouterDeps.db`). */
  db?: Db | undefined;
  /** Set only by the executor, for a direct call of one of `PURCHASE_ACTIONS`: see `RouterDeps.purchase`. */
  purchase?: true | undefined;
}

const coreOnly = (cap: string, why: string) =>
  new ZtrError('forbidden', `"${cap}" ${why}`, { capability: cap, reason: 'core_dispatch_only' });

export interface ActiveProvider {
  toolId: string;
  providerId: string;
  manifest: ManifestV1;
  impl: ProviderImpl;
  /** The tool's settings with this connection's provider settings (`values`), key name and last check. */
  settings: InstallSettings;
  /** This is the tool's default provider (`tool_install.provider_id`). */
  isDefault?: boolean;
  /** False when the caller's cost estimate cannot have been for this provider (`estimatedFor`). */
  estimated?: boolean;
}

/**
 * Marks the providers the caller's cost estimate can have been for: the one it names, else the default of a tool,
 * and of its own tool when that one serves the capability too. Any other one may cost more than was estimated.
 */
export function estimatedFor(providers: readonly ActiveProvider[], caller: Pick<CapabilityCaller, 'toolId' | 'providerId'>): ActiveProvider[] {
  const own = caller.toolId !== undefined && providers.some((p) => p.toolId === caller.toolId);
  return providers.map((p) => ({ ...p, estimated: caller.providerId !== undefined || (p.isDefault !== false && (!own || p.toolId === caller.toolId)) }));
}

/**
 * Limits a person saves once: a connection with no value of its own takes the default connection's, so
 * that a fallback or a named provider does not run without them. Only these keys: an address or an
 * account id of one vendor never reaches another.
 */
const SHARED_LIMITS = ['maxCostUsdPerRun', 'maxRecordsPerRun', 'dailyInviteCap'] as const;

/** `own` with the default connection's `SHARED_LIMITS` where it has none (null when both are empty). */
function withDefaultLimits(own: unknown, ofDefault: unknown): unknown {
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObj(ofDefault) || (own != null && !isObj(own))) return own ?? null;
  const missing = SHARED_LIMITS.filter((k) => own?.[k] == null && ofDefault[k] != null);
  return missing.length === 0 ? (own ?? null) : { ...own, ...Object.fromEntries(missing.map((k) => [k, ofDefault[k]])) };
}

/**
 * Active connections of the workspace's active tools (RLS) whose provider implements `name`: tools
 * in install order, inside a tool its default provider first, then the other connections in
 * connect order (`tool_connection.created_at`). Each provider gets its own connection's settings
 * (`SHARED_LIMITS` it has none of come from the default connection) and key name. A tool the loader
 * or a person paused (`tool_install.state` not active) gives none;
 * a connection that is not `active`, or that the health job paused, is skipped (the default one
 * only when another connection is active: otherwise the active install row speaks for it). A `risk: high`
 * provider nobody acknowledged (`tools.acknowledge_risk`) is never returned, even when its
 * connection says active; it is pushed to `blocked` when given.
 */
export async function activeProviders(
  deps: RouterDeps,
  tx: Tx,
  name: string,
  blocked?: { toolId: string; providerId: string }[],
): Promise<ActiveProvider[]> {
  const t = schema.toolInstall;
  const rows = await tx.select().from(t).orderBy(asc(t.createdAt), asc(t.toolId));
  const out: ActiveProvider[] = [];
  for (const row of rows) {
    if (row.state !== 'active' || !row.providerId) continue;
    const dir = toolDir(deps.modules, row.toolId, row.version);
    const manifest = await readInstalledManifest(dir).catch(() => null);
    if (!manifest || !manifest.provides.includes(name)) continue;
    const def = await importToolEntry(dir, manifest).catch(() => null);
    if (!def) continue;
    const tool = InstallSettings.parse(row.settings ?? {});
    if (tool.incompatible || tool.loadFailed || tool.reapproval || tool.pausedByUser) continue;
    const conns = await readToolConnections(tx, row);
    const ordered = [...conns].sort((a, b) => Number(b.providerId === row.providerId) - Number(a.providerId === row.providerId));
    const defaults = conns.find((c) => c.providerId === row.providerId)?.settings;
    const live = (c: (typeof conns)[number]) => c.state === 'active' && !connectionHealthPaused(c);
    // The install row stays the record of its default provider (lifecycle mirrors it there; older
    // code and the loader write only the row): an active tool with no other active connection is
    // active through its default, whatever its stored connection says.
    const othersActive = ordered.some((c) => c.providerId !== row.providerId && live(c));
    for (const conn of ordered) {
      if (!live(conn) && (conn.providerId !== row.providerId || othersActive)) continue;
      const decl = manifest.providers.find((p) => p.id === conn.providerId);
      if (!decl || decl.mode === 'sidecar') continue;
      const impl = def.providers[conn.providerId];
      if (!impl || !(name in (impl.capabilities ?? {}))) continue;
      if (await riskAckMissing(tx, manifest, conn.providerId)) {
        blocked?.push({ toolId: row.toolId, providerId: conn.providerId });
        continue;
      }
      out.push({
        toolId: row.toolId,
        providerId: conn.providerId,
        manifest,
        impl,
        // The tool's flags, with this connection's own provider settings, key name and last check.
        settings: {
          ...tool,
          values: withDefaultLimits(conn.settings, defaults),
          credentialName: conn.credentialName,
          lastCheck: conn.lastCheck,
          lastMessage: conn.lastMessage,
          failedChecks: conn.failedChecks,
        },
        isDefault: conn.providerId === row.providerId,
      });
    }
  }
  return out;
}

/** `<toolId>/<providerId>` or a bare provider id matches `p`. */
function namesProvider(p: { toolId: string; providerId: string }, id: string): boolean {
  return id === p.providerId || id === `${p.toolId}/${p.providerId}`;
}

/**
 * Narrows `providers` to the one the caller named (the first match in routing order). An id that
 * is not an active connection of a tool providing `cap` is `tool_inactive`, naming why: not
 * connected at all, or connected but not active (waiting for a key, failed check, paused).
 */
async function onlyNamed(
  deps: RouterDeps,
  tx: Tx,
  cap: string,
  providers: ActiveProvider[],
  providerId: string,
): Promise<ActiveProvider[]> {
  const hit = providers.find((p) => namesProvider(p, providerId));
  if (hit) return [hit];
  const t = schema.toolInstall;
  const rows = await tx.select().from(t).orderBy(asc(t.createdAt), asc(t.toolId));
  for (const row of rows) {
    const manifest = await readInstalledManifest(toolDir(deps.modules, row.toolId, row.version)).catch(() => null);
    if (!manifest || !manifest.provides.includes(cap)) continue;
    const conn = (await readToolConnections(tx, row)).find((c) => namesProvider({ toolId: row.toolId, providerId: c.providerId }, providerId));
    if (!conn) continue;
    const why =
      row.state !== 'active'
        ? `tool "${row.toolId}" is ${row.state}`
        : conn.state !== 'active'
          ? `it is ${conn.state}`
          : connectionHealthPaused(conn)
            ? 'its checks keep failing'
            : 'it cannot serve this caller';
    throw new ZtrError('tool_inactive', `provider "${providerId}" is connected but not active for "${cap}" (${why})`, {
      capability: cap,
      providerId,
      toolId: row.toolId,
      state: conn.state,
      reason: 'provider_not_active',
    });
  }
  throw new ZtrError('tool_inactive', `provider "${providerId}" is not connected for "${cap}"`, {
    capability: cap,
    providerId,
    reason: 'provider_not_connected',
  });
}

/**
 * The first installed tool (install order) that provides `name` but waits for a key, as the
 * `needs_key` error naming its provider and `signupUrl`; null when there is none. The router never
 * swaps in another provider of that tool that needs no key.
 */
export async function needsKeyFor(deps: RouterDeps, tx: Tx, name: string): Promise<ZtrError | null> {
  const t = schema.toolInstall;
  const rows = await tx.select().from(t).orderBy(asc(t.createdAt), asc(t.toolId));
  for (const row of rows) {
    if (row.state !== 'needs_key') continue;
    const manifest = await readInstalledManifest(toolDir(deps.modules, row.toolId, row.version)).catch(() => null);
    if (!manifest || !manifest.provides.includes(name)) continue;
    return toolNeedsKey(row.toolId, manifest, row.providerId, row.reason ?? undefined);
  }
  return null;
}

function isErrorCode(v: unknown): v is ErrorCode {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(HTTP_STATUS, v);
}

/** Tool code bundles its own `@ztr/sdk`, so errors are matched by `code`, not by class. */
export function asZtrError(err: unknown): ZtrError | null {
  if (err instanceof ZtrError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  if (!isErrorCode(code)) return null;
  return new ZtrError(code, String(redact((err as Error).message ?? code)), (err as { details?: unknown }).details);
}

/**
 * The most one call of `method` on provider `p` may cost (its declared price, see
 * `methodMaxMicros`). A provider that declares no price is refused before any network call.
 */
function estimateMicros(p: Pick<ActiveProvider, 'providerId' | 'manifest'>, method?: string): number {
  const micros = methodMaxMicros(p.manifest, p.providerId, method);
  if (micros === null) {
    throw new ZtrError('invalid_input', `provider ${p.providerId} declares no price`, { providerId: p.providerId, ...(method !== undefined ? { method } : {}) });
  }
  return micros;
}

export interface Attempt {
  ctx: ProviderCtx;
  /** Cost the provider reported through `ctx.usage` during this attempt. */
  reported(): { costMicros: number; units: Record<string, number> };
  /**
   * True only when the attempt made requests and every one of them provably failed before
   * anything was sent (egress refused, DNS failure, connection refused). Anything else may have
   * reached the vendor.
   */
  provablyUnsent(): boolean;
  /**
   * No request of the attempt can have been served: the vendor turned every one of them away, or there was
   * only one and its answer (not a 5xx) is what the provider's error speaks of. False as soon as one
   * request got no answer, or another answer next to others: an earlier page may be on the bill.
   */
  nothingServed(): boolean;
}

/** Answers that say the vendor did not do what was asked. */
const REFUSED_STATUS: ReadonlySet<number> = new Set([400, 401, 402, 403, 422, 429]);

/** Reasons that say the same whatever the status: no credit, and an Apify run that was refused before it began. */
const REFUSED_REASONS: ReadonlySet<string> = new Set(['provider_credit', 'provider_refused_start', 'provider_rejected_start']);

/**
 * The error of a provider says that the vendor refused the call and did no work: a rejected key, too many
 * requests, an account without credit. A 5xx, a timeout or an answer nobody could read says no such thing.
 * Tool code bundles its own `@ztr/sdk`: read by `code` and `details`, not by class.
 */
function saysRefused(err: unknown): boolean {
  const e = err as { code?: unknown; details?: { status?: unknown; reason?: unknown } | null } | null | undefined;
  if (e?.code === 'outcome_unknown') return false;
  if (e?.code === 'invalid_credentials' || e?.code === 'throttled') return true;
  const status = e?.details?.status;
  return status === 401 || status === 402 || status === 422 || status === 429 || REFUSED_REASONS.has(String(e?.details?.reason));
}

const UNSENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

/** A fetch error raised before the request left this process. */
function failedBeforeSend(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown; details?: { reason?: unknown } | null; cause?: { code?: unknown } | null } | null;
  if (!e || typeof e !== 'object') return false;
  if (e.code === 'forbidden' && e.details?.reason === 'egress_denied') return true;
  if (e.code === 'unavailable' && typeof e.message === 'string' && e.message.startsWith('could not resolve ')) return true;
  return UNSENT_CODES.has(String(e.code)) || UNSENT_CODES.has(String(e.cause?.code));
}

/**
 * The context one provider call runs with: its connection's settings and key, its declared
 * egress, its tool store, and the usage it reports (collected, not recorded). Also used by
 * `tools.options` for a named connection that is not active yet.
 */
export function providerCtx(
  tx: Tx,
  workspaceId: string,
  p: Pick<ActiveProvider, 'toolId' | 'providerId' | 'manifest'> & { settings: Pick<InstallSettings, 'values' | 'credentialName'> },
  /** When set, the provider's store commits on its own connection (`committedToolStore`), not in `tx`. */
  storeDb?: Db,
): Attempt {
  const decl = p.manifest.providers.find((d) => d.id === p.providerId);
  let costMicros = 0;
  const units: Record<string, number> = {};
  let fetches = 0;
  let unsent = 0;
  let refused = 0;
  let answered = 0;
  const egress = egressFetch(decl?.egress ?? []);
  const fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => {
    fetches += 1;
    try {
      const res = await egress(input, init);
      if (REFUSED_STATUS.has(res.status)) refused += 1;
      if (res.status < 500) answered += 1;
      return res;
    } catch (err) {
      if (failedBeforeSend(err)) unsent += 1;
      throw err;
    }
  }) as typeof globalThis.fetch;
  return {
    ctx: {
      workspaceId,
      settings: p.settings.values,
      secret: async () => toolSecret(tx, p.toolId, p.providerId, p.settings.credentialName, decl ? providerVendor(decl) : undefined),
      fetch,
      usage: async (u: ProviderUsage) => {
        if (Number.isFinite(u.costMicros) && u.costMicros > 0) costMicros += u.costMicros;
        if (u.units !== undefined && Number.isFinite(u.units)) units[u.unit ?? 'units'] = (units[u.unit ?? 'units'] ?? 0) + u.units;
      },
      store: storeDb ? committedToolStore(storeDb, workspaceId, p.toolId) : toolStore(tx, workspaceId, p.toolId),
    },
    reported: () => ({ costMicros, units }),
    provablyUnsent: () => fetches > 0 && unsent === fetches,
    nothingServed: () => {
      const sent = fetches - unsent;
      return refused === sent || (sent === 1 && answered === 1);
    },
  };
}

/**
 * Capabilities whose provider store commits on its own connection: a sequencing
 * provider's campaign, once created or started at the vendor, cannot be rolled back, so its
 * idempotency records (create token, launch result) must outlive a rollback of the caller. The same
 * holds for what a provider wrote down about a purchase.
 */
const COMMITTED_STORE = new Set(['sequence.run@1', 'mailbox.provision@1']);

/**
 * Runs `invoke` against each provider in order. Before each attempt the money is reserved
 * (`usage/reserve.ts`, its own committed transaction): the provider's declared price for `method`
 * (`pricing` in its manifest; no method is free by its name), capped by an approved maximum and by
 * what the execution budget has left. A provider that declares no price is refused before it is
 * called; a priced call of an owner assistant with no execution budget is refused (`exec_budget`).
 * After each attempt the reservation is settled with the cost reported via `ctx.usage`, else the
 * result's `costMicros`, else the reserved amount when the method is priced (a vendor that reports
 * nothing cannot pass the caps unseen); it is released only when the request provably never left
 * (egress refused, DNS, connection refused). A timeout or any other failure keeps it. A result that
 * says its cost is `cumulative` for a `providerRunId` records only the increase. A call the vendor certainly
 * refused (`saysRefused`, and no request of it was served) is recorded at 0. A fallback
 * provider gets its own reservation. Each reservation and ledger row says what its provider is paid with
 * (`billingOf`): the spending limit refuses money only, everything a person approved counts credits too.
 * Exported for tests.
 */
export async function withFallback<R>(
  deps: RouterDeps,
  tx: Tx,
  workspaceId: string,
  name: string,
  providers: ActiveProvider[],
  /** `capMicros`: what was set aside for this attempt (0 for a free method). */
  invoke: (p: ActiveProvider, ctx: ProviderCtx, capMicros: number) => Promise<R>,
  method?: string,
): Promise<R> {
  const purchase = deps.purchase === true && method !== undefined && PURCHASE_METHODS.has(`${name}.${method}`);
  let last: unknown;
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i]!;
    // A purchase is money, whatever its provider says of its calls.
    const billing = purchase ? 'money' : billingOf(p.manifest, p.providerId);
    // A fallback that cannot be attempted never hides why the earlier provider failed.
    const refuse = (err: unknown): never => {
      throw i === 0 ? err : last;
    };
    let price = 0;
    try {
      price = estimateMicros(p, method);
    } catch (err) {
      refuse(err);
    }
    if (price > 0 && deps.freeOnly) {
      refuse(
        new ZtrError('forbidden', `a cost estimate may only call free methods, not ${name}${method !== undefined ? `.${method}` : ''} of ${p.providerId}`, {
          providerId: p.providerId,
          ...(method !== undefined ? { method } : {}),
          reason: 'estimate_priced_call',
        }),
      );
    }
    if (purchase && !deps.budget) {
      refuse(budgetExceeded('exec_budget', price, 0, 'nothing was bought: the price could not be read, so there is no maximum to buy under. Try again in a few minutes'));
    }
    if (price > 0 && deps.requireBudget && !deps.budget) {
      refuse(budgetExceeded('exec_budget', price, 0, 'this call carries no execution budget'));
    }
    // Under a person's approval with a maximum, never estimated above that maximum.
    let costMicros = deps.approved ? Math.min(price, deps.approved.maxMicros) : price;
    if (deps.budget && price > 0) {
      const left = spendLeft(deps.budget);
      if (left <= 0) refuse(budgetExceeded('exec_budget', costMicros, 0, 'the execution budget is used up'));
      // A fallback provider (after an earlier attempt of this call, which may have billed)
      // whose full price no longer fits what is left is skipped instead of run on a shrunk reservation,
      // so the fallback cannot overshoot the approved maximum. The first provider keeps the shrunk hold when it is the
      // one the estimate was made for: that estimate is of this very call, often a smaller page than the declared
      // price stands for. A first provider that only stands in for a default that is down is treated like a fallback;
      // a purchase is not, because its vendor is given the maximum.
      if (i > 0 && price > left) refuse(budgetExceeded('exec_budget', price, left, 'this provider costs more than what is left of the execution budget'));
      if (p.estimated === false && !purchase && price > left) {
        const id = p.providerId;
        refuse(
          new ZtrError(
            'budget_exceeded',
            `${id} can cost more than was estimated for this call, so it was not called. Name ${id} for this call, or make it the default, to see its price`,
            { reason: 'exec_budget', providerId: id, estimateMicros: price, remainingMicros: left },
          ),
        );
      }
      costMicros = Math.min(costMicros, left);
    }
    const now = deps.clock?.now() ?? new Date();
    // A budgeted call's per-run size is its execution budget's maximum (a
    // person's approved maximum, or the estimate the call was let run under), as an approved
    // maximum is. The budget still caps what is reserved (`spendLeft` above), and a
    // spending limit that is on still applies.
    const runCeiling = Math.max(deps.approved?.maxMicros ?? 0, deps.budget?.maxMicros ?? 0);
    const budget = await checkBudget(tx, {
      kind: 'provider',
      costMicros,
      billing,
      ...(deps.runId !== undefined ? { runId: purchase ? purchaseRunId(deps.runId) : deps.runId } : {}),
      now,
      ...(runCeiling > 0 ? { approvedMaxMicros: runCeiling } : {}),
    });
    // A purchase lets `reserve` below answer for the day and the month.
    if (!budget.ok && !(purchase && deps.db && budget.reason !== 'per_run')) {
      refuse(
        new ZtrError(
          'quota_exhausted',
          `the ${budget.reason} spend limit is reached`,
          deps.approved ? { reason: budget.reason, estimateMicros: costMicros, approvedMaxMicros: deps.approved.maxMicros } : { reason: budget.reason },
        ),
      );
    }
    if (deps.cap) {
      if ((await spentByGrant(tx, deps.cap.runId)) + price > deps.cap.maxMicros) {
        refuse(new ZtrError('quota_exhausted', 'the approved maximum of this run is reached', { reason: 'approved_max' }));
      }
    }
    // The mark of a purchase (`usage/breaker.ts`), which only core settles: only this line sets it.
    const runId = purchase ? purchaseRunId(deps.runId) : deps.runId !== undefined ? deps.runId : deps.cap ? deps.cap.runId : undefined;
    // A started run's money is claimed from its `run_authority` row first (own committed
    // connection), so a manual refresh and job ticks of one run never pass its maximum together.
    const run = price > 0 ? deps.budget?.run : undefined;
    let claimed = 0;
    if (run) {
      const c = await claimRun(run.db, run.workspaceId, run.toolId, run.runId, costMicros);
      if (!c || c.claimed <= 0) {
        if (c) deps.budget!.spentMicros = c.spentMicros;
        refuse(budgetExceeded('exec_budget', costMicros, 0, c ? "the run's maximum is used up" : 'this run has no authority to spend'));
      }
      claimed = c!.claimed;
      costMicros = claimed;
      deps.budget!.spentMicros = c!.spentMicros - claimed;
    }
    // Reserve before the attempt, on its own committed connection (app pool, RLS).
    const ownerDb = deps.modules.ownerDb;
    const appDb = deps.db;
    let reservationId: string | null = null;
    if (appDb && costMicros > 0) {
      const r = await reserve(appDb, workspaceId, {
        kind: 'provider',
        micros: costMicros,
        toolId: p.toolId,
        provider: p.providerId,
        ...(runId !== undefined ? { runId } : {}),
        ...(purchase ? { purchase } : {}),
        billing,
        now,
      });
      if (!r.ok) {
        if (run) await chargeRun(run.db, run.workspaceId, run.toolId, run.runId, -claimed);
        if (purchase && (r.reason === 'per_day' || r.reason === 'per_month')) {
          refuse(purchaseOverCap(r.reason, { reason: r.reason, estimateMicros: costMicros, remainingMicros: r.remainingMicros }));
        }
        refuse(budgetExceeded(r.reason, costMicros, r.remainingMicros, `the ${r.reason} spend limit is reached`));
      } else reservationId = r.reservationId;
    }
    const a = providerCtx(tx, workspaceId, p, COMMITTED_STORE.has(name) && appDb ? appDb : undefined);
    let result: R | undefined;
    let failed: unknown;
    try {
      result = await invoke(p, a.ctx, costMicros);
    } catch (err) {
      failed = err;
    }
    const rep = a.reported();
    const res = result as { costMicros?: unknown; cumulative?: unknown; providerRunId?: unknown } | undefined;
    const returned = res?.costMicros;
    const cumulative = rep.costMicros <= 0 && res?.cumulative === true && typeof res.providerRunId === 'string' && res.providerRunId !== '';
    // A purchase the vendor certainly did not charge for (`details.charged: false`) costs nothing either.
    const uncharged = purchase && (failed as { details?: { charged?: unknown } | null } | undefined)?.details?.charged === false;
    const unsent = failed !== undefined && (uncharged || a.provablyUnsent());
    // A refused call is recorded at 0. Not a purchase: that has its own mark, just above.
    const refused = failed !== undefined && !purchase && Object.keys(rep.units).length === 0 && saysRefused(failed) && a.nothingServed();
    // Reported, else returned, else (a priced method that reported nothing) what was reserved.
    const cost =
      rep.costMicros > 0
        ? rep.costMicros
        : typeof returned === 'number' && (returned > 0 || cumulative || (purchase && returned === 0))
          ? returned
          : unsent || refused
            ? 0
            : costMicros;
    const usage = {
      kind: 'provider' as const,
      toolId: p.toolId,
      provider: p.providerId,
      units: rep.units,
      costMicros: cost,
      billing,
      ...(cumulative ? { cumulative: true, providerRunId: res!.providerRunId as string } : {}),
      ...(runId !== undefined ? { runId } : {}),
      ...(purchase ? { purchase } : {}),
    };
    // What this attempt adds to the ledger (a cumulative cost adds only its increase).
    const added = cumulative ? Math.max(0, cost - (await recordedForProviderRun(tx, p, res!.providerRunId as string))) : cost;
    // SR-5: the vendor has billed whatever happens to the caller's transaction, so the usage row
    // commits on its own (owner connection, same workspace): a subscriber that fails and rolls back
    // later no longer hides the spend from the budget, and parallel runs see each other's spend.
    if (reservationId !== null && appDb) {
      if (unsent && rep.costMicros <= 0) await release(appDb, workspaceId, reservationId);
      else await settle(appDb, workspaceId, reservationId, usage);
    } else if (ownerDb) await withWorkspace(ownerDb, workspaceId, (own) => recordUsage(own, usage));
    else await recordUsage(tx, usage);
    if (run) await chargeRun(run.db, run.workspaceId, run.toolId, run.runId, added - claimed);
    if (deps.budget) chargeExecBudget(deps.budget, added);
    if (failed === undefined) return result as R;

    const e = asZtrError(failed);
    if (!e) throw failed;
    last = e;
    if (NO_FALLBACK.has(name) || !FALLBACK_CODES.has(e.code)) throw e;
  }
  throw last ?? new ZtrError('unavailable', `no active provider for "${name}"`);
}

/** `budget_exceeded`: `reason`, the attempt's estimate and what is left under the cap. */
function budgetExceeded(reason: string, estimateMicros: number, remainingMicros: number, message: string): ZtrError {
  return new ZtrError('budget_exceeded', message, { reason, estimateMicros, remainingMicros });
}

/** What the ledger already holds for one vendor run (the `providerRunId` rule of `usage/ledger.ts`). */
async function recordedForProviderRun(tx: Tx, p: Pick<ActiveProvider, 'toolId' | 'providerId'>, providerRunId: string): Promise<number> {
  const l = schema.usageLedger;
  const res = await tx.execute<{ n: string }>(
    sql`select coalesce(sum(${l.costMicros}), 0)::text as n from ${l}
        where ${l.providerRunId} = ${providerRunId} and ${l.toolId} is not distinct from ${p.toolId} and ${l.provider} is not distinct from ${p.providerId}`,
  );
  return Number(res.rows[0]?.n ?? 0);
}

const SEP = '~';

/**
 * The router deps for a caller that runs under a person's approval with a maximum above 0
 * (`CapabilityCaller.approvedMaxMicros` and `approvalId`, set only by the executor): the maximum,
 * and the approval as the run whose usage rows are added up against it. A $0 or missing maximum
 * leaves `deps` unchanged, exactly as a run without an approval.
 */
export function withApprovedMax(deps: RouterDeps, caller: CapabilityCaller): RouterDeps {
  const max = caller.approvedMaxMicros;
  if (max === undefined || !Number.isFinite(max) || max <= 0) return deps;
  const runId = deps.runId ?? (caller.approvalId !== undefined ? `approval:${caller.approvalId}` : undefined);
  return { ...deps, approved: { maxMicros: max }, ...(runId !== undefined ? { runId } : {}) };
}


/**
 * The capability for this workspace, shaped like `Capabilities[C]`. The first argument callers
 * pass (a `ProviderCtx`) is ignored: the router builds each provider's context itself (settings,
 * credential, egress-checked fetch, usage). For async capabilities the external id returned by
 * `start` is prefixed with the tool and provider so `status`/`cancel` reach the same provider.
 */
export async function resolveCapability<C extends keyof Capabilities>(
  deps: RouterDeps,
  tx: Tx,
  workspaceId: string,
  name: C,
  caller: CapabilityCaller = {},
): Promise<Capabilities[C]> {
  deps = withApprovedMax(deps, caller);
  // The execution budget (and its rules) of the calling execution tree.
  if (caller.budget !== undefined) deps = { ...deps, budget: caller.budget };
  if (caller.requireBudget) deps = { ...deps, requireBudget: true };
  if (caller.freeOnly) deps = { ...deps, freeOnly: true };
  if (caller.db !== undefined) deps = { ...deps, db: caller.db };
  if (caller.purchase) deps = { ...deps, purchase: true };
  const cap = String(name);
  if (CORE_DISPATCH_ONLY.has(cap)) {
    // Every send passes the gate. A transport handed out here would reach the
    // vendor with no gate, approval or dispatch row; only `dispatch/{send,channel}.ts` bind one.
    throw new ZtrError('forbidden', `"${cap}" is reachable only through core dispatch (dispatch.create / dispatch.channel.create)`, {
      capability: cap,
      reason: 'core_dispatch_only',
    });
  }
  const blocked: { toolId: string; providerId: string }[] = [];
  let providers = await activeProviders(deps, tx, cap, blocked);
  if (PROVIDER_OR_CORE_ONLY.has(cap) && caller.toolId !== undefined) {
    const own = caller.toolId;
    const mine = providers.filter((p) => p.toolId === own);
    if (providers.length > 0 && mine.length === 0) {
      throw coreOnly(cap, `is reachable only from core or from the tool that provides it, not from tool "${own}"`);
    }
    providers = mine;
  }
  if (OWN_PROVIDERS_FIRST.has(cap) && caller.toolId !== undefined) {
    const mine = providers.filter((p) => p.toolId === caller.toolId);
    if (mine.length > 0) providers = mine;
  }
  if (caller.providerId !== undefined) {
    const named = caller.providerId;
    const risky = blocked.find((b) => namesProvider(b, named));
    if (risky && !providers.some((p) => namesProvider(p, named))) throw riskAckRequiredError(risky.toolId, risky.providerId);
    providers = await onlyNamed(deps, tx, cap, providers, named);
  }
  if (providers.length === 0) {
    if (blocked[0]) throw riskAckRequiredError(blocked[0].toolId, blocked[0].providerId);
    throw (await needsKeyFor(deps, tx, cap)) ?? new ZtrError('unavailable', `no active provider for "${cap}"`, { capability: cap });
  }
  providers = estimatedFor(providers, caller);
  const implOf = (p: ActiveProvider) => (p.impl.capabilities as Record<string, unknown>)[cap];

  const first = implOf(providers[0]!);
  if (typeof first === 'function') {
    let served: ServedProvider | null = null;
    const fn = (_ctx: unknown, ...args: unknown[]) =>
      withFallback(deps, tx, workspaceId, cap, providers, async (p, ctx) => {
        const r = await (implOf(p) as (c: ProviderCtx, ...a: unknown[]) => Promise<unknown>)(ctx, ...args);
        served = { toolId: p.toolId, providerId: p.providerId };
        return r;
      });
    Object.defineProperty(fn, SERVED_PROVIDER, { value: () => served });
    return fn as unknown as Capabilities[C];
  }
  if (typeof first !== 'object' || first === null) {
    throw new ZtrError('unavailable', `provider of "${cap}" has no implementation`);
  }

  let servedBy: string | null = null;
  let served: ServedProvider | null = null;
  const call = async (p: ActiveProvider, method: string, ctx: ProviderCtx, args: unknown[]) => {
    const impl = implOf(p) as Record<string, (c: ProviderCtx, ...a: unknown[]) => Promise<unknown>>;
    const m = impl[method];
    if (typeof m !== 'function') throw new ZtrError('unavailable', `provider ${p.toolId}/${p.providerId} has no ${cap}.${method}`);
    const r = await m.call(impl, ctx, ...args);
    servedBy = p.toolId;
    served = { toolId: p.toolId, providerId: p.providerId };
    return r;
  };
  const byExternalId = (externalId: string): { p: ActiveProvider; inner: string } => {
    const [key, ...rest] = externalId.split(SEP);
    const p = providers.find((x) => `${x.toolId}/${x.providerId}` === key);
    if (!p || rest.length === 0) throw new ZtrError('not_found', `no active provider for external id "${externalId}"`);
    // A run is priced at the provider that runs it.
    return { p: { ...p, estimated: true }, inner: rest.join(SEP) };
  };

  const methods = Object.keys(first as object);
  const out: Record<string, (...a: unknown[]) => Promise<unknown>> = {};
  for (const method of methods) {
    if (NEVER_SERVED.has(`${cap}.${method}`)) {
      out[method] = async () => {
        throw coreOnly(cap, `.${method} is never served: it starts only from an approved dispatch, through the gate`);
      };
      continue;
    }
    if (PASSWORD_METHODS.has(`${cap}.${method}`)) {
      out[method] = async (pass, ...args) => {
        if (pass !== MAILBOX_PASSWORD_PASS || caller.toolId !== undefined) {
          throw coreOnly(cap, `.${method} hands over a password: only mailboxes.connect_bought may ask for it`);
        }
        return withFallback(deps, tx, workspaceId, cap, providers, (p, ctx) => call(p, method, ctx, args), method);
      };
      continue;
    }
    if (PURCHASE_METHODS.has(`${cap}.${method}`)) {
      out[method] = async (_ctx, item, ...rest) => {
        if (!deps.purchase) {
          throw new ZtrError('forbidden', `"${cap}".${method} buys something: only an action that always asks a person first may do that`, { capability: cap, method, reason: 'purchase_only' });
        }
        const max = (item as { maxMicros?: unknown } | null | undefined)?.maxMicros;
        if (typeof max !== 'number' || !Number.isFinite(max) || max < 0) throw new ZtrError('invalid_input', 'a purchase names the most it may cost (maxMicros)');
        return withFallback(deps, tx, workspaceId, cap, providers, (p, ctx, capMicros) => call(p, method, ctx, [{ ...(item as object), maxMicros: Math.min(max, capMicros) }, ...rest]), method);
      };
      continue;
    }
    if (method === 'start') {
      // Job-shaped starts return an external id; others (e.g. `mailbox.warmup@1`) pass through.
      out.start = (_ctx, ...args) =>
        withFallback(deps, tx, workspaceId, cap, providers, async (p, ctx) => {
          const r = (await call(p, 'start', ctx, args)) as { externalId?: unknown } | undefined;
          if (typeof r?.externalId !== 'string') return r;
          return { ...r, externalId: `${p.toolId}/${p.providerId}${SEP}${r.externalId}` };
        }, 'start');
    } else if (method === 'status' || method === 'cancel') {
      out[method] = (_ctx, externalId, ...args) => {
        // An object argument (e.g. `{ mailboxId }`) is not an external id: route like any method.
        if (typeof externalId !== 'string') {
          return withFallback(deps, tx, workspaceId, cap, providers, (p, ctx) => call(p, method, ctx, [externalId, ...args]), method);
        }
        const { p, inner } = byExternalId(externalId);
        return withFallback(deps, tx, workspaceId, cap, [p], (q, ctx) => call(q, method, ctx, [inner, ...args]), method);
      };
    } else {
      out[method] = (_ctx, ...args) => withFallback(deps, tx, workspaceId, cap, providers, (p, ctx) => call(p, method, ctx, args), method);
    }
  }
  Object.defineProperty(out, SERVED_BY, { value: () => servedBy });
  Object.defineProperty(out, SERVED_PROVIDER, { value: () => served });
  return out as unknown as Capabilities[C];
}
