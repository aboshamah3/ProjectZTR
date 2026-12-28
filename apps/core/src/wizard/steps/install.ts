// Step 5 `install`: runs `tools.install` for each selected tool. Each install runs under its
// own savepoint, so a failure (fetch, checksum, migration) rolls back only that tool and the
// others still install. Install applies each tool's recommended provider, so a tool is
// `active` or waits for a key right away. The view lists every selected tool with its state and,
// for one waiting for a key, the page where the key is given. While a selected tool failed to
// install the step stays open and names it: submit {} to retry or { skipFailed: true } to go on.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, isUnusedMember, toJsonSchema } from '@ztr/sdk';
import { parseStepInput, type WizardCtx, type WizardStep } from '../engine.js';
import { selectedTools } from './recommend.js';

export const InstallInput = z
  .object({
    /** Continue without the tools that failed to install (they stay available to install later). */
    skipFailed: z.boolean().optional(),
  })
  .strict();
const INPUT_SCHEMA = toJsonSchema(InstallInput, 'input');

const Failure = z.object({ id: z.string(), code: z.string(), message: z.string() });
/** `workspace_settings.wizard.install`: what was attempted and what failed. */
export const InstallState = z.object({
  attempted: z.array(z.string()),
  failures: z.array(Failure),
  /** Failed tools the user chose to continue without. */
  skipped: z.array(z.string()).default([]),
});
type InstallState = z.infer<typeof InstallState>;

export interface ToolState {
  id: string;
  name: string;
  state: string;
  reason: string;
  /** It came with a module that works without it (`isUnusedMember`): nobody is asked for its key. */
  unused?: true;
}

async function installState(ctx: WizardCtx): Promise<InstallState | null> {
  const parsed = InstallState.safeParse((await ctx.state()).install);
  return parsed.success ? parsed.data : null;
}

/** State of each of `ids` as `tools.list` reports it (`available` when not installed). */
export async function toolStates(ctx: WizardCtx, ids: string[]): Promise<ToolState[]> {
  if (ids.length === 0) return [];
  const listed = await ctx.action.run<Record<string, never>, { modules: ToolState[] }>('tools.list', {});
  const byId = new Map(listed.modules.map((m) => [m.id, m]));
  return ids.map((id) => {
    const m = byId.get(id);
    const state = { id, name: m?.name ?? id, state: m?.state ?? 'available', reason: m?.reason ?? 'not in the registry' };
    return isUnusedMember(state, listed.modules) ? { ...state, unused: true } : state;
  });
}

/** Selected tools that are installed (any state but `available`). */
export async function installedSelection(ctx: WizardCtx): Promise<ToolState[]> {
  return (await toolStates(ctx, (await selectedTools(ctx)) ?? [])).filter((m) => m.state !== 'available');
}

let savepointSeq = 0;

/** Runs `fn` under a savepoint of the action's transaction: on error only its writes roll back. */
export async function isolated<T>(ctx: WizardCtx, fn: () => Promise<T>): Promise<T> {
  const name = sql.raw(`wizard_install_${++savepointSeq}`);
  await ctx.action.tx.execute(sql`savepoint ${name}`);
  try {
    const out = await fn();
    await ctx.action.tx.execute(sql`release savepoint ${name}`);
    return out;
  } catch (err) {
    await ctx.action.tx.execute(sql`rollback to savepoint ${name}`);
    throw err;
  }
}

/** Where a tool waiting for a key gets it: the AI key page, or the tool's own setup page (secure key link). */
export function keySetupUrl(m: Pick<ToolState, 'id' | 'reason'>): string {
  return m.reason === 'AI key required' ? '/settings/workspace#ai' : `/settings/tools/${encodeURIComponent(m.id)}`;
}

/** Recorded failures of tools that are still not installed and that the user did not skip. */
function openFailures(st: InstallState | null, states: ToolState[]): z.infer<typeof Failure>[] {
  if (!st) return [];
  return st.failures.filter((f) => !st.skipped.includes(f.id) && states.find((m) => m.id === f.id)?.state === 'available');
}

export const installStep: WizardStep = {
  id: 'install',
  canSkip: false,
  async isComplete(ctx) {
    const selected = (await selectedTools(ctx)) ?? [];
    if (selected.length === 0) return true;
    const st = await installState(ctx);
    if (st === null || !selected.every((id) => st.attempted.includes(id))) return false;
    if (st.failures.length === 0) return true;
    return openFailures(st, await toolStates(ctx, selected)).length === 0;
  },
  async view(ctx) {
    const selected = (await selectedTools(ctx)) ?? [];
    const st = await installState(ctx);
    const states = await toolStates(ctx, selected);
    const failures = st?.failures ?? [];
    const open = openFailures(st, states);
    const attempted = st !== null && selected.every((id) => st.attempted.includes(id));
    const waitingForKey = states.filter((m) => m.state === 'needs_key' && !m.unused);
    const keyNote =
      waitingForKey.length > 0
        ? ` Still need a key: ${waitingForKey.map((m) => `${m.name} (${m.reason === 'AI key required' ? 'AI key' : 'API key'})`).join(', ')}.` +
          ' The next step asks for each key; each tool\'s setupUrl is the page where a person gives it on a secure link.'
        : '';
    return {
      title: 'Install the selected tools',
      instructions: attempted
        ? open.length > 0
          ? `Could not install: ${open.map((f) => `${f.id} (${f.code}: ${f.message})`).join('; ')}. ` +
            'Submit {} to retry, or { skipFailed: true } to continue without them (they stay available under Settings, Tools & integrations).' +
            keyNote
          : `The selected tools are installed with their recommended providers.${keyNote}`
        : `Submit {} to install: ${selected.join(', ') || 'nothing selected'}.`,
      inputSchema: INPUT_SCHEMA,
      status: selected.length === 0 || (attempted && open.length === 0) ? 'complete' : 'needs_input',
      summary: {
        modules: states.map((m) => {
          const f = failures.find((x) => x.id === m.id);
          return {
            ...m,
            ...(f && m.state === 'available' ? { error: { code: f.code, message: f.message } } : {}),
            ...(m.state === 'needs_key' && !m.unused ? { setupUrl: keySetupUrl(m) } : {}),
          };
        }),
      },
    };
  },
  async submit(ctx, input) {
    const v = parseStepInput('install', InstallInput, input);
    const selected = (await selectedTools(ctx)) ?? [];
    if (v.skipFailed) {
      const st = await installState(ctx);
      if (st) await ctx.patch({ install: { ...st, skipped: [...new Set([...st.skipped, ...st.failures.map((f) => f.id)])] } });
      return;
    }
    const failures: z.infer<typeof Failure>[] = [];
    for (const id of selected) {
      try {
        await isolated(ctx, () => ctx.action.run('tools.install', { id }));
      } catch (err) {
        const e = err instanceof ZtrError ? err : null;
        failures.push({ id, code: e?.code ?? 'unavailable', message: e?.message ?? 'install failed' });
      }
    }
    await ctx.patch({ install: { attempted: selected, failures, skipped: [] } });
  },
};

/**
 * `tools.list`, or `null` when the registry or the tool runtime cannot be reached (for
 * example no owner database configured): the wizard then shows every tool as planned.
 */
export async function listToolsOrNull<T>(ctx: WizardCtx): Promise<{ modules: T[] } | null> {
  try {
    return await isolated(ctx, () => ctx.action.run<Record<string, never>, { modules: T[] }>('tools.list', {}));
  } catch {
    return null;
  }
}
