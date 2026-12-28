import type { ActionMap } from '@ztr/client';

type ToolList = ActionMap['tools.list']['output']['list'];

/** The day in words, the same for every reader: core's date is a moment in UTC. */
function day(date: string): string {
  return new Date(date).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/**
 * From when the list of modules is, and whether it is old. New versions of modules are only known from that
 * list, so this stays on the page when nothing is to update. Nothing for a core that does not send the
 * list, or a list without a date.
 */
export function ToolListDate({ list }: { list: ToolList | undefined }) {
  if (!list?.date) return null;
  return (
    <p className="text-sm text-muted-foreground" data-testid="tool-list-date">
      List of modules from {day(list.date)}.{' '}
      {list.source === 'live' ? 'It is newer than the one that came with this version of ZTR.' : 'This is the list ZTR is set up with.'}
      {list.old ? ' This list is older than six months.' : ''}
    </p>
  );
}
