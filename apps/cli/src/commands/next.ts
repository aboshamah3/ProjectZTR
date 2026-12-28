import { ZtrError } from '@ztr/sdk';
import { CONNECT_TEXT } from '@ztr/sdk/connect';
import { wrap } from '../screen.js';
import type { ActionClient } from './actions.js';

interface Io {
  out(s: string): void;
  err(s: string): void;
}

/** The fields of `system.next` that a person reads. */
export interface NextView {
  step: { title: string; plain?: string; ask?: string } | null;
  plan?: { text: string; state: 'done' | 'now' | 'later' }[];
  since: { title: string }[];
}

const MARK = { done: '[x]', now: '[>]', later: '[ ]' } as const;

/** What to say when this terminal has no key, or one that no longer works. */
export const NOT_ALLOWED = 'This terminal is not allowed to look into your ZTR yet. Run: ./ztr setup\n';

/** `ztr next`: the next step in words, from the same `system.next` the assistant calls. */
export async function nextCommand(client: ActionClient, io: Io): Promise<number> {
  let next: NextView;
  try {
    next = (await client.runDynamic('system.next', {})) as NextView;
  } catch (err) {
    io.err(err instanceof ZtrError && err.code === 'unauthenticated' ? NOT_ALLOWED : `${err instanceof Error ? err.message : 'unexpected error'}\n`);
    return 1;
  }
  const { step, plan, since } = next;
  if (since.length > 0) io.out(`New since the last time:\n${since.map((s) => `- ${s.title}`).join('\n')}\n\n`);
  if (plan) io.out(`${plan.map((p) => `${MARK[p.state]} ${p.text}`).join('\n')}\n\n`);
  if (!step) {
    io.out('Nothing waits for you right now.\n');
    return 0;
  }
  io.out(`Next: ${step.title}\n`);
  if (step.plain) io.out(`${wrap(step.plain)}\n`);
  io.out(`\n${wrap(`To go on, tell your assistant: "${CONNECT_TEXT.firstWords}"`)}\n`);
  return 0;
}
