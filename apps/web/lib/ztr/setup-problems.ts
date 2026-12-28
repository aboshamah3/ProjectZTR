import type { ActionMap } from '@ztr/client';
import { PAUSED_BY_USER, isIncompatible, isUnusedMember } from '@ztr/sdk';
import { plainReason } from './connections';
import { AI_KEY_REQUIRED, REAPPROVAL_REQUIRED, connectionNotes, effectiveState, type ConnectionNote } from './tool-state';

type ToolItem = ActionMap['tools.list']['output']['modules'][number];

/** What the helper reads of a `tools.list` item: its state, and its connections and providers when sent. */
type ToolLike = Pick<ToolItem, 'id' | 'name' | 'state' | 'reason'> & Partial<Pick<ToolItem, 'connections' | 'providers'>>;

/**
 * What keeps an installed tool from working:
 * - `key`: its provider's API key is missing (the Connect dialog fixes it);
 * - `ai_key`: it runs on the workspace AI key, which is not set (Settings, Workspace);
 * - `setting`: no provider or settings chosen yet (its settings page);
 * - `check`: set up, but the connection was never checked (its settings page);
 * - `failed`: the last check failed (its settings page);
 * - `upgrade`: its installed files need an update (its settings page).
 * A tool paused by a person is not a problem: it is off on purpose.
 */
type SetupProblemKind = 'key' | 'ai_key' | 'setting' | 'check' | 'failed' | 'upgrade';

export interface SetupProblem {
  /** `<toolId>:<kind>`: a new key is a new problem (the helper reappears for it). */
  key: string;
  toolId: string;
  name: string;
  kind: SetupProblemKind;
  /** The core reason (a failed check's message). */
  reason: string;
}

/**
 * The installed tools that are not working yet because something is missing, in `tools.list` order.
 * Read from `connections[]`: a tool with any working connection is not a problem (a failed second
 * connection is a soft note, `setupNotes`), and neither is a part nobody uses of a module that works.
 */
export function setupProblems(modules: readonly ToolLike[]): SetupProblem[] {
  const out: SetupProblem[] = [];
  for (const m of modules) {
    if (effectiveState(m) === 'active' || isUnusedMember(m, modules)) continue;
    let kind: SetupProblemKind | null = null;
    if (m.state === 'needs_key') kind = m.reason === AI_KEY_REQUIRED ? 'ai_key' : 'key';
    else if (m.state === 'installed') kind = m.reason === 'run check' ? 'check' : 'setting';
    else if (m.state === 'paused' && m.reason !== PAUSED_BY_USER) kind = isIncompatible(m.reason) ? 'upgrade' : 'failed';
    if (kind) out.push({ key: `${m.id}:${kind}`, toolId: m.id, name: m.name || m.id, kind, reason: m.reason });
  }
  return out;
}

/** A working tool with one connection that does not work: told softly, never counted as a problem. */
export interface SetupNote extends ConnectionNote {
  /** `<toolId>:<providerId>:note`. */
  key: string;
  name: string;
}

/** The soft notes of every tool, in `tools.list` order (`connectionNotes`). */
export function setupNotes(modules: readonly ToolLike[]): SetupNote[] {
  return modules.flatMap((m) =>
    connectionNotes(m).map((n) => ({ ...n, key: `${m.id}:${n.providerId}:note`, name: m.name || m.id })),
  );
}

/** What a soft note says: the tool still works, one provider of it does not. */
export function noteText(n: SetupNote): { title: string; body: string } {
  const why = plainReason(n.message, n.providerName);
  return {
    title: `${n.providerName} is not working in ${n.name}`,
    body: `${n.name} still works through ${n.workingName}. ${why.title} ${why.todo}`,
  };
}

/** What a step of the helper says about a problem, in plain words. */
export function problemText(p: SetupProblem): { title: string; body: string } {
  switch (p.kind) {
    case 'key':
      return { title: `Connect ${p.name}`, body: `${p.name} is installed but its API key is missing, so it cannot run yet.` };
    case 'ai_key':
      return { title: `${p.name} needs the AI key`, body: `${p.name} runs on the workspace AI key, which is not set yet.` };
    case 'setting':
      return { title: `Finish setting up ${p.name}`, body: `${p.name} is installed but not set up yet. Choose how it runs, here.` };
    case 'check':
      return { title: `Check ${p.name}`, body: `${p.name} is set up, but its connection was not checked yet. Run the check here.` };
    case 'failed':
      if (p.reason === REAPPROVAL_REQUIRED) return { title: `${p.name} asks for new permissions`, body: 'It is paused until you allow them. Connect it again here.' };
      return {
        title: `${p.name} stopped working`,
        body: p.reason ? `The last check failed: ${p.reason}` : 'The last check failed. Check it again here.',
      };
    case 'upgrade':
      return { title: `Update ${p.name}`, body: `${p.name} needs an update for this version. Update it here.` };
  }
}

/** The page anchor (`data-tour`) of a tool, matched with `~=` so one element can carry several. */
export function tourTarget(p: SetupProblem): string {
  return p.kind === 'ai_key' ? '[data-tour~="ai-key"]' : `[data-tour~="tool-${p.toolId}"]`;
}

/**
 * Where a problem is fixed: the page the tour goes to when the tool is not visible where the person
 * is. The AI key: Settings, Workspace, its accordion. Anything else: the tool's row in Settings →
 * Tools & integrations, opened (its key form and checks are there).
 */
export function tourPlace(p: SetupProblem): string {
  if (p.kind === 'ai_key') return '/settings/workspace#ai';
  return `/settings/tools/${encodeURIComponent(p.toolId)}`;
}

/** One step of the helper's tour: a problem, or every tool that waits for the one AI key together, or a soft note. */
export interface SetupStep {
  key: string;
  problem: SetupProblem;
  /** Set on a soft note's step (it comes after every problem and is not counted). */
  note?: SetupNote;
  title: string;
  body: string;
  target: string;
  href: string;
}

/**
 * The tour's steps in problem order; all `ai_key` problems share one step (one key fixes them all).
 * Soft notes follow the problems, one step each, on the tool's own page.
 */
export function setupSteps(problems: readonly SetupProblem[], notes: readonly SetupNote[] = []): SetupStep[] {
  const out: SetupStep[] = [];
  const ai = problems.filter((p) => p.kind === 'ai_key');
  for (const p of problems) {
    if (p.kind === 'ai_key') {
      if (p !== ai[0]) continue;
      const names = ai.map((x) => x.name);
      const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]!;
      out.push({
        key: 'ai_key',
        problem: p,
        title: 'Add an AI provider',
        body: `${list} ${names.length > 1 ? 'run' : 'runs'} on AI. Pick your provider here and paste its key, or connect the assistant you already use, below.`,
        target: tourTarget(p),
        href: tourPlace(p),
      });
      continue;
    }
    const text = problemText(p);
    out.push({ key: p.key, problem: p, title: text.title, body: text.body, target: tourTarget(p), href: tourPlace(p) });
  }
  for (const n of notes) {
    // A note as a `failed` problem of its tool, so it anchors and links like one.
    const problem: SetupProblem = { key: n.key, toolId: n.toolId, name: n.name, kind: 'failed', reason: n.message ?? '' };
    const text = noteText(n);
    out.push({ key: n.key, problem, note: n, title: text.title, body: text.body, target: tourTarget(problem), href: tourPlace(problem) });
  }
  return out;
}

const STORAGE = 'ztr.setup-helper.dismissed';

/** Problem keys dismissed in this browser session. */
export function dismissedKeys(): string[] {
  try {
    const v: unknown = JSON.parse(window.sessionStorage.getItem(STORAGE) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function saveDismissed(keys: readonly string[]): void {
  try {
    window.sessionStorage.setItem(STORAGE, JSON.stringify(keys));
  } catch {
    // Storage off: the helper simply shows again.
  }
}
