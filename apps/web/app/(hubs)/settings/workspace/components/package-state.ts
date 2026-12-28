import type { ActionMap } from '@ztr/client';
import { PAUSED_BY_USER, isIncompatible, isUnusedMember, moduleOf } from '@ztr/sdk';
import { AI_KEY_REQUIRED, REAPPROVAL_REQUIRED } from '@/lib/ztr/tool-state';

export type Tool = ActionMap['tools.list']['output']['modules'][number];

/** A module as this page shows it, on one card: its own tool, and the tools that are part of it (mostly none). */
export type Module = Tool & { parts: Tool[] };

/** The modules in `tools`, in that order. A part whose module is not in the list stands for itself. */
export function modulesOf(tools: readonly Tool[]): Module[] {
  const ids = new Set(tools.map((t) => t.id));
  const isPart = (t: Tool) => moduleOf(t.id) !== t.id && ids.has(moduleOf(t.id));
  return tools.filter((t) => !isPart(t)).map((t) => ({ ...t, parts: tools.filter((p) => isPart(p) && moduleOf(p.id) === t.id) }));
}

export const membersOf = (m: Module): Tool[] => [m, ...m.parts];

/** Whether anything of the module is installed; when only some of it is, the update brings the rest. */
export const isInstalled = (m: Module): boolean => membersOf(m).some((t) => t.version !== null);

/** How a module stands. `newPermissions`: while it waits for new permissions, what they are, in plain words. */
export type Waiting = Pick<Tool, 'state' | 'reason'> & { newPermissions?: string[] | null | undefined };

/** Core's reasons for an installed module that a person has to know about here. */
const FILES_MISSING = 'tool files are missing'; // a backup restored on another server holds no files
const UPDATE_STOPPED = 'The update stopped halfway. Press Update again.';
const LOAD_FAILED = 'failed to load: ';

/** Why the installed files do not run here: gone, half updated, or made for another version of ZTR. */
export type Trouble = 'files' | 'stopped' | 'unfit';

/** One call of core that an install or update of a module takes. */
export interface OrderStep {
  id: string;
  name: string;
  kind: 'install' | 'update';
  /** The version it goes to. */
  to: string;
}

export interface Outdated {
  id: string;
  name: string;
  /** The version in the list of this ZTR (of the module itself); null when nothing in it can be updated. */
  to: string | null;
  /** The first trouble of the module or its parts. */
  trouble: Trouble | null;
  /** What does not run here: the module or a part of it, each with its own version to go to. */
  troubles: { id: string; name: string; to: string | null; trouble: Trouble }[];
  steps: OrderStep[];
}

function troubleOf(t: Pick<Tool, 'state' | 'reason'>): Trouble | null {
  if (t.state !== 'paused') return null;
  if (t.reason === FILES_MISSING) return 'files';
  if (t.reason === UPDATE_STOPPED) return 'stopped';
  return isIncompatible(t.reason) ? 'unfit' : null;
}

/** What needs an update first, then by name. */
export function byNeed(a: Pick<Outdated, 'trouble' | 'name'>, b: Pick<Outdated, 'trouble' | 'name'>): number {
  return Number(b.trouble !== null) - Number(a.trouble !== null) || a.name.localeCompare(b.name);
}

/** What an install of a module that is not there takes: core brings the parts by itself, and a call for each says how it went. */
export function installSteps(m: Module): OrderStep[] {
  return membersOf(m).flatMap((t) => (t.version === null && t.latestVersion !== null ? [{ id: t.id, name: t.name, kind: 'install' as const, to: t.latestVersion }] : []));
}

function outdatedOf(m: Module): Outdated | null {
  if (m.source !== 'registry' || !isInstalled(m)) return null;
  const there = membersOf(m).filter((t) => t.version !== null);
  const troubles = there.flatMap((t) => {
    const trouble = troubleOf(t);
    return trouble === null ? [] : [{ id: t.id, name: t.name, to: t.latestVersion, trouble }];
  });
  const newer = there.filter((t) => t.latestVersion !== null && (t.latestVersion !== t.version || troubleOf(t) !== null));
  const steps: OrderStep[] = [...newer.map((t) => ({ id: t.id, name: t.name, kind: 'update' as const, to: t.latestVersion! })), ...installSteps(m)];
  if (steps.length === 0 && troubles.length === 0) return null;
  return { id: m.id, name: m.name, to: steps.length === 0 ? null : (m.latestVersion ?? steps[0]!.to), trouble: troubles[0]?.trouble ?? null, troubles, steps };
}

/** Installed modules with a newer version in the list, a missing part, or files that do not run here; those come first. */
export function outdatedTools(tools: readonly Tool[]): Outdated[] {
  return modulesOf(tools.filter((t) => t.status !== 'planned'))
    .flatMap((m) => outdatedOf(m) ?? [])
    .sort(byNeed);
}

export function troubleText({ to, trouble }: Pick<Outdated, 'to' | 'trouble'>): string | null {
  switch (trouble) {
    case 'files':
      return to === null
        ? 'Its files are missing on this server, and there is no version yet that works with this ZTR.'
        : 'Its files are missing on this server. Update it to fetch its files again.';
    case 'stopped':
      return to === null ? 'The update stopped halfway, and there is no version yet that works with this ZTR.' : UPDATE_STOPPED;
    case 'unfit':
      return to === null
        ? 'It does not work with this version of ZTR, and there is no version yet that does.'
        : 'It does not work with this version of ZTR until it is updated.';
    default:
      return null;
  }
}

/** What a module still needs before it works: the AI key of this workspace, or something in Tools & integrations. */
export type Need = 'ai' | 'connect' | 'check' | 'permissions' | 'start';

/** A provider's own message (key, plan, failing check) stays on its card there: here it is only a link. */
export function needOf(t: Pick<Tool, 'state' | 'reason'> & Partial<Pick<Tool, 'connections'>>): Need | null {
  if (t.state === 'needs_key' && t.reason === AI_KEY_REQUIRED) return 'ai';
  if (t.state === 'needs_key' || t.state === 'installed') return 'connect';
  if (t.state === 'paused') {
    if (t.reason === PAUSED_BY_USER || troubleOf(t) !== null) return null;
    if (t.reason === REAPPROVAL_REQUIRED) return 'permissions';
    return t.reason.startsWith(LOAD_FAILED) ? 'start' : 'check';
  }
  return t.connections?.some((c) => c.state === 'failed') ? 'check' : null;
}

/** A tool of a module as it is now: from the list, or what core answered since. */
export type MemberNow = Waiting & Pick<Tool, 'id' | 'name'> & Partial<Pick<Tool, 'connections'>>;

/**
 * What the tools of a module still need. A part nobody uses needs nothing; when none of them is set up, connecting
 * is asked for once, for the module.
 */
export function needsOf(m: Pick<Module, 'id' | 'name'>, members: readonly MemberNow[]): { member: MemberNow; need: Need }[] {
  const out = members.flatMap((t) => {
    const need = isUnusedMember(t, members) ? null : needOf(t);
    return need === null ? [] : [{ member: t, need }];
  });
  return out.length > 1 && out.every((x) => x.need === 'connect') ? [{ member: { ...out[0]!.member, id: m.id, name: m.name }, need: 'connect' }] : out;
}

/** The first sentence of a module's description, or its first part when that says enough. */
export function oneLine(summary: string): string {
  return /^.{35,}?(?=[.:;](\s|$))/.exec(summary)?.[0] ?? summary.replace(/\.$/, '');
}
