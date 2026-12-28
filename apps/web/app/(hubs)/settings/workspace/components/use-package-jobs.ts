'use client';

import { useCallback, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/ztr/api';
import { RESTART_RETRIES, RESTART_RETRY_MS, isRestarting } from '@/lib/ztr/errors';
import { errorText, newKey } from '../../components/util';
import type { OrderStep, Tool, Trouble, Waiting } from './package-state';

/** One module to install or update. */
export interface Order {
  id: string;
  name: string;
  kind: 'install' | 'update';
  /** The version it goes to. */
  to: string;
  /** What was wrong with it before. */
  trouble: Trouble | null;
  /** The calls it takes, one after the other: more than one for a module with parts. */
  steps: readonly OrderStep[];
}

export interface Job extends Order {
  state: 'waiting' | 'working' | 'restarting' | 'done' | 'failed';
  /** Orders given while others run belong to the same round; the summary counts one round. */
  round: number;
  /** Why it failed. */
  error?: string;
  /** How the tools of the module were when the job was done (`at`, in ms), by id; the list knows better once it is read again. */
  now?: { at: number; of: Record<string, Waiting> };
}

type Step = Pick<Job, 'state' | 'error' | 'now'>;

export const isOpen = (j: Pick<Job, 'state'> | undefined): boolean => j?.state === 'waiting' || j?.state === 'working' || j?.state === 'restarting';

/** A retry that has no answer after this long was taken by core: a restarting one refuses at once. */
const TAKEN_MS = 2_000;

const NO_ANSWER = 'ZTR did not answer. Try again.';

/** Core's reason without its "upgrade of <id> to <version> failed". */
const plainWhy = (error: string): string => error.replace(/^upgrade of \S+ to \S+ failed: /, '');

/** Why an install or update failed: a plain sentence, then the reason. */
function failedText(kind: Order['kind'], error: string): string {
  if (error === NO_ANSWER) return error;
  const why = plainWhy(error);
  return `The ${kind} did not work: ${why}${/[.!?]$/.test(why) ? '' : '.'}`;
}

/** An answer can get lost after the work was done: once the list shows the module at that version, it is done. */
export const settled = (job: Job, tool: Pick<Tool, 'version'>, outdated: boolean): Job =>
  job.state === 'failed' && !outdated && tool.version === job.to ? { ...job, state: 'done', error: undefined } : job;

/** Every call of an order, in turn; the first that fails ends it. Doing the order again takes only what is left. */
async function carryOut(order: Order, onState: (state: 'working' | 'restarting') => void): Promise<Step> {
  const of: Record<string, Waiting> = {};
  for (const step of order.steps) {
    const r = await call(step, onState);
    if ('error' in r) return { state: 'failed', error: failedText(order.kind, step.id === order.id || r.error === NO_ANSWER ? r.error : `${step.name}, which is part of it: ${plainWhy(r.error)}`) };
    of[step.id] = r;
    onState('working');
  }
  return { state: 'done', now: { at: Date.now(), of } };
}

/**
 * One install or update, asked again while core restarts: that is safe, because one that already happened
 * changes nothing. `onState` reports what the card waits for in the meantime.
 */
async function call({ id, kind }: OrderStep, onState: (state: 'working' | 'restarting') => void): Promise<Waiting | { error: string }> {
  for (let tries = 0; ; tries++) {
    const taken = tries > 0 ? setTimeout(() => onState('working'), TAKEN_MS) : undefined;
    try {
      const { state, reason, newPermissions }: Waiting = await api.run(kind === 'install' ? 'tools.install' : 'tools.upgrade', { id }, { idempotencyKey: newKey() });
      return { state, reason, newPermissions };
    } catch (e) {
      if (tries < RESTART_RETRIES && isRestarting(e)) {
        clearTimeout(taken);
        onState('restarting');
        await new Promise((r) => setTimeout(r, RESTART_RETRY_MS));
        continue;
      }
      return { error: errorText(e, NO_ANSWER) };
    } finally {
      clearTimeout(taken);
    }
  }
}

/** Installs and updates modules one after the other, in the order they were asked for. */
export function usePackageJobs() {
  const qc = useQueryClient();
  const [jobs, setJobs] = useState<Record<string, Job>>({});
  const queue = useRef<Order[]>([]);
  const running = useRef(false);
  const round = useRef(0);

  const start = useCallback(
    async (orders: readonly Order[]) => {
      if (!running.current) round.current += 1;
      const added = orders.map((o): Job => ({ ...o, state: 'waiting', round: round.current }));
      setJobs((all) => ({ ...all, ...Object.fromEntries(added.map((j) => [j.id, j])) }));
      queue.current.push(...orders);
      if (running.current) return;
      running.current = true;
      const set = (id: string, step: Step) => setJobs((all) => ({ ...all, [id]: { ...all[id]!, ...step } }));
      for (let next = queue.current.shift(); next; next = queue.current.shift()) {
        const { id } = next;
        set(id, { state: 'working' });
        set(id, await carryOut(next, (state) => set(id, { state })));
      }
      running.current = false;
      await qc.invalidateQueries({ queryKey: ['action'] });
    },
    [qc],
  );
  return { jobs, start };
}

const count = (n: number) => `${n} ${n === 1 ? 'module' : 'modules'}`;

/** The last round in words, for the live region. */
export function summary(jobs: readonly Job[]): string {
  const last = Math.max(0, ...jobs.map((j) => j.round));
  const mine = jobs.filter((j) => j.round === last);
  const parts = [
    { list: mine.filter((j) => j.kind === 'install'), doing: 'Installing', did: 'installed' },
    { list: mine.filter((j) => j.kind === 'update'), doing: 'Updating', did: 'updated' },
  ].filter((p) => p.list.length > 0);
  const running = mine.some(isOpen);
  return parts
    .map(({ list, doing, did }) => {
      if (running) return `${doing} modules: ${list.filter((j) => !isOpen(j)).length} of ${list.length} finished.`;
      const failed = list.filter((j) => j.state === 'failed').length;
      return `${count(list.length - failed)} ${did}${failed > 0 ? `, ${failed} not` : ''}.`;
    })
    .join(' ');
}
