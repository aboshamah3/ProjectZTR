'use client';

import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { CopyButton } from '@/app/connect/copy-button';
import { PanelError } from '@/components/renderer/format';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { useRunAction } from '@/lib/ztr/query';
import { errorText, formatDate, newKey } from '../../components/util';
import { Packages } from './packages';
import { UPGRADE_COMMAND, endOf, failureText, progressText, type Failure, type Update } from './update-text';
import { isBusy, useUpdateState, type UpdateState } from './use-update-state';

function Command({ command }: { command: string }) {
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
      <code className="min-w-0 break-all rounded bg-muted px-2 py-1 font-mono text-sm" data-testid="update-command">
        {command}
      </code>
      <div>
        <CopyButton text={command} label="Copy command" />
      </div>
    </div>
  );
}

/** What the last check found, in one or two short sentences. */
function CheckResult({ s }: { s: UpdateState }) {
  if (s.state === 'available' && s.latest) {
    return (
      <p>
        <span className="font-medium text-mono">ZTR {s.latest.version} is available.</span>
        {s.canManage ? '' : ' Your workspace owner can install it.'}
      </p>
    );
  }
  const text = {
    not_set_up: 'This installation does not know where new versions come from, so it cannot look for them.',
    not_checked: 'ZTR has not looked for a new version yet.',
    check_failed: `The last look for a new version did not work.${s.dailyCheck ? ' ZTR tries again within a day.' : ''}`,
    up_to_date: 'ZTR is up to date.',
    available: 'A new version is available.',
  }[s.state];
  return <p>{text}</p>;
}

/** The state in words. It sits in a live region, so a screen reader hears each change. */
function StatusText({ s, end, failure }: { s: UpdateState; end: Update | null; failure: Failure | null }) {
  if (isBusy(s) && s.update) {
    const text = s.awayLong
      ? 'ZTR has not answered for more than ten minutes. This page keeps asking. The file deploy/update/private/last-update.log on the server says what happened.'
      : s.awaySince !== null
        ? 'ZTR is restarting. This page waits and goes on by itself.'
        : progressText(s.update);
    return <p data-testid="update-progress">{text}</p>;
  }
  return (
    <>
      {end?.state === 'done' ? (
        <p data-testid="update-done">
          {s.watched
            ? `Done. ZTR ${end.to ?? s.version} is installed. Reload the page to use it.`
            : `ZTR ${end.to ?? s.version} was installed${end.finishedAt ? ` on ${formatDate(end.finishedAt)}` : ''}.`}
        </p>
      ) : null}
      <CheckResult s={s} />
      {!s.dailyCheck && s.state !== 'not_set_up' ? <p>The daily look for new versions is switched off.</p> : null}
      {/* Last, because its command comes right after this region. */}
      {failure ? (
        <div className="flex flex-col gap-1 rounded-lg border border-border p-3" data-testid="update-failed">
          <p className="font-medium text-destructive">{failure.title}</p>
          <p>{s.canManage ? failure.text : 'Your workspace owner can see why, and what to do.'}</p>
        </div>
      ) : null}
    </>
  );
}

function InstallButton({ version, onInstall, pending }: { version: string; onInstall: () => void; pending: boolean }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="primary" disabled={pending}>
          {pending ? 'Asking the updater…' : `Install ${version}`}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Install ZTR {version}?</AlertDialogTitle>
          <AlertDialogDescription>
            A backup is made first. ZTR is then away for a few minutes, for everyone who uses it. Campaigns wait and go on afterwards. If the
            new version does not start, the old one comes back.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Not now</AlertDialogCancel>
          <AlertDialogAction onClick={onInstall}>Install</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * ZTR itself: the version that runs, the newest one with what is new, and for the
 * owner the Install button. Core decides who may do what (`canManage`); the button only leaves a request
 * for the updater on the server.
 */
function ZtrUpdate({ state }: { state: ReturnType<typeof useUpdateState> }) {
  const check = useRunAction('system.update.check');
  const settings = useRunAction('system.update.settings');
  const install = useRunAction('system.update.install');
  const status = useRef<HTMLDivElement | null>(null);
  const [asked, setAsked] = useState(false);
  const s = state.data;
  const busy = isBusy(s);

  // The Install button goes away when the update begins: keep the keyboard and the screen reader here.
  useEffect(() => {
    if (!asked || !busy) return;
    status.current?.focus();
    setAsked(false);
  }, [asked, busy]);

  const onError = (e: unknown) => {
    toast.error(errorText(e));
    // The refusal may mean that the page is behind (a newer version, another update): ask again.
    void state.refetch();
  };

  if (!s) {
    return state.error ? (
      <PanelError error={state.error} title="Couldn't load the state of updates" />
    ) : (
      <Skeleton className="h-16 w-full" data-testid="updates-loading" />
    );
  }

  const end = endOf(s);
  const failure = end && end.state !== 'done' ? failureText(end) : null;
  const halfway = end?.reason === 'needs_person';
  const offer = !busy && s.state === 'available' ? s.latest : null;

  return (
    <div className="flex min-w-0 flex-col gap-5" data-testid="updates">
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
        <dt className="text-muted-foreground">This version</dt>
        <dd data-testid="this-version">{s.version}</dd>
        {s.latest ? (
          <>
            <dt className="text-muted-foreground">New version</dt>
            <dd data-testid="new-version">
              {s.latest.version}
              {s.latest.publishedAt ? ` (${new Date(s.latest.publishedAt).toLocaleDateString()})` : ''}
            </dd>
          </>
        ) : null}
        {s.lastCheckedAt ? (
          <>
            <dt className="text-muted-foreground">Last looked</dt>
            <dd>{formatDate(s.lastCheckedAt)}</dd>
          </>
        ) : null}
      </dl>

      <div
        ref={status}
        tabIndex={-1}
        role="status"
        aria-label="State of updates"
        className="flex flex-col gap-2 text-sm text-secondary-foreground outline-none"
      >
        <StatusText s={s} end={end} failure={failure} />
      </div>

      {!busy && s.canManage && failure?.command ? <Command command={failure.command} /> : null}
      {end?.state === 'done' && s.watched ? (
        <div>
          <Button variant="primary" onClick={() => window.location.reload()}>
            Reload the page
          </Button>
        </div>
      ) : null}

      {offer ? (
        <section className="flex min-w-0 flex-col gap-2" aria-label={`What is new in ${offer.version}`}>
          <h3 className="text-sm font-medium text-mono">What is new</h3>
          {/* Text from outside: always plain text, so nothing in it is a link or markup. */}
          <p className="whitespace-pre-wrap text-sm text-secondary-foreground [overflow-wrap:anywhere]" data-testid="update-notes">
            {offer.notes === '' ? 'This version came without a description.' : offer.notes}
          </p>
        </section>
      ) : null}

      {offer && s.canManage && !halfway && !s.updaterInstalled ? (
        <div className="flex flex-col gap-2 text-sm text-secondary-foreground">
          <p>To install it, run this on the server, in the folder where ZTR is installed:</p>
          <Command command={UPGRADE_COMMAND} />
        </div>
      ) : null}

      {!busy && s.canManage && s.state !== 'not_set_up' ? (
        <div className="flex flex-wrap items-center gap-3">
          {offer && s.updaterInstalled && !halfway ? (
            <InstallButton
              version={offer.version}
              pending={install.isPending}
              onInstall={() => {
                setAsked(true);
                install.mutate(
                  { input: { version: offer.version }, idempotencyKey: newKey() },
                  {
                    onError: (e) => {
                      setAsked(false);
                      onError(e);
                    },
                  },
                );
              }}
            />
          ) : null}
          <Button
            variant="outline"
            disabled={check.isPending || install.isPending}
            onClick={() => check.mutate({ input: {}, idempotencyKey: newKey() }, { onError })}
          >
            {check.isPending ? 'Looking…' : 'Look for a new version now'}
          </Button>
        </div>
      ) : null}

      {s.canManage && s.state !== 'not_set_up' ? (
        <div className="flex items-center gap-3">
          <Switch
            id="daily-check"
            checked={settings.isPending ? settings.variables.input.dailyCheck : s.dailyCheck}
            disabled={busy || settings.isPending}
            onCheckedChange={(dailyCheck) => settings.mutate({ input: { dailyCheck }, idempotencyKey: newKey() }, { onError })}
          />
          <Label htmlFor="daily-check">Look for new versions once a day</Label>
        </div>
      ) : null}
    </div>
  );
}

/** Settings → Workspace → Updates and modules: ZTR itself on top, then its modules. */
export function Updates() {
  const state = useUpdateState();
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <ZtrUpdate state={state} />
      {/* Before the first answer ZTR may be in the middle of its own update. */}
      <Packages paused={state.isPending || isBusy(state.data)} />
    </div>
  );
}
