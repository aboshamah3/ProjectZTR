'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ZtrError, type ActionMap } from '@ztr/client';
import { api } from '@/lib/ztr/api';
import { actionKey } from '@/lib/ztr/query';

export type UpdateView = ActionMap['system.update.get']['output'];

export interface UpdateState extends UpdateView {
  /** Since when ZTR has not answered during an update; null while it answers. */
  awaySince: number | null;
  /** That is longer than the restart of an update takes. */
  awayLong: boolean;
  /** This page saw the update under way, so its end is news and not history. */
  watched: boolean;
}

/** How often the page asks while an update waits or runs. */
export const POLL_MS = 3_000;
/** Without an answer for this long, more is going on than a restart. */
const LONG_AWAY_MS = 10 * 60_000;
/** An answer that takes longer counts as none, so one request that hangs does not stop the asking. */
const ANSWER_MS = 15_000;

/** An update waits for the updater or runs. */
export function isBusy(s: Pick<UpdateView, 'update'> | undefined): boolean {
  return s?.update?.state === 'requested' || s?.update?.state === 'running';
}

async function ask(): Promise<UpdateView> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ZtrError('unavailable')), ANSWER_MS);
  });
  try {
    return await Promise.race([api.run('system.update.get', {}), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `system.update.get`, shared by the Settings menu and the Updates card. While an update waits or runs it
 * asks again every few seconds. ZTR restarts in the middle of an update, so "no answer" is then part of the
 * plan: the last state stays, with `awaySince`, and nothing shows an error.
 */
export function useUpdateState() {
  const qc = useQueryClient();
  // Under the action's own key, so that every write action refreshes it too.
  const queryKey = [...actionKey('system.update.get'), 'state'];
  return useQuery<UpdateState>({
    queryKey,
    queryFn: async () => {
      const before = qc.getQueryData<UpdateState>(queryKey);
      try {
        const now = await ask();
        return { ...now, awaySince: null, awayLong: false, watched: before?.watched === true || isBusy(now) };
      } catch (e) {
        const code = (e as { code?: unknown } | null)?.code;
        if (!before || !isBusy(before) || code === 'unauthenticated' || code === 'forbidden') throw e;
        const awaySince = before.awaySince ?? Date.now();
        return { ...before, awaySince, awayLong: Date.now() - awaySince > LONG_AWAY_MS };
      }
    },
    refetchInterval: (q) => (q.state.status !== 'error' && isBusy(q.state.data) ? POLL_MS : false),
  });
}
