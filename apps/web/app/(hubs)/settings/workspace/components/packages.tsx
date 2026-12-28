'use client';

import { useMemo, useRef } from 'react';
import Link from 'next/link';
import { PanelError } from '@/components/renderer/format';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { can } from '@/lib/ztr/permissions';
import { useAction } from '@/lib/ztr/query';
import { useSession } from '@/providers/auth-provider';
import { PackageCard } from './package-card';
import { byNeed, isInstalled, membersOf, modulesOf, outdatedTools, type Module, type Outdated } from './package-state';
import { ToolListDate as ListDate } from './tool-list-date';
import { isOpen, settled, summary, usePackageJobs, type Job, type Order } from './use-package-jobs';

/**
 * The modules of this server: those with an update and "Update all", then all of them, the installed ones
 * first. The connections and keys of a module are in Tools & integrations; a card links there. `paused`:
 * ZTR itself is being updated.
 */
export function Packages({ paused }: { paused: boolean }) {
  const { role } = useSession();
  const list = useAction('tools.list', {}, { enabled: !paused });
  const { jobs, start } = usePackageJobs();
  const progress = useRef<HTMLParagraphElement | null>(null);
  const mayManage = can(role, 'modules:manage');

  // What is built into ZTR has no package, and a planned module has nothing to install.
  const listed = useMemo(() => (list.data?.modules ?? []).filter((t) => t.source === 'registry' && t.status !== 'planned'), [list.data]);
  // From here on one entry per module: VoyCiv is part of Cold Email and has no card of its own.
  const tools = useMemo(() => modulesOf(listed), [listed]);
  const outdated = useMemo(() => new Map(outdatedTools(listed).map((o) => [o.id, o])), [listed]);

  /**
   * What happened to a module on this visit; an update that is done says nothing about a still newer version.
   * How the module was then (`now`) counts only until the list has been read after it.
   */
  const jobOf = (tool: Module): Job | undefined => {
    const { id } = tool;
    const job = jobs[id] && settled(jobs[id], tool, outdated.has(id));
    if (job?.state !== 'done') return job;
    const next = outdated.get(id);
    if (next && next.to !== job.to) return undefined;
    const known = job.now !== undefined && list.dataUpdatedAt >= job.now.at && membersOf(tool).every((t) => t.version !== null || !job.now?.of[t.id]);
    // The list was read after the job, and a part is still to be updated: that is a new update.
    if (known && next && tool.parts.length > 0) return undefined;
    return known ? { ...job, now: undefined } : job;
  };

  // An updated module stays among the updates with its result, in its place, until the page is left.
  const updates = tools
    .flatMap((t): { tool: Module; sort: Pick<Outdated, 'trouble' | 'name'> }[] => {
      const job = jobOf(t);
      const sort = job?.kind === 'update' ? job : outdated.get(t.id);
      return sort ? [{ tool: t, sort }] : [];
    })
    .sort((a, b) => byNeed(a.sort, b.sort))
    .map((x) => x.tool);
  // One that was installed on this visit stays where the person pressed the button.
  const isFirst = (t: Module) => isInstalled(t) && jobs[t.id]?.kind !== 'install';
  const all = [...tools].sort((a, b) => Number(isFirst(b)) - Number(isFirst(a)) || a.name.localeCompare(b.name));

  const open = updates.flatMap((t): Order[] => {
    const o = outdated.get(t.id);
    const job = jobOf(t);
    return o && o.to !== null && (!job || job.state === 'failed') ? [{ id: o.id, name: o.name, kind: 'update', to: o.to, trouble: o.trouble, steps: o.steps }] : [];
  });
  const results = Object.values(jobs).map((job) => {
    const tool = tools.find((t) => t.id === job.id);
    return tool ? settled(job, tool, outdated.has(job.id)) : job;
  });
  const updating = updates.some((t) => isOpen(jobs[t.id]));

  if (paused) return null;

  const cards = (of: readonly Module[], label: string) => (
    <ul aria-label={label} className="grid gap-3 sm:grid-cols-2">
      {of.map((t) => (
        <PackageCard key={t.id} tool={t} outdated={outdated.get(t.id)} job={jobOf(t)} mayManage={mayManage} onStart={(o) => void start([o])} />
      ))}
    </ul>
  );

  return (
    <section className="flex min-w-0 flex-col gap-4 border-t border-border pt-5 text-sm" aria-label="Modules" data-testid="modules">
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4">
          <h3 className="text-base font-semibold text-mono">Modules</h3>
          {/* Always on the page, so that each change is read out. */}
          <p ref={progress} tabIndex={-1} role="status" aria-label="Progress of modules" className="text-secondary-foreground outline-none">
            {summary(results)}
          </p>
        </div>
        <p className="text-secondary-foreground">
          Each module teaches ZTR one more job. Its keys and accounts are in{' '}
          <Link href="/settings/tools" className="text-primary-accent hover:underline">
            Tools &amp; integrations
          </Link>
          .
        </p>
        {list.data?.severalWorkspaces ? (
          <p className="text-secondary-foreground">
            All workspaces on this server run the same version of a module. An update here is an update for all of them.
          </p>
        ) : null}
        {role !== null && !mayManage ? (
          <p className="text-secondary-foreground">The workspace owner or an admin can install and update modules.</p>
        ) : null}
        <ListDate list={list.data?.list} />
      </div>

      {list.error && !list.data ? <PanelError error={list.error} title="Couldn't load the modules" /> : null}
      {list.isPending ? (
        <div className="grid gap-3 sm:grid-cols-2" data-testid="packages-loading">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-28 w-full rounded-xl" />
          ))}
        </div>
      ) : null}

      {updates.length > 0 ? (
        <>
          <div className="flex min-h-7 items-center justify-between gap-3">
            <h4 className="font-medium text-mono">Updates</h4>
            {mayManage && (open.length > 0 || updating) ? (
              <Button
                variant="primary"
                size="sm"
                disabled={open.length === 0}
                onClick={() => {
                  progress.current?.focus({ preventScroll: true });
                  void start(open);
                }}
              >
                {open.length > 0 ? 'Update all' : 'Updating…'}
              </Button>
            ) : null}
          </div>
          {cards(updates, 'Updates')}
          <Separator />
        </>
      ) : null}

      {all.length > 0 ? (
        <>
          <h4 className="font-medium text-mono">All modules</h4>
          {cards(all, 'All modules')}
        </>
      ) : null}
    </section>
  );
}
