'use client';

import { useEffect, useMemo, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Wrench, X } from 'pulsoicon-react';
import { Button } from '@/components/ui/button';
import { Tour, useTour, type TourStep } from '@/components/ui/product-tour';
import { useAction } from '@/lib/ztr/query';
import { dismissedKeys, saveDismissed, setupNotes, setupProblems, setupSteps } from '@/lib/ztr/setup-problems';
import { ConnectInline } from './connect-inline';

/**
 * A missing key (or a soft note's provider): the tool's provider cards in a dialog, opened from the
 * helper (outside the tour layer). The person stays on the page they are on.
 */
function KeyDialog({ toolId, name, providerId, onClose }: { toolId: string; name: string; providerId?: string | undefined; onClose: () => void }) {
  return (
    <ConnectInline
      toolId={toolId}
      toolName={name}
      provider={name}
      providerId={providerId}
      trigger={false}
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      onConnected={onClose}
    />
  );
}

/**
 * "Finish setup (n)": shown only while at least one installed tool is not working because something
 * is missing (a key, the AI key, a setting, a check). It never suggests installing a tool. The pill
 * starts a tour with one step per thing to fix. Each step takes the person to the place where it is
 * fixed (the tour changes page when that place is not visible where they are) and puts the light on
 * it; they fix it right there, or with the step's button for a key. After a key is saved the tour
 * goes on with what is left. Hiding it lasts for this browser session and only for the problems
 * seen then: a new problem brings it back.
 */
export function SetupHelper() {
  const tools = useAction('tools.list', {});
  const tour = useTour();
  const router = useRouter();
  const pathname = usePathname();
  const [dismissed, setDismissed] = useState<string[] | null>(null);
  const [connectFor, setConnectFor] = useState<{ toolId: string; name: string; providerId?: string } | null>(null);

  useEffect(() => setDismissed(dismissedKeys()), []);

  // Read from each tool's connections: one working connection makes a tool fine; a failed second
  // one is a soft note at the end of the tour, never counted and never a reason to show the pill.
  const problems = useMemo(() => setupProblems(tools.data?.modules ?? []), [tools.data]);
  const notes = useMemo(() => setupNotes(tools.data?.modules ?? []), [tools.data]);
  const plan = useMemo(() => setupSteps(problems, notes), [problems, notes]);
  const count = plan.filter((s) => !s.note).length;
  const fresh = dismissed !== null && problems.some((p) => !dismissed.includes(p.key));

  // Fixing a step shortens the list: stay inside it, and end the tour with the last problem.
  const { open, index, setOpen, setIndex } = tour;
  useEffect(() => {
    if (!open) return;
    if (plan.length === 0) setOpen(false);
    else if (index > plan.length - 1) setIndex(plan.length - 1);
  }, [open, index, plan.length, setOpen, setIndex]);

  const dismiss = () => {
    const keys = Array.from(new Set([...(dismissed ?? []), ...problems.map((p) => p.key)]));
    saveDismissed(keys);
    setDismissed(keys);
    tour.setOpen(false);
  };

  const steps: TourStep[] = plan.map((s) => ({
    target: s.target,
    href: s.href,
    title: s.title,
    content: s.body,
    ...(s.problem.kind === 'key' || s.note
      ? {
          action: (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                tour.setOpen(false);
                setConnectFor({ toolId: s.problem.toolId, name: s.problem.name, ...(s.note ? { providerId: s.note.providerId } : {}) });
              }}
            >
              {s.note ? `Fix ${s.note.providerName}` : 'Add the key'}
            </Button>
          ),
        }
      : {}),
  }));

  const keyDialog = connectFor ? (
    <KeyDialog
      key={`${connectFor.toolId}:${connectFor.providerId ?? ''}`}
      toolId={connectFor.toolId}
      name={connectFor.name}
      providerId={connectFor.providerId}
      onClose={() => {
        setConnectFor(null);
        // Back to the tour, at the same place: the next thing to fix when this one is done.
        tour.setOpen(true);
      }}
    />
  ) : null;
  if (problems.length === 0 || !fresh) return keyDialog;

  return (
    <>
      <div className="flex items-center gap-1" data-testid="setup-helper">
        <button
          type="button"
          onClick={tour.start}
          className="inline-flex h-10 lg:h-8 items-center gap-1.5 rounded-full border border-primary-alpha bg-primary-soft px-3 text-xs font-medium text-primary-accent transition-colors hover:border-primary-accent"
        >
          <Wrench className="size-3.5" />
          {`Finish setup (${count})`}
        </button>
        <button
          type="button"
          onClick={dismiss}
          aria-label="Hide the setup helper for now"
          className="inline-flex size-10 lg:size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="size-3.5" animated={false} />
        </button>
      </div>
      <Tour
        steps={steps}
        open={tour.open}
        onOpenChange={tour.setOpen}
        index={tour.index}
        onIndexChange={tour.setIndex}
        label="Finish setup"
        pathname={pathname}
        onNavigate={(href) => router.push(href)}
      />
      {keyDialog}
    </>
  );
}
