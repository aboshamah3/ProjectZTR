import { ZtrError, isIncompatible, isUnusedMember } from '@ztr/sdk';
import type { ActionClient } from './actions.js';

interface Io {
  out(s: string): void;
  err(s: string): void;
}

/** The fields of a `tools.list` item this command reads. */
interface ListedTool {
  id: string;
  state: string;
  reason: string;
  version: string | null;
  latestVersion: string | null;
  /** The module this tool is part of; without it, it is a module of its own. */
  partOf?: string | null;
  recommendedProviderId?: string | null;
}

/** A module and the tools that are part of it. A part whose module is not in the list stands for itself. */
interface ListedModule {
  own: ListedTool;
  members: ListedTool[];
}

function modulesOf(tools: ListedTool[]): ListedModule[] {
  const ids = new Set(tools.map((t) => t.id));
  const partOf = (t: ListedTool) => (t.partOf && ids.has(t.partOf) ? t.partOf : null);
  return tools.filter((t) => partOf(t) === null).map((own) => ({ own, members: [own, ...tools.filter((t) => partOf(t) === own.id)] }));
}

/** What an installed module lacks: tools of it that are not there though the list has them. */
const missingOf = (m: ListedModule): ListedTool[] =>
  m.members.some((t) => t.version !== null) ? m.members.filter((t) => t.version === null && t.latestVersion !== null) : [];

function compareSemver(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map((x) => Number.parseInt(x, 10));
  const pb = b.split(/[.+-]/).map((x) => Number.parseInt(x, 10));
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Installed tools whose reason asks for a reinstall (built for another core, or files missing after a restore), or that the registry has a newer version of. */
export function toolsToUpgrade(modules: ListedTool[]): ListedTool[] {
  return modules.filter(
    (m) =>
      m.version !== null &&
      (isIncompatible(m.reason) || (m.latestVersion !== null && compareSemver(m.latestVersion, m.version) > 0)),
  );
}

const describeError = (err: unknown) =>
  err instanceof ZtrError ? err.toBody().error : { code: 'unavailable', message: err instanceof Error ? err.message : 'unexpected error' };

type UpgradedView = { version: string | null; state: string; reason: string; note?: string };

let restartPollMs = 3000;
let restartWaitMs = 120_000;
/** Test seam: how often and how long an upgrade waits for a restarting core. */
export function setRestartWait(pollMs = 3000, totalMs = 120_000): void {
  restartPollMs = pollMs;
  restartWaitMs = totalMs;
}

const unreachable = (err: unknown) => !(err instanceof ZtrError) || err.code === 'unavailable';

/**
 * One `tools.upgrade`. Core restarts itself cleanly when replaced tool versions fill its memory
 * (a bulk upgrade does that), so a call may find it gone for a few seconds: wait until it answers
 * again, then go on. When the upgrade had already been saved before the restart, the second call
 * finds the tool current and returns its view.
 */
async function upgradeOne(client: ActionClient, id: string, io: Io, action: 'tools.upgrade' | 'tools.install' = 'tools.upgrade'): Promise<UpgradedView> {
  try {
    return (await client.runDynamic(action, { id })) as UpgradedView;
  } catch (err) {
    if (!unreachable(err)) throw err;
    io.err(`core is restarting; waiting to go on with ${id}\n`);
    const until = Date.now() + restartWaitMs;
    let last: unknown = err;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, restartPollMs));
      try {
        return (await client.runDynamic(action, { id })) as UpgradedView;
      } catch (again) {
        if (!unreachable(again)) throw again;
        last = again;
      }
    }
    throw last;
  }
}

/**
 * `ztr tools upgrade --all | <id>`: runs `tools.upgrade` (REST) for every installed tool that
 * is `tool_incompatible`, without its files or outdated, or for the one named. A module and its parts
 * are one line of the result (`parts`), and what is missing of it is installed. Prints `{ upgraded, failed }` as JSON.
 * Exit 0 when all succeeded (or nothing needed it), 2 when one waits for an approval, 1 otherwise.
 */
export async function toolsUpgradeCommand(
  client: ActionClient,
  opts: { all: boolean; id?: string | undefined },
  io: Io,
): Promise<number> {
  if (opts.all === (opts.id !== undefined)) {
    io.err('usage: ztr tools upgrade --all | <id>\n');
    return 1;
  }
  let targets: { id: string; members: { id: string; version: string | null; missing?: true }[] }[];
  if (opts.id !== undefined) {
    targets = [{ id: opts.id, members: [{ id: opts.id, version: null }] }];
  } else {
    try {
      const listed = (await client.runDynamic('tools.list', {})) as { modules: ListedTool[] };
      targets = modulesOf(listed.modules)
        .map((m) => ({ id: m.own.id, members: [...toolsToUpgrade(m.members), ...missingOf(m).map((t) => ({ ...t, missing: true as const }))] }))
        .filter((m) => m.members.length > 0);
    } catch (err) {
      io.err(`${JSON.stringify({ error: describeError(err) })}\n`);
      return 1;
    }
  }

  interface Upgraded {
    id: string;
    from: string | null;
    to: string | null;
    state: string;
    reason: string;
  }
  const upgraded: (Partial<Upgraded> & { id: string; parts?: Upgraded[] })[] = [];
  const failed: { id: string; part?: string; error: unknown }[] = [];
  let approvals = 0;
  for (const m of targets) {
    const done: Upgraded[] = [];
    for (const t of m.members) {
      try {
        const view = await upgradeOne(client, t.id, io, t.missing ? 'tools.install' : 'tools.upgrade');
        done.push({ id: t.id, from: t.version, to: view.version, state: view.state, reason: view.reason });
        if (view.note) io.err(`${view.note}\n`);
      } catch (err) {
        const gated = err instanceof ZtrError && err.code === 'approval_required';
        if (gated) approvals++;
        failed.push({ id: m.id, ...(t.id === m.id ? {} : { part: t.id }), error: gated ? { code: 'approval_required', ticket: (err as ZtrError).details ?? {} } : describeError(err) });
      }
    }
    const parts = done.filter((t) => t.id !== m.id);
    if (done.length > 0) upgraded.push({ id: m.id, ...done.find((t) => t.id === m.id), ...(parts.length > 0 ? { parts } : {}) });
  }
  io.out(`${JSON.stringify({ upgraded, failed }, null, 2)}\n`);
  if (targets.length === 0) io.err('nothing to upgrade\n');
  if (approvals > 0) io.err('approval required: ask a human to approve the ticket(s) above\n');
  if (failed.length === 0) return 0;
  return approvals === failed.length ? 2 : 1;
}

const approvalCode = (err: unknown) => err instanceof ZtrError && err.code === 'approval_required';

function failure(err: unknown, io: Io): number {
  if (approvalCode(err)) {
    io.out(`${JSON.stringify((err as ZtrError).details ?? {}, null, 2)}\n`);
    io.err('approval required: ask a human to approve the ticket above\n');
    return 2;
  }
  io.err(`${JSON.stringify({ error: describeError(err) })}\n`);
  return 1;
}

/** One state for a module with parts: the one of what is used, and the name of a part that is meant. */
function stateOf({ own, members }: ListedModule): string {
  const there = members.filter((t) => t.version !== null);
  const used = there.filter((t) => !isUnusedMember(t, there));
  const said = used.find((t) => t.state !== 'active') ?? used[0];
  if (members.length === 1 || !said) return own.state;
  return said.id === own.id || said.state === 'active' ? said.state : `${said.state} (${said.id})`;
}

function versionOf({ own, members }: ListedModule): string {
  const parts = members.slice(1);
  if (members.every((t) => t.version === null)) return '-';
  return [own.version ?? (parts.length > 0 ? 'missing' : '-'), ...parts.map((p) => `${p.id} ${p.version ?? 'missing'}`)].join(' + ');
}

/** `ztr tools list`: a table of every module with its state and recommended provider. A part is named in the line of its module. */
export async function toolsListCommand(client: ActionClient, io: Io): Promise<number> {
  try {
    const listed = (await client.runDynamic('tools.list', {})) as { modules: ListedTool[] };
    const rows = [
      ['ID', 'STATE', 'VERSION', 'RECOMMENDED'],
      ...modulesOf(listed.modules).map((m) => [m.own.id, stateOf(m), versionOf(m), m.own.recommendedProviderId ?? '-']),
    ];
    const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
    for (const r of rows) io.out(`${r.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd()}\n`);
    return 0;
  } catch (err) {
    return failure(err, io);
  }
}

/**
 * `ztr tools install <id> [--provider <pid>]`: `tools.install`, then `tools.configure` with the
 * given provider, or with the tool's `recommendedProviderId` (said out loud) when none is given.
 */
export async function toolsInstallCommand(
  client: ActionClient,
  opts: { id?: string | undefined; provider?: string | undefined },
  io: Io,
): Promise<number> {
  if (!opts.id) {
    io.err('usage: ztr tools install <id> [--provider <pid>]\n');
    return 1;
  }
  // On stderr, so that a script still reads only the result.
  io.err(`Installing ${opts.id}. It may have to be downloaded first, which can take a moment.\n`);
  try {
    const installed = (await client.runDynamic('tools.install', { id: opts.id })) as { recommendedProviderId?: string | null; note?: string };
    if (installed.note) io.err(`${installed.note}\n`);
    let providerId = opts.provider;
    if (providerId === undefined) {
      providerId = installed.recommendedProviderId ?? undefined;
      if (providerId === undefined) {
        io.err(`tool "${opts.id}" names no recommended provider: pass --provider <pid>\n`);
        return 1;
      }
      io.out(`using recommended provider ${providerId}\n`);
    }
    const view = (await client.runDynamic('tools.configure', { id: opts.id, providerId })) as Pick<ConnectionsView, 'state' | 'reason' | 'newPermissions'>;
    io.out(`${opts.id}: ${view.state} (${view.reason})\n`);
    printNewPermissions({ id: opts.id, newPermissions: view.newPermissions ?? null }, io);
    return 0;
  } catch (err) {
    return failure(err, io);
  }
}

/** The fields of a tool view (`tools.status`, `tools.connect`, ...) the connection commands print. */
interface ConnectionsView {
  id: string;
  state: string;
  reason: string;
  providerId: string | null;
  connections?: { providerId: string; state: string; message: string | null; default: boolean }[];
  newPermissions?: string[] | null;
}

function printConnections(view: ConnectionsView, io: Io): void {
  io.out(`${view.id}: ${view.state} (${view.reason})\n`);
  for (const c of view.connections ?? []) {
    io.out(`  ${c.providerId}${c.default ? ' (default)' : ''}: ${c.state}${c.message ? ` - ${c.message}` : ''}\n`);
  }
  printNewPermissions(view, io);
}

/** What an updated tool waits for, and the command that says yes to exactly that. */
function printNewPermissions(view: Pick<ConnectionsView, 'id' | 'newPermissions'>, io: Io): void {
  if (!view.newPermissions) return;
  const names = view.newPermissions.join(', ');
  io.out(`It asks for new permissions${names ? `: ${names}` : ''}.\nTo allow them: ztr tools connect ${view.id} --allow '${names}'\n`);
}

/**
 * `ztr tools connect|disconnect|set-default <id> --provider <pid>`: `tools.connect` (connects the
 * provider next to the others and runs its check; `--default` also makes it the default,
 * `--settings '<json>'` gives its settings, `--allow '<names>'` says yes to the new permissions an updated tool
 * waits for, as the command before printed them), `tools.disconnect` and `tools.set_default`. A key is
 * never taken on the command line: a provider that needs one is connected after the key is saved
 * (web app, or `secrets.request_link`). Prints the tool's state and its connections.
 */
export async function toolsConnectionCommand(
  client: ActionClient,
  sub: 'connect' | 'disconnect' | 'set-default',
  opts: { id?: string | undefined; provider?: string | undefined; settings?: string | undefined; makeDefault?: boolean; allow?: string | undefined },
  io: Io,
): Promise<number> {
  const needsProvider = sub !== 'connect';
  if (!opts.id || (needsProvider && !opts.provider)) {
    io.err(
      sub === 'connect'
        ? 'usage: ztr tools connect <id> [--provider <pid>] [--settings \'<json>\'] [--default] [--allow \'<new permissions>\']\n'
        : `usage: ztr tools ${sub} <id> --provider <pid>\n`,
    );
    return 1;
  }
  if (opts.allow !== undefined && sub !== 'connect') {
    io.err('--allow is only for ztr tools connect\n');
    return 1;
  }
  const allow = opts.allow?.split(',').map((x) => x.trim()).filter((x) => x !== '');
  let settings: unknown;
  if (opts.settings !== undefined) {
    if (sub !== 'connect') {
      io.err('--settings is only for ztr tools connect\n');
      return 1;
    }
    try {
      settings = JSON.parse(opts.settings);
    } catch {
      io.err('--settings must be JSON\n');
      return 1;
    }
  }
  const base = { id: opts.id, ...(opts.provider !== undefined ? { providerId: opts.provider } : {}) };
  const [action, input]: [string, Record<string, unknown>] =
    sub === 'connect'
      ? ['tools.connect', { ...base, ...(settings !== undefined ? { settings } : {}), ...(opts.makeDefault ? { makeDefault: true } : {}), ...(allow ? { allowNewPermissions: allow } : {}) }]
      : [sub === 'disconnect' ? 'tools.disconnect' : 'tools.set_default', base];
  try {
    printConnections((await client.runDynamic(action, input)) as ConnectionsView, io);
    return 0;
  } catch (err) {
    return failure(err, io);
  }
}
