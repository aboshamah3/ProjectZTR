'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { permissionList } from '@/lib/ztr/tool-state';
import { ToolLogo } from '../../tools/components/tool-logo';
import { installSteps, isInstalled, membersOf, needsOf, oneLine, troubleText, type MemberNow, type Module, type Need, type Outdated, type Waiting } from './package-state';
import { isOpen, type Job, type Order } from './use-package-jobs';

/** A link shows as "Connect it" and is read out as "Connect Booking". */
const LINKS: Record<Need | 'open', { shown: string; spoken: (name: string) => string }> = {
  ai: { shown: 'Add the AI key', spoken: (n) => `Add the AI key for ${n}` },
  connect: { shown: 'Connect it', spoken: (n) => `Connect ${n}` },
  check: { shown: 'Check the connection', spoken: (n) => `Check the connection of ${n}` },
  permissions: { shown: 'Open Tools & integrations', spoken: (n) => `Open ${n} in Tools & integrations` },
  start: { shown: 'See why', spoken: (n) => `See why ${n} did not start` },
  open: { shown: 'Open Tools & integrations', spoken: (n) => `Open ${n} in Tools & integrations` },
};

function needText(need: Need | null, now: Waiting | undefined): string {
  if (need === 'permissions') return `It asks for new permissions before it runs again${permissionList(now?.newPermissions)}.`;
  return need === 'start' ? 'ZTR could not start it.' : '';
}
const WORKING = { waiting: 'Waiting…', install: 'Installing…', update: 'Updating…' };

function doneText({ kind, trouble }: Job, ready: boolean): string {
  if (kind === 'update') return trouble === 'files' ? 'Updated. Its files are back.' : 'Updated.';
  return ready ? 'Installed and ready.' : '';
}

/**
 * One module: icon, name, version, one line, and one of Install, Update and Installed. Under it what a
 * person has to know now. Nothing about its provider beyond a link to the connection. A module with parts has
 * one card and one button for all of it; what a part needs is said with its name.
 */
export function PackageCard({ tool, outdated, job, mayManage, onStart }: {
  tool: Module;
  /** Set when it can or must be updated. */
  outdated: Outdated | undefined;
  job: Job | undefined;
  mayManage: boolean;
  onStart: (order: Order) => void;
}) {
  const { id, name } = tool;
  const open = isOpen(job);
  const done = job?.state === 'done';
  const installed = done || isInstalled(tool);
  // `now` is there only while what core answered is newer than the list.
  const members = membersOf(tool).flatMap((t): MemberNow[] => {
    const now = done ? job.now?.of[t.id] : undefined;
    if (now) return [{ id: t.id, name: t.name, ...now }];
    return t.version === null ? [] : [t];
  });
  const needs = installed && !open ? needsOf(tool, members) : [];

  const to = outdated ? outdated.to : isInstalled(tool) ? null : tool.latestVersion;
  const order: Order | null =
    to === null || done ? null : { id, name, kind: isInstalled(tool) ? 'update' : 'install', to, trouble: outdated?.trouble ?? null, steps: outdated?.steps ?? installSteps(tool) };
  const version = done
    ? `Version ${job.to}`
    : tool.version !== null
      ? `Version ${tool.version}${outdated?.to && outdated.to !== tool.version ? `, new: ${outdated.to}` : ''}`
      : tool.latestVersion !== null
        ? `${isInstalled(tool) ? 'New: version' : 'Version'} ${tool.latestVersion}`
        : null;
  /** The parts an update changes or adds: the version above is the one of the module itself. */
  const brings = (outdated?.steps ?? []).filter((x) => x.id !== id).map((x) => `${x.name} ${x.to}`);

  const action = (): ReactNode => {
    if (open && job) {
      const word = job.state === 'waiting' ? WORKING.waiting : WORKING[job.kind];
      return (
        <Button variant="outline" size="sm" disabled aria-label={`${word} ${name}`}>
          {word}
        </Button>
      );
    }
    if (order && mayManage) {
      const word = order.kind === 'install' ? 'Install' : 'Update';
      return (
        <Button
          variant="outline"
          size="sm"
          aria-label={`${word} ${name}`}
          onClick={(e) => {
            // The button goes away when it is done: keep the keyboard and the screen reader on the card.
            e.currentTarget.closest('li')?.focus();
            onStart(order);
          }}
        >
          {word}
        </Button>
      );
    }
    return installed ? <span className="text-xs text-muted-foreground">Installed</span> : null;
  };

  /** What is said about the module as a whole. */
  const head = (() => {
    if (job?.state === 'waiting') return 'It starts when the one before it is finished.';
    if (job?.state === 'restarting') return 'ZTR is restarting. This goes on by itself.';
    if (open) return '';
    if (done) return doneText(job, needs.length === 0 && members.some((m) => m.state === 'active'));
    if (!installed && tool.latestVersion === null) return 'There is no version yet that works with this ZTR.';
    if (installed && tool.version === null) return `${members.map((m) => m.name).join(', ')} is installed. The update brings the rest of ${name}.`;
    return brings.length > 0 ? `The update brings ${brings.join(', ')}.` : '';
  })();
  /** What each tool of it needs, or why it does not run; a part is named. */
  const lines: { key: string; text: string; link: Need | 'open' | null; id: string; name: string }[] = [];
  const troubles = open || done ? [] : (outdated?.troubles ?? []);
  const named = (who: string, text: string) => (who === name ? text : `${who}: ${text}`);
  for (const t of troubles) lines.push({ key: t.id, text: named(t.name, troubleText(t) ?? ''), link: null, id: t.id, name: t.name });
  for (const { member, need } of needs) lines.push({ key: member.id, text: named(member.name, needText(need, member)), link: need, id: member.id, name: member.name });
  if (done && job.kind === 'install' && needs.length === 0) lines.push({ key: 'open', text: '', link: 'open', id, name });
  // One sentence after the other; a second tool of the module starts a line of its own.
  const [first, ...others] = lines;
  const shown = first || head ? [{ ...(first ?? { key: 'head', link: null, id, name }), text: [head, first?.text].filter(Boolean).join(' ') }, ...others] : [];

  return (
    <li
      tabIndex={-1}
      data-testid={`package-${id}`}
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card p-3.5 text-sm outline-none"
    >
      <div className="flex min-w-0 items-center gap-3">
        <ToolLogo name={name} logo={tool.logo} size="card" />
        <div className="min-w-0 flex-1">
          <h5 className="font-medium text-mono [overflow-wrap:anywhere]">{name}</h5>
          {version ? <p className="text-xs text-muted-foreground">{version}</p> : null}
        </div>
        <div className="shrink-0">{action()}</div>
      </div>
      <p className="line-clamp-4 text-muted-foreground" title={tool.summary}>
        {oneLine(tool.summary)}
      </p>
      {job?.state === 'failed' ? <p className="text-destructive [overflow-wrap:anywhere]">{job.error}</p> : null}
      {shown.map((line) => (
        <p key={line.key} className="text-secondary-foreground">
          {line.text} <NeedLink {...line} />
        </p>
      ))}
    </li>
  );
}

function NeedLink({ link, id, name }: { link: Need | 'open' | null; id: string; name: string }) {
  if (link === null) return null;
  const props = { 'aria-label': LINKS[link].spoken(name), className: 'text-primary-accent hover:underline' };
  // Not a Link: the page opens its section on `hashchange`, which only the browser's own jump fires.
  if (link === 'ai') return <a href="#ai" {...props}>{LINKS.ai.shown}</a>;
  return (
    <Link href={`/settings/tools/${encodeURIComponent(id)}`} {...props}>
      {LINKS[link].shown}
    </Link>
  );
}
