import type { UpdateView } from './use-update-state';

export type Update = NonNullable<UpdateView['update']>;

/** For an installation without the updater: run on the server, in the folder of ZTR. */
export const UPGRADE_COMMAND = './ztr upgrade';
/** Prints what a person has to run after an update that stopped halfway. */
const RECOVER_COMMAND = './deploy/upgrade.sh';
const LOG_FILE = 'The file deploy/update/private/last-update.log on the server says more.';

const STEPS: Record<NonNullable<Update['step']>, string> = {
  backup: 'making a backup',
  download: 'downloading the new version',
  migrate: 'updating the database',
  start: 'starting the new version',
  check: 'checking that it works',
};
const ORDER = Object.keys(STEPS);

/** What an update that waits or runs is doing now. */
export function progressText(u: Update): string {
  const to = u.to ? `ZTR ${u.to}` : 'the new version';
  if (u.state === 'requested') return `Waiting for the updater on the server to start with ${to}.`;
  if (u.step === null) return `Installing ${to}.`;
  return `Installing ${to}. Step ${ORDER.indexOf(u.step) + 1} of ${ORDER.length}: ${STEPS[u.step]}.`;
}

/** `a` is a newer version than `b` (both like 1.2.3). */
export function isNewer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number)) as [number[], number[]];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

/** How the last update ended, or null when it is still under way or no longer says anything about the version that runs. */
export function endOf(s: { version: string; update: UpdateView['update']; watched?: boolean }): Update | null {
  const u = s.update;
  if (!u || u.state === 'requested' || u.state === 'running') return null;
  if (u.state === 'done') return s.watched === true || u.to === s.version ? u : null;
  // Somebody has installed that version since, or a later one.
  return u.to === null || isNewer(u.to, s.version) ? u : null;
}

const NOTHING_CHANGED = 'Nothing was changed.';
const FAILED: Record<string, string> = {
  bad_request: `The updater could not read the request. ${NOTHING_CHANGED} Try again.`,
  not_newer: `The server already has this version or a newer one. ${NOTHING_CHANGED} Look for new versions again.`,
  unknown_version: `The updater did not find this version among the releases. ${NOTHING_CHANGED} Try again later.`,
  other_repository: `This copy of ZTR comes from another place than the new version, so the updater left it alone. ${NOTHING_CHANGED} Update it on the server, the way it was installed.`,
  no_connection: `The server could not reach the list of releases. ${NOTHING_CHANGED} Check its internet connection, then try again.`,
  changed_files: `Files of ZTR were changed on the server, so the updater left them alone. ${NOTHING_CHANGED} Undo those changes, then try again.`,
  busy: `Another update was already running on the server. ${NOTHING_CHANGED} Wait until it is finished, then try again.`,
  refused: `The update did not start, for example because the disk is too full. ${NOTHING_CHANGED} ${LOG_FILE}`,
  interrupted: `The update was cut off before it began. ${NOTHING_CHANGED} Try again.`,
  not_picked_up: `The updater on the server did not take the request. ${NOTHING_CHANGED} Try again. If it happens again, run this on the server, in the folder where ZTR is installed:`,
  needs_person:
    'The update stopped halfway and could not go back by itself, so ZTR may not work as it should. Run this on the server, in the folder where ZTR is installed. It prints what to do next:',
};

export interface Failure {
  title: string;
  text: string;
  /** A command to run on the server, when that is what to do. */
  command?: string;
}

/** Why an update did not work and what to do. */
export function failureText(u: Update): Failure {
  const version = u.to ? `ZTR ${u.to}` : 'The new version';
  if (u.state === 'went_back') {
    const why =
      u.reason === 'interrupted' ? 'The update was cut off, for example because the server restarted.' : 'The new version did not work on this server.';
    return { title: `${version} was not installed`, text: `${why} ZTR went back to ${u.from ?? 'the old version'}. You can try again. ${LOG_FILE}` };
  }
  const command = u.reason === 'needs_person' ? RECOVER_COMMAND : u.reason === 'not_picked_up' ? UPGRADE_COMMAND : undefined;
  return {
    title: u.reason === 'needs_person' ? 'The update needs you' : `${version} was not installed`,
    text: (u.reason && Object.hasOwn(FAILED, u.reason) ? FAILED[u.reason] : undefined) ?? `The update did not work. ${LOG_FILE}`,
    ...(command ? { command } : {}),
  };
}
