// Tool loader: at boot (and after an install) imports each installed tool's entry, checks
// that the actions it registers equal the manifest's `actions` list (ids and effects), and wires
// its actions (with `toolId`), event subscribers, webhook endpoints and privacy hooks. A tool
// that fails to load is paused, with the reason, in every workspace that has it installed.
import { readdir } from 'node:fs/promises';
import { eq, sql } from 'drizzle-orm';
import {
  ZtrError,
  type ActionCtx,
  type ActionDef,
  type ActionRegistry,
  type Capabilities,
  type CapabilityOptions,
  type ManifestV1,
  type ToolDef,
  type Principal,
} from '@ztr/sdk';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { getCredential } from '../credentials/broker.js';
import { redact } from '../credentials/redact.js';
import { emitEvent } from '../registry/events.js';
import { executeAction, type ExecuteDeps } from '../registry/execute.js';
import { newExecBudget, type ExecBudget } from '../registry/exec-budget.js';
import { subscribe } from '../jobs/outbox-relay.js';
import type { WebhookRegistry } from '../ingress/webhooks.js';
import { toolPages, type PageRegistry } from '../ingress/tool-pages.js';
import { privacyHooks, type PrivacyHookList, type PrivacyHookQuery } from '../privacy/hooks.js';
import {
  FILES_MISSING,
  NEEDS_UPGRADE,
  fetchTool,
  importToolEntry,
  isFilesMissing,
  loadImageIndex,
  removeToolFiles,
  toolDir,
  toolsRoot,
  readInstalledManifest,
  type ToolRuntime,
} from './install.js';
import { coreApiSatisfied } from './core-api.js';
import { InstallSettings } from './lifecycle.js';
import { assertSchemaConforms, listToolMigrations, readSchemaVersion, runToolMigrations, schemaTables, toolSchemaName } from './migrate.js';
import { asZtrError, resolveCapability } from './router.js';
import { registerSequenceOwnerCheck } from '../registry/approval.js';
import { assertHandlerSecret, registerHandlerPrincipal } from '../registry/handler-allowlist.js';
import { registerJobPrincipal, stampJobGrant, type JobScope } from '../registry/job-allowlist.js';

export interface LoaderDeps {
  /** ztr_app database: install rows are read per workspace through `withWorkspace`. */
  db: Db;
  registry: ActionRegistry;
  modules: ToolRuntime;
  webhooks?: WebhookRegistry;
  /** Public page renderers (`GET /p/:slug`); defaults to the process-wide registry. */
  pages?: PageRegistry;
  /** Privacy hook list the tool hooks join; defaults to the process-wide list. */
  hooks?: PrivacyHookList;
  /** Backs `run`, `enqueue` and `secrets` of the context tool code gets outside an action. */
  exec?: ExecuteDeps;
  clock?: { now(): Date };
  /**
   * Whether `toolId` owns the sequencer campaign a host action names. Default
   * `ownsSequencerCampaign`; tests inject one.
   */
  sequenceOwner?: (tx: Tx, workspaceId: string, toolId: string, input: unknown) => Promise<boolean>;
}

/** The capability whose provider tool owns delegated campaigns. */
export const SEQUENCER_CAPABILITY = 'sequence.run@1';

/**
 * Ownership of a delegated campaign, from the host action's own input: every
 * delegated dispatch of the input's enrolment (and, when the input names one, of that campaign)
 * must carry `toolId` as `sequencer_tool_id`, the tool whose provider accepted the
 * hand-off (`sequence.delegate`). No such dispatch, or one handed to another tool (or to
 * nobody), is not owned. Provider order or state never matters.
 */
export async function ownsSequencerCampaign(tx: Tx, toolId: string, input: unknown): Promise<boolean> {
  const i = (input ?? {}) as { enrolmentId?: unknown; campaignId?: unknown };
  if (typeof i.enrolmentId !== 'string' || !UUID_RE.test(i.enrolmentId)) return false;
  if (i.campaignId !== undefined && (typeof i.campaignId !== 'string' || i.campaignId.length === 0)) return false;
  const campaign = typeof i.campaignId === 'string' ? sql`and left(delegate_ref, ${i.campaignId.length + 1}) = ${`${i.campaignId}:`}` : sql``;
  const r = await tx.execute<{ n: number; owned: number }>(sql`
    select count(*)::int as n, count(*) filter (where sequencer_tool_id = ${toolId})::int as owned
      from public.dispatch
     where enrollment_id = ${i.enrolmentId}::uuid and provider = ${SEQUENCER_CAPABILITY} ${campaign}`);
  const row = r.rows[0];
  return !!row && row.n > 0 && row.owned === row.n;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LoadedTool {
  id: string;
  version: string;
  manifest: ManifestV1;
  def: ToolDef;
  /** False for a tool kept only for its privacy hooks (uninstalled, data not purged). */
  installed: boolean;
}

interface Entry extends LoadedTool {
  off: (() => void)[];
}

const loadedByRegistry = new WeakMap<ActionRegistry, Map<string, Entry>>();

function stateOf(registry: ActionRegistry): Map<string, Entry> {
  let m = loadedByRegistry.get(registry);
  if (!m) loadedByRegistry.set(registry, (m = new Map()));
  return m;
}

/**
 * Tools whose privacy hooks could not be loaded while their schema may hold rows: a hook that
 * reports them as not covered (see `registerUncovered`), removed again by `unloadTool`.
 */
const uncoveredByRegistry = new WeakMap<ActionRegistry, Map<string, { why: string; off: () => void }>>();

function uncoveredOf(registry: ActionRegistry): Map<string, { why: string; off: () => void }> {
  let m = uncoveredByRegistry.get(registry);
  if (!m) uncoveredByRegistry.set(registry, (m = new Map()));
  return m;
}

/** Tools the loader has wired into `registry`. */
export function loadedTools(registry: ActionRegistry): LoadedTool[] {
  return [...stateOf(registry).values()].map(({ off: _off, ...m }) => m);
}

/** Removes one tool's actions, subscribers, webhook endpoints and privacy hooks. */
export function unloadTool(registry: ActionRegistry, toolId: string): void {
  const state = stateOf(registry);
  const e = state.get(toolId);
  registry.unregisterTool(toolId);
  const uncovered = uncoveredOf(registry);
  uncovered.get(toolId)?.off();
  uncovered.delete(toolId);
  if (!e) return;
  for (const off of e.off.reverse()) off();
  state.delete(toolId);
}

/** Unloads every tool loaded into `registry` (and every not-covered privacy hook). */
export function unloadTools(registry: ActionRegistry): void {
  for (const id of new Set([...stateOf(registry).keys(), ...uncoveredOf(registry).keys()])) unloadTool(registry, id);
}

const effectKey = (effects: readonly string[]) => [...new Set(effects)].sort().join(',');

/** Registered actions must equal the manifest's `actions` (ids and effects); returns the mismatch, or null. */
export function actionMismatch(manifest: ManifestV1, def: ToolDef): string | null {
  const declared = new Map(manifest.actions.map((a) => [a.id, effectKey(a.effects)]));
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const a of def.actions) {
    seen.add(a.id);
    const want = declared.get(a.id);
    if (want === undefined) problems.push(`registers undeclared action "${a.id}"`);
    else if (want !== effectKey(a.effects ?? [])) {
      problems.push(`action "${a.id}" has effects [${effectKey(a.effects ?? [])}] but declares [${want}]`);
    }
  }
  for (const id of declared.keys()) if (!seen.has(id)) problems.push(`does not register declared action "${id}"`);
  return problems.length ? problems.join('; ') : null;
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map((x) => Number.parseInt(x, 10));
  const pb = b.split(/[.+-]/).map((x) => Number.parseInt(x, 10));
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function systemPrincipal(toolId: string, workspaceId: string): Principal {
  return {
    kind: 'system',
    id: `tool:${toolId}`,
    workspaceId,
    role: null,
    permissions: new Set(),
    operator: false,
    via: 'job',
  };
}

/**
 * The `ActionCtx` tool code gets outside an action (subscribers, privacy hooks, pages, jobs).
 * `handler`: the context of one of the tool's event subscribers (webhooks arrive as
 * `webhook.received`); its principal may call the core actions `TOOL_HANDLER_ACTIONS` lists
 * for this tool, and nothing else beyond what any tool principal may.
 * `job`: the context of a background job run under a grant (`TOOL_JOB_GRANTS`); its
 * principal may call the granted core actions for the people of that run, and its provider
 * calls stop at the run's approved maximum.
 */
export function toolCtx(
  deps: LoaderDeps,
  toolId: string,
  tx: Tx,
  workspaceId: string,
  opts: { handler?: boolean; job?: JobScope; runBudget?: ExecBudget; requireBudget?: boolean } = {},
): ActionCtx {
  const principal = systemPrincipal(toolId, workspaceId);
  if (opts.handler) registerHandlerPrincipal(principal, toolId);
  if (opts.job) registerJobPrincipal(principal, opts.job);
  registerSequenceOwnerCheck(principal, (htx, input) =>
    deps.sequenceOwner ? deps.sequenceOwner(htx, workspaceId, toolId, input) : ownsSequencerCampaign(htx, toolId, input),
  );
  const exec: ExecuteDeps = deps.exec ?? { db: deps.db, registry: deps.registry };
  // A granted run carries its grant as the execution budget of everything it calls (the
  // grant check of `job-allowlist.ts`, reason `approved_max`, still applies on top).
  // A job tick inside `JobCtx.withRun` spends from the run's authority (`runBudget`); a job
  // outside it (`requireBudget`) cannot make a priced call.
  const budget = opts.runBudget ?? (opts.job ? newExecBudget(opts.job.grant.maxMicros, 'run') : undefined);
  return {
    principal,
    workspaceId,
    tx,
    now: () => deps.clock?.now() ?? new Date(),
    emit: (type, payload) => emitEvent(tx, workspaceId, { type, actor: principal.id, payload }),
    enqueue: async (queue, payload, opts) => {
      if (!exec.enqueue) throw new ZtrError('unavailable', 'job queue is not configured');
      // Tool code enqueues only for the workspace it runs in: the job runner later runs the
      // payload's workspace as this tool, so another workspace id is refused, a missing one filled.
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new ZtrError('invalid_input', `job payload for "${queue}" must be an object`);
      }
      const ws = (payload as { workspaceId?: unknown }).workspaceId;
      if (ws !== undefined && ws !== workspaceId) {
        throw new ZtrError('forbidden', `tool "${toolId}" may only enqueue jobs for its own workspace`);
      }
      // Never a job grant: only the starting action's enqueue carries one.
      await exec.enqueue(tx, queue, { ...stampJobGrant(queue, payload), workspaceId }, opts);
    },
    run: async <I2, O2>(id: string, input: I2) =>
      (await executeAction(exec, id, input, principal, {
        tx,
        nested: true,
        ...(budget ? { budget } : {}),
        ...(opts.requireBudget ? { requireBudget: true as const } : {}),
      })) as O2,
    secrets: {
      get: async (name) => {
        assertHandlerSecret(principal, name);
        if (!exec.secrets) throw new ZtrError('unavailable', 'secrets are not configured');
        return exec.secrets(tx, workspaceId, name);
      },
    },
    capability: async <C extends keyof Capabilities>(name: C, options?: CapabilityOptions) => {
      const providerId = options?.providerId;
      if (providerId !== undefined && (typeof providerId !== 'string' || providerId === '')) {
        throw new ZtrError('invalid_input', 'providerId must be a non-empty string');
      }
      return resolveCapability(
        {
          modules: deps.modules,
          ...(deps.clock ? { clock: deps.clock } : {}),
          ...(opts.job ? { cap: { runId: opts.job.grant.id, maxMicros: opts.job.grant.maxMicros } } : {}),
          ...(budget ? { budget } : {}),
          ...(opts.requireBudget ? { requireBudget: true } : {}),
          // Reservations on the app pool (RLS-scoped sums).
          db: exec.db,
        },
        tx,
        workspaceId,
        name,
        { toolId, ...(providerId !== undefined ? { providerId } : {}) },
      );
    },
  };
}

async function installRow(tx: Tx, toolId: string) {
  const t = schema.toolInstall;
  const [row] = await tx.select().from(t).where(eq(t.toolId, toolId)).limit(1);
  return row;
}

async function schemaExists(tx: Tx, toolId: string): Promise<boolean> {
  const res = await tx.execute<{ n: number }>(
    sql`select count(*)::int as n from pg_namespace where nspname = ${toolSchemaName(toolId)}`,
  );
  return (res.rows[0]?.n ?? 0) > 0;
}

/**
 * Privacy hooks run while the workspace still holds the tool's data: it is installed there,
 * or it was uninstalled without purging and its schema remains.
 */
async function holdsData(tx: Tx, toolId: string): Promise<boolean> {
  return (await installRow(tx, toolId)) !== undefined || (await schemaExists(tx, toolId));
}

/** Whether this workspace can see any row in the tool's schema (RLS scopes every tool table to it). */
async function workspaceHasToolRows(tx: Tx, toolId: string): Promise<boolean> {
  const schemaName = toolSchemaName(toolId);
  for (const table of await schemaTables(tx, schemaName)) {
    const r = await tx.execute<{ found: boolean }>(
      sql`select exists (select 1 from ${sql.identifier(schemaName)}.${sql.identifier(table)}) as found`,
    );
    if (r.rows[0]?.found) return true;
  }
  return false;
}

/**
 * Privacy hook for a tool whose own hooks could not be loaded (`why`). Never skipped silently: a
 * person export lists the tool as `{ notCovered: true, reason }`, and an erasure step throws
 * (the job stays `running` and its retry continues once the tool is upgraded), whenever this
 * workspace holds rows in the tool's schema. With no rows there is nothing to cover.
 */
function registerUncovered(deps: LoaderDeps, toolId: string, why: string): void {
  const list = deps.hooks ?? privacyHooks;
  const reason = `privacy hooks of tool "${toolId}" are not loaded: ${why}`;
  const uncovered = uncoveredOf(deps.registry);
  uncovered.get(toolId)?.off();
  uncovered.set(toolId, {
    why,
    off: list.register({
      toolId,
      exportPerson: async (tx: Tx) => ((await workspaceHasToolRows(tx, toolId)) ? { notCovered: true, reason } : undefined),
      purgePerson: async (tx: Tx) => {
        if (!(await workspaceHasToolRows(tx, toolId))) return 0;
        throw new ZtrError('unavailable', `${reason}; its data was not erased. Run "ztr tools upgrade ${toolId}" and the erasure continues.`, {
          toolId,
          notCovered: true,
        });
      },
    }),
  });
}

/**
 * Runs the migrations of `dir` that the tool's kept schema has not applied yet (as `tools.upgrade`
 * does, on the owner database, with the conformance check). A tool without a schema holds no
 * rows, so nothing is created for it. A schema that a newer version made is refused: the hooks in
 * `dir` do not know its later tables, and an erasure would report rows it left behind as erased.
 */
async function migrateKeptSchema(rt: ToolRuntime, toolId: string, dir: string): Promise<void> {
  const schemaName = toolSchemaName(toolId);
  await rt.ownerDb.transaction(async (otx) => {
    const applied = await readSchemaVersion(otx, schemaName);
    if (applied === null) return;
    const newest = (await listToolMigrations(dir)).at(-1)?.number ?? 0;
    if (newest < applied) throw new ZtrError('tool_incompatible', 'that version is older than its tables');
    if (newest === applied) return;
    await runToolMigrations(otx, schemaName, dir);
    await assertSchemaConforms(otx, schemaName);
  });
}

/**
 * A tool whose files on the data volume cannot load (`err`) keeps its privacy hooks: built for
 * another tool API (`tool_incompatible`), its hooks are loaded from the
 * version in the list this core came with, fetched and verified as `tools.upgrade` does, after the
 * kept schema is migrated to it. Never from a newer list: this runs at start, without a person who
 * asked for new code. When that is not possible (or the failure is another one) the tool is
 * registered as not covered (`registerUncovered`), never left out silently.
 */
async function keepPrivacyHooks(deps: LoaderDeps, toolId: string, err: unknown): Promise<void> {
  const failure = String(redact((err as Error)?.message ?? 'unknown error'));
  if (!(err instanceof ZtrError && err.code === 'tool_incompatible')) {
    registerUncovered(deps, toolId, failure);
    return;
  }
  let fetched: Awaited<ReturnType<typeof fetchTool>> | undefined;
  try {
    fetched = await fetchTool(deps.modules, toolId, undefined, { list: loadImageIndex });
    const def = await importCompatibleEntry(fetched.dir, fetched.manifest);
    await migrateKeptSchema(deps.modules, toolId, fetched.dir);
    const e: Entry = { id: toolId, version: fetched.manifest.version, manifest: fetched.manifest, def, installed: false, off: [] };
    stateOf(deps.registry).set(toolId, e);
    wirePrivacy(deps, e);
    console.error(`[tools] ${toolId}: privacy hooks loaded from ${fetched.manifest.version}, the version this ProjectZTR came with, until it is upgraded`);
  } catch (fallbackErr) {
    if (fetched?.extracted) await removeToolFiles(deps.modules, toolId, fetched.manifest.version).catch(() => undefined);
    const why = `${failure}; the version this ProjectZTR came with did not load either: ${String(redact((fallbackErr as Error)?.message ?? 'unknown error'))}`;
    console.error(`[tools] ${toolId} ${why}`);
    registerUncovered(deps, toolId, why);
  }
}

/** A handler or job the tool marked `restrictOnly: true` (it only stops, removes or suppresses). */
export function isRestrictOnly(v: unknown): boolean {
  return (v as { restrictOnly?: unknown } | null)?.restrictOnly === true;
}

/** The person and every id merged into them, survivor first, without repeats. */
function idsOf(q: PrivacyHookQuery): string[] {
  return [...new Set([q.personId, ...(q.personIds ?? [])])];
}

function wirePrivacy(deps: LoaderDeps, e: Entry): void {
  const { def, id } = e;
  if (!def.exportPerson && !def.purgePerson) return;
  const list = deps.hooks ?? privacyHooks;
  const exportPerson = def.exportPerson;
  const purgePerson = def.purgePerson;
  e.off.push(
    list.register({
      toolId: id,
      ...(exportPerson
        ? {
            // Every id of the person (merged aliases included). One id keeps the tool's own shape;
            // several give `{ [personId]: rows }` for the ids that have any.
            exportPerson: async (tx: Tx, q: PrivacyHookQuery) => {
              if (!(await holdsData(tx, id))) return undefined;
              const ids = idsOf(q);
              const ctx = toolCtx(deps, id, tx, q.workspaceId);
              if (ids.length === 1) return exportPerson(ctx, ids[0]!);
              const out: Record<string, unknown> = {};
              for (const pid of ids) {
                const v = await exportPerson(ctx, pid);
                if (v !== undefined) out[pid] = v;
              }
              return out;
            },
          }
        : {}),
      ...(purgePerson
        ? {
            purgePerson: async (tx: Tx, q: PrivacyHookQuery) => {
              if (!(await holdsData(tx, id))) return 0;
              // Every id of the person (merged aliases included). ToolDef types it as void; a
              // returned count is recorded in the erasure receipt.
              const ctx = toolCtx(deps, id, tx, q.workspaceId);
              let total: number | undefined;
              for (const pid of idsOf(q)) {
                const n = (await purgePerson(ctx, pid)) as unknown;
                if (typeof n === 'number') total = (total ?? 0) + n;
              }
              return total;
            },
          }
        : {}),
    }),
  );
}

function wireRuntime(deps: LoaderDeps, e: Entry): void {
  const { def, id, manifest } = e;
  for (const a of def.actions) {
    const handler = (a as ActionDef<any, any>).handler;
    deps.registry.register({
      ...(a as ActionDef<any, any>),
      toolId: id,
      // A packed tool bundles its own `@ztr/sdk`, so its `ZtrError` is not core's class and every
      // surface (REST, MCP, web) would answer `unavailable: Internal error`. A thrown error with a
      // known `code` becomes core's `ZtrError` with its redacted message and details.
      handler: async (ctx, input) => {
        try {
          return await handler(ctx, input);
        } catch (err) {
          throw asZtrError(err) ?? err;
        }
      },
    });
  }
  for (const [topic, handler] of Object.entries(def.subscribers ?? {})) {
    e.off.push(
      subscribe(topic, async (tx, ev) => {
        const row = await installRow(tx, id);
        // A restrict-only subscriber (stop, withdrawal, suppression) also runs while the tool is
        // paused, so a stop received meanwhile still reaches the provider.
        if (row?.state !== 'active' && !(row?.state === 'paused' && isRestrictOnly(handler))) return;
        await handler(toolCtx(deps, id, tx, ev.workspaceId, { handler: true }), { type: ev.topic, payload: ev.payload });
      }),
    );
  }
  if (deps.webhooks) {
    for (const w of manifest.webhooks ?? []) {
      deps.webhooks.registerEndpoint({
        slug: w.slug,
        verify: w.verify,
        toolId: id,
        // Per-workspace secret stored with credentials.set under `<toolId>.webhook.<slug>`.
        secret: async (tx) => {
          const row = await installRow(tx, id);
          if (row?.state !== 'active') return null;
          return getCredential(tx, `${id}.webhook.${w.slug}`);
        },
      });
      const hooks = deps.webhooks;
      e.off.push(() => hooks.unregisterEndpoint(w.slug));
    }
  }
  if (def.renderPage) {
    const renderPage = def.renderPage.bind(def);
    e.off.push(
      (deps.pages ?? toolPages).register(id, async (tx, workspaceId, req) => {
        const row = await installRow(tx, id);
        if (row?.state !== 'active') return null;
        return renderPage(toolCtx(deps, id, tx, workspaceId), req);
      }),
    );
  }
  wirePrivacy(deps, e);
}

/** Removes one tool's wiring and returns its entry (or undefined when nothing was loaded). */
function detach(registry: ActionRegistry, toolId: string): Entry | undefined {
  const state = stateOf(registry);
  const e = state.get(toolId);
  unloadTool(registry, toolId);
  return e;
}

/** Wires `e` again: everything when installed, else only its privacy hooks. */
function attach(deps: LoaderDeps, e: Entry): void {
  const entry: Entry = { ...e, off: [] };
  stateOf(deps.registry).set(entry.id, entry);
  try {
    if (entry.installed) wireRuntime(deps, entry);
    else wirePrivacy(deps, entry);
  } catch (err) {
    unloadTool(deps.registry, entry.id);
    throw err;
  }
}

/** Undoes one `loadTool` / `unloadUnusedTool` call (used when the calling action fails). */
export type LoaderUndo = () => void;

/** A version that is known to load and is not running yet. */
export interface PreparedTool {
  actions: readonly ActionDef<any, any>[];
  /** Puts it in the place of the running version; keeps a newer one. */
  swap(): LoaderUndo;
}

/** What core has already registered for somebody else, or cannot register at all: found here, not half way through a swap. */
function cannotWire(deps: LoaderDeps, manifest: ManifestV1, def: ToolDef): string | null {
  const ids = def.actions.map((a) => a.id);
  const others = new Set(deps.registry.list().filter((d) => d.toolId !== manifest.id).map((d) => d.id));
  const taken = ids.find((id, i) => others.has(id) || ids.indexOf(id) !== i);
  if (taken !== undefined) return `registers action "${taken}", which is already registered`;
  for (const w of deps.webhooks ? (manifest.webhooks ?? []) : []) {
    if (!deps.webhooks!.hasVerifier(w.verify)) return `uses the unknown webhook verifier "${w.verify}"`;
    const owner = deps.webhooks!.endpoint(w.slug);
    if (owner && owner.toolId !== manifest.id) return `registers webhook endpoint "${w.slug}", which is already registered`;
  }
  return null;
}

/**
 * Proves that a version on disk loads in this core and fits its manifest, and changes nothing that runs.
 * An update does this before it saves anything, and swaps only once all of it is saved.
 */
export async function prepareTool(deps: LoaderDeps, toolId: string, version: string): Promise<PreparedTool> {
  const dir = toolDir(deps.modules, toolId, version);
  const manifest = await readInstalledManifest(dir);
  const def = await importCompatibleEntry(dir, manifest);
  const mismatch = actionMismatch(manifest, def);
  if (mismatch) throw new ZtrError('invalid_input', `tool ${toolId} ${mismatch}`);
  const conflict = cannotWire(deps, manifest, def);
  if (conflict) throw new ZtrError('conflict', `tool ${toolId} ${conflict}`);
  return {
    actions: def.actions,
    swap() {
      const cur = stateOf(deps.registry).get(toolId);
      const newer = cur?.installed ? compareSemver(cur.version, version) : -1;
      // The same version can be other code: a reinstall brings fresh files, and `import` a new object for them.
      if (newer > 0 || (newer === 0 && cur!.def === def)) return () => {};
      const uncovered = uncoveredOf(deps.registry).get(toolId)?.why;
      const prev = detach(deps.registry, toolId);
      const restore = () => {
        if (prev) attach(deps, prev);
        if (uncovered !== undefined) registerUncovered(deps, toolId, uncovered);
      };
      try {
        attach(deps, { id: toolId, version, manifest, def, installed: true, off: [] });
      } catch (err) {
        restore();
        throw err;
      }
      return () => {
        detach(deps.registry, toolId);
        restore();
      };
    },
  };
}

/**
 * Loads one tool version at runtime (after `tools.install`): reads the
 * manifest and entry from the files on disk, checks the actions against the manifest and wires
 * actions, subscribers, webhook endpoints and privacy hooks, replacing an older loaded version.
 * A newer (or the same) version already loaded is kept, as at boot. Registering before the
 * install row commits is safe: the executor refuses actions of a tool that is not active.
 * Throws when the entry does not load; the caller's transaction then rolls back.
 */
export async function loadTool(deps: LoaderDeps, toolId: string, version: string): Promise<LoaderUndo> {
  const cur = stateOf(deps.registry).get(toolId);
  if (cur?.installed && compareSemver(cur.version, version) >= 0) return () => {};
  return (await prepareTool(deps, toolId, version)).swap();
}

/**
 * After an uninstall: when no workspace has the tool installed any more, removes its actions,
 * subscribers and webhook endpoints. With `keepPrivacy` (data not purged, schema kept) its
 * privacy hooks stay so a person export still includes the data; otherwise everything goes.
 */
export function unloadUnusedTool(deps: LoaderDeps, toolId: string, keepPrivacy: boolean): LoaderUndo {
  // A tool whose hooks could not be loaded stays reported as not covered while its data is kept.
  const uncovered = uncoveredOf(deps.registry).get(toolId)?.why;
  const prev = detach(deps.registry, toolId);
  if (keepPrivacy && uncovered !== undefined) registerUncovered(deps, toolId, uncovered);
  const restore = () => {
    if (prev) attach(deps, prev);
    if (uncovered !== undefined) registerUncovered(deps, toolId, uncovered);
  };
  if (!prev) return () => restore();
  if (keepPrivacy) attach(deps, { ...prev, installed: false });
  return () => {
    detach(deps.registry, toolId);
    restore();
  };
}

/**
 * `importToolEntry` after the tool API check: a manifest whose `coreApi` range does not accept
 * this core's CORE_API is refused as `tool_incompatible` / NEEDS_UPGRADE before its code is imported.
 */
async function importCompatibleEntry(dir: string, manifest: ManifestV1): Promise<ToolDef> {
  if (!coreApiSatisfied(manifest.coreApi)) {
    throw new ZtrError('tool_incompatible', NEEDS_UPGRADE, { toolId: manifest.id, version: manifest.version, coreApi: manifest.coreApi });
  }
  return importToolEntry(dir, manifest);
}

/** Pauses `toolId` with `reason` in each listed workspace and emits `tool.paused`. */
async function pauseEverywhere(
  deps: LoaderDeps,
  toolId: string,
  workspaces: string[],
  reason: string,
  incompatible = false,
): Promise<void> {
  for (const workspaceId of workspaces) {
    await withWorkspace(deps.db, workspaceId, (tx) => pauseInstall(deps, tx, workspaceId, toolId, reason, incompatible));
  }
}

/** Pauses one workspace's install as the loader does, in the caller's transaction. */
export async function pauseInstall(deps: LoaderDeps, tx: Tx, workspaceId: string, toolId: string, reason: string, incompatible = false): Promise<void> {
  const t = schema.toolInstall;
  const row = await installRow(tx, toolId);
  if (!row) return;
  const { loadFailed: _prev, ...s } = InstallSettings.parse(row.settings ?? {});
  await tx
    .update(t)
    .set({
      state: 'paused',
      reason,
      // A load failure (not `tool_incompatible`) pauses the tool as a whole, whatever its
      // other connections say, until a person's check passes or an upgrade reinstalls it.
      settings: { ...s, lastCheck: 'failed', lastMessage: reason, incompatible, ...(incompatible ? {} : { loadFailed: reason }) },
      updatedAt: deps.clock?.now() ?? new Date(),
    })
    .where(eq(t.id, row.id));
  await emitEvent(tx, workspaceId, {
    type: 'tool.paused',
    actor: 'system:module-loader',
    payload: { toolId, reason, source: 'loader', ...(incompatible ? { code: 'tool_incompatible' } : {}) },
  });
}

/** Every (tool, version) installed in any workspace, with the workspaces that have it. */
async function collectInstalls(db: Db): Promise<Map<string, { versions: Set<string>; workspaces: string[] }>> {
  const out = new Map<string, { versions: Set<string>; workspaces: string[] }>();
  const workspaces = await db.select({ id: schema.organization.id }).from(schema.organization);
  for (const { id: workspaceId } of workspaces) {
    const rows = await withWorkspace(db, workspaceId, (tx) =>
      tx.select({ toolId: schema.toolInstall.toolId, version: schema.toolInstall.version }).from(schema.toolInstall),
    );
    for (const r of rows) {
      let e = out.get(r.toolId);
      if (!e) out.set(r.toolId, (e = { versions: new Set(), workspaces: [] }));
      e.versions.add(r.version);
      e.workspaces.push(workspaceId);
    }
  }
  return out;
}

async function listDirs(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.filter((d) => d.isDirectory()).map((d) => d.name);
}

/**
 * Loads every installed tool into `deps.registry` (replacing what was loaded before). When
 * workspaces run different versions, the newest is loaded. Tools whose files remain on disk
 * without any install (uninstalled, data not purged) get only their privacy hooks, so a person
 * export still includes their data until it is purged.
 */
export async function loadInstalledTools(deps: LoaderDeps): Promise<void> {
  const state = stateOf(deps.registry);
  const installs = await collectInstalls(deps.db);

  for (const [toolId, inst] of installs) {
    const version = [...inst.versions].sort(compareSemver).at(-1)!;
    unloadTool(deps.registry, toolId);
    const dir = toolDir(deps.modules, toolId, version);
    const e: Entry = { id: toolId, version, manifest: undefined as never, def: undefined as never, installed: true, off: [] };
    try {
      e.manifest = await readInstalledManifest(dir);
      e.def = await importCompatibleEntry(dir, e.manifest);
      const mismatch = actionMismatch(e.manifest, e.def);
      if (mismatch) throw new ZtrError('invalid_input', `tool ${toolId} ${mismatch}`);
      state.set(toolId, e);
      wireRuntime(deps, e);
    } catch (err) {
      unloadTool(deps.registry, toolId);
      // Built for another tool API: paused as NEEDS_UPGRADE (settings.incompatible) until
      // `tools.upgrade` reinstalls it.
      const incompatible = err instanceof ZtrError && err.code === 'tool_incompatible';
      const reason = incompatible
        ? NEEDS_UPGRADE
        : isFilesMissing(err)
          ? FILES_MISSING
          : `failed to load: ${String(redact((err as Error).message ?? 'unknown error'))}`;
      console.error(`[tools] ${toolId}@${version} ${reason}`);
      await pauseEverywhere(deps, toolId, inst.workspaces, reason, incompatible);
      // Its data stays: erasure and export must still reach it while it waits for the upgrade.
      await keepPrivacyHooks(deps, toolId, err);
    }
  }

  // Uninstalled everywhere but files kept (no purge): privacy hooks only.
  const root = toolsRoot(deps.modules);
  for (const toolId of await listDirs(root)) {
    if (installs.has(toolId) || state.has(toolId)) continue;
    const versions = (await listDirs(`${root}/${toolId}`)).sort(compareSemver);
    const version = versions.at(-1);
    if (!version) continue;
    try {
      const dir = toolDir(deps.modules, toolId, version);
      const manifest = await readInstalledManifest(dir);
      const def = await importCompatibleEntry(dir, manifest);
      const e: Entry = { id: toolId, version, manifest, def, installed: false, off: [] };
      state.set(toolId, e);
      wirePrivacy(deps, e);
    } catch (err) {
      console.error(`[tools] ${toolId}@${version} privacy hooks not loaded: ${String(redact((err as Error).message ?? ''))}`);
      await keepPrivacyHooks(deps, toolId, err);
    }
  }
}
