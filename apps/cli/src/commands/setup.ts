import { setTimeout as delay } from 'node:timers/promises';
import { PLAN_WORDS, stepWords } from '@ztr/core';
import { createClient } from '@ztr/client';
import { ZtrError } from '@ztr/sdk';
import { readTerminalKey, saveTerminalKey } from '../config.js';
import { wrap, type Screen, type Waited } from '../screen.js';
import { connectScreen } from './connect.js';
import type { NextView } from './next.js';

export interface SetupDeps {
  /** Where this process reaches core. */
  url: string;
  /** The address people and assistants use. */
  publicUrl: string;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  screen: Screen;
  /** A new setup link, or null when somebody has claimed the instance meanwhile. */
  makeLink(): Promise<{ url: string } | null>;
  sleep?(ms: number, signal: AbortSignal): Promise<unknown>;
  now?(): number;
}

/** Ctrl-C, as a shell reports it. */
export const EXIT_STOPPED = 130;
/** How long a step waits for the person. A closed window can leave this process behind in the container. */
const WAIT_MS = 60 * 60_000;
const POLL_MS = 3000;

/** Thrown where the person pressed Ctrl-C; `setupCommand` says goodbye. */
class Stopped extends Error {}

function finished<T>(w: Waited<T>): T | null {
  if (w === 'stopped') throw new Stopped();
  return w === 'skipped' ? null : w.done;
}

interface Answer {
  /** 0 when core did not answer. */
  status: number;
  body: Record<string, unknown>;
  retryAfterMs: number;
}

/**
 * `ztr setup`: the guided setup in a terminal. It waits until the owner has chosen a password, gets a
 * narrow key through pairing (core/auth/pairing.ts), asks three questions that Enter skips, and ends with
 * how to connect an assistant. Nothing is lost when it is stopped: every part it finds done already is
 * passed over the next time.
 */
export async function setupCommand(args: { linkShown: boolean }, deps: SetupDeps): Promise<number> {
  const { screen } = deps;
  const base = deps.url.replace(/\/+$/, '');
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }));
  const para = (...parts: string[]) => screen.say(`\n${parts.join('\n')}`);

  async function call(path: string, body?: unknown): Promise<Answer> {
    try {
      const res = await deps.fetch(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      });
      const retry = Number(res.headers.get('retry-after'));
      return {
        status: res.status,
        body: ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown>,
        retryAfterMs: retry > 0 ? retry * 1000 : 0,
      };
    } catch {
      return { status: 0, body: {}, retryAfterMs: 0 };
    }
  }
  const claimed = async (): Promise<boolean | null> => {
    const r = await call('/api/v1/system/status');
    return r.status === 200 ? r.body.initialized === true : null;
  };

  /** True once ZTR has an owner; false when nobody opened the link in time. */
  async function waitForOwner(): Promise<boolean> {
    if (!args.linkShown) {
      const link = await deps.makeLink();
      if (link === null) return true;
      para('Open this link in your browser and choose your password. It works once:', '', link.url);
    }
    para('Waiting until you have chosen your password. Ctrl-C stops.');
    const until = now() + WAIT_MS;
    return (
      finished(
        await screen.wait(async (signal) => {
          while (now() < until) {
            if (await claimed()) return true;
            await sleep(POLL_MS, signal);
          }
          return false;
        }),
      ) === true
    );
  }

  /** Asks with this code until somebody answers it, it runs out, or an hour has passed. */
  async function collect(secret: string, pollMs: number, until: number, signal: AbortSignal): Promise<Answer['body']> {
    while (now() < until) {
      await sleep(pollMs, signal);
      const r = await call('/api/v1/pairing/collect', { secret });
      if (r.status === 200 && r.body.status !== 'waiting') return r.body;
      if (r.status === 403) return { status: 'not_owner' };
      if (r.status === 429) await sleep(r.retryAfterMs || 10_000, signal);
      // Anything else (core restarts, a proxy hiccup): ask again.
    }
    return { status: 'timeout' };
  }

  /** The terminal's key, or null when the person skipped it or said no. */
  async function pair(): Promise<string | null> {
    const until = now() + WAIT_MS;
    para(
      wrap('I can note down what you made, who it is for and which problem it solves, so that your assistant knows it already. For that, allow this window. It cannot send a message, spend money or start a campaign.'),
    );
    for (let first = true; ; first = false) {
      const started = await call('/api/v1/pairing/start', {});
      const { code, secret, pairUrl, pollSeconds } = started.body;
      if (started.status !== 201 || typeof code !== 'string' || typeof secret !== 'string' || typeof pairUrl !== 'string') {
        para(wrap('ZTR could not make a code for this window, so I leave this out. Your assistant will ask you instead.'));
        return null;
      }
      if (first) para('Open this page, type the code and press Allow:', '', `  Page:  ${pairUrl}`, `  Code:  ${code}`, '', 'Waiting for you. Enter skips this, Ctrl-C stops.');
      else para('That code no longer works. Here is a new one for the same page:', '', `  Page:  ${pairUrl}`, `  Code:  ${code}`);
      const answer = finished(
        await screen.wait((signal) => collect(secret, typeof pollSeconds === 'number' ? pollSeconds * 1000 : POLL_MS, until, signal), { canSkip: true }),
      );
      switch (answer?.status) {
        case 'allowed': {
          const key = String(answer.key);
          await saveTerminalKey(deps.env, key).catch(() => {
            para(wrap('This window is allowed, but I could not save that. The next time it asks you again.'));
          });
          return key;
        }
        case 'expired':
          continue;
        case 'denied':
          para('You said no, so I ask nothing here. Your assistant will ask you instead.');
          return null;
        case 'not_owner':
          para('Only the owner of this ZTR can allow this window, so I leave this out.');
          return null;
        default:
          para('Left out. Your assistant will ask you instead.');
          return null;
      }
    }
  }

  const nextFor = (key: string) => createClient({ baseUrl: base, apiKey: key, fetch: deps.fetch }).runDynamic('system.next', {}) as Promise<NextView>;

  /** The key saved by an earlier run, if ZTR still takes it. The owner can remove it in Settings. */
  async function savedKey(): Promise<string | null> {
    const key = await readTerminalKey(deps.env);
    if (key === null) return null;
    try {
      await nextFor(key);
      return key;
    } catch (err) {
      // Only a clear no needs a new one; otherwise the questions below say what is wrong.
      return err instanceof ZtrError && (err.code === 'unauthenticated' || err.code === 'forbidden') ? null : key;
    }
  }

  async function threeQuestions(key: string): Promise<void> {
    try {
      // Without a plan, or with this line done, the product is described: saving again would replace that text.
      const { plan } = await nextFor(key);
      if (!plan || plan.some((p) => p.text === PLAN_WORDS.product && p.state === 'done')) {
        para('ZTR knows already what you made. To change it, tell your assistant.');
        return;
      }
    } catch {
      para('ZTR did not answer, so I leave the questions out. Your assistant will ask you.');
      return;
    }
    para(wrap(stepWords('describe_product').plain), '');
    const ask = async (question: string) => {
      const answer = await screen.ask(question);
      if (answer === null) throw new Stopped();
      return answer;
    };
    const what = await ask('What did you make? One sentence is enough.');
    const whoFor = what === '' ? '' : await ask('Who do you think would pay for it? A guess is fine.');
    const problem = whoFor === '' ? '' : await ask('Which problem does it solve for them?');
    if (problem === '') {
      // Never a filler for a missing answer: the offer goes, as fact, into the prompts that write to customers.
      para(what === '' ? 'Skipped. Your assistant will ask you.' : wrap('I save this only with all three answers, so nothing is saved. Your assistant will ask you.'));
      return;
    }
    try {
      await createClient({ baseUrl: base, apiKey: key, fetch: deps.fetch }).runDynamic('offer.save', { what, whoFor, problem });
      para('Saved. You can change it at any time with your assistant.');
    } catch {
      para('That could not be saved. Your assistant will ask you again.');
    }
  }

  try {
    const owner = await claimed();
    if (owner === null) {
      screen.say('ZTR does not answer. Wait a minute, then run: ./ztr setup');
      return 1;
    }
    if (!owner && !(await waitForOwner())) {
      para('I stop waiting now. Once you have chosen your password, run: ./ztr setup');
      return 1;
    }
    const known = await savedKey();
    if (known !== null) para('This window is allowed already.');
    const key = known ?? (await pair());
    if (key !== null) await threeQuestions(key);
    para(connectScreen(deps.publicUrl));
    return 0;
  } catch (err) {
    if (!(err instanceof Stopped)) throw err;
    para('Stopped. What you did so far is kept. To go on, run: ./ztr setup');
    return EXIT_STOPPED;
  }
}
