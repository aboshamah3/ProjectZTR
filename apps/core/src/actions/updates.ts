import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { defineAction, type ActionCtx, type ActionDef } from '@ztr/sdk';
import { isOwnerInWebApp } from '../registry/execute.js';
import { listRuntimeFromEnv, refreshLiveList, type ListRuntime } from '../tools/live-list.js';
import { checkForRelease, Version } from '../updates/releases.js';
import { updateRuntimeFromEnv, type UpdateRuntime } from '../updates/runtime.js';
import { UpdateView, requestUpdate, setDailyCheck, updateView } from '../updates/status.js';

export const SystemUpdateGetInput = z.object({}).strict();
/** `canManage`: this caller may use the other three actions (the owner in the web app). */
export const SystemUpdateGetOutput = UpdateView.extend({ canManage: z.boolean() });
export const SystemUpdateCheckInput = z.object({}).strict();
export const SystemUpdateSettingsInput = z.object({ dailyCheck: z.boolean() }).strict();
export const SystemUpdateInstallInput = z.object({ version: Version }).strict();
/** `started` is false when this version was already asked for: nothing changed. */
export const SystemUpdateInstallOutput = SystemUpdateGetOutput.extend({ started: z.boolean() });

/** One request at a time, over every core process of this installation (any constant). */
const INSTALL_LOCK_KEY = 0x67746d02;

const OWNER_ONLY = 'Only the workspace owner can do this, signed in to the web app (Settings, Workspace); an assistant or a key is refused.';

/**
 * Updates of ZTR itself. Everyone may read the state. The other three are in `OWNER_IN_PERSON_ACTIONS`
 * (registry/execute.ts), which decides who gets as far as these handlers.
 */
export function updateActions(deps: { updates?: UpdateRuntime; modules?: ListRuntime } = {}): ActionDef<any, any>[] {
  const runtime = (): UpdateRuntime => deps.updates ?? updateRuntimeFromEnv();
  const view = async (ctx: ActionCtx) => ({ ...(await updateView(runtime(), ctx.now())), canManage: isOwnerInWebApp(ctx.principal) });
  return [
    defineAction({
      id: 'system.update.get',
      version: 1,
      title: 'Updates of ZTR',
      description:
        'The version of ZTR that runs, the newest release with what is new, whether the updater is installed, the update that runs or ran last, and whether ZTR looks for new versions every day. Reading only: a person installs updates in the web app (Settings, Workspace).',
      input: SystemUpdateGetInput,
      output: SystemUpdateGetOutput,
      effects: ['read'],
      permissions: [],
      idempotent: false,
      handler: (ctx) => view(ctx),
    }),
    defineAction({
      id: 'system.update.check',
      version: 1,
      title: 'Look for a new version of ZTR now',
      description: `Reads the public release list of ProjectZTR and the newest list of modules once, and answers with the state. Installs nothing. ${OWNER_ONLY}`,
      input: SystemUpdateCheckInput,
      output: SystemUpdateGetOutput,
      effects: ['admin'],
      permissions: ['system:manage'],
      idempotent: false,
      mcp: 'hidden',
      async handler(ctx) {
        // Side by side: together they must end before the database gives up on this transaction (60 s idle).
        await Promise.all([checkForRelease(runtime(), ctx.now()), refreshLiveList(deps.modules ?? listRuntimeFromEnv(), ctx.now())]);
        return view(ctx);
      },
    }),
    defineAction({
      id: 'system.update.settings',
      version: 1,
      title: 'Look for new versions of ZTR every day',
      description: `Switches the daily check for a new version on or off: { dailyCheck }. ${OWNER_ONLY}`,
      input: SystemUpdateSettingsInput,
      output: SystemUpdateGetOutput,
      effects: ['admin'],
      permissions: ['system:manage'],
      idempotent: false,
      mcp: 'hidden',
      async handler(ctx, input) {
        await setDailyCheck(runtime(), input.dailyCheck);
        return view(ctx);
      },
    }),
    defineAction({
      id: 'system.update.install',
      version: 1,
      title: 'Install the new version of ZTR',
      description: `Asks the updater on the server to install the newest release: { version }, exactly as system.update.get gives it. ${OWNER_ONLY}`,
      input: SystemUpdateInstallInput,
      output: SystemUpdateInstallOutput,
      effects: ['admin'],
      permissions: ['system:manage'],
      idempotent: false,
      mcp: 'hidden',
      async handler(ctx, input) {
        await ctx.tx.execute(sql`select pg_advisory_xact_lock(${INSTALL_LOCK_KEY})`);
        const started = await requestUpdate(runtime(), input.version, ctx.now(), (from) =>
          ctx.emit('system.update.requested', { from, version: input.version }),
        );
        return { ...(await view(ctx)), started };
      },
    }),
  ];
}
