import { emitKeypressEvents } from 'node:readline';
import { isCancel, text } from '@clack/prompts';

/** What `Screen.wait` ended with: the work finished, Enter skipped it, or Ctrl-C stopped the command. */
export type Waited<T> = { done: T } | 'skipped' | 'stopped';

/** The terminal as a guided command uses it. Injectable for tests. */
export interface Screen {
  say(text: string): void;
  /** One line typed by the person: '' when they skip it, null when they stop with Ctrl-C. */
  ask(question: string): Promise<string | null>;
  /** Waits for `work`, whose signal is aborted when the person presses a key that ends the wait. */
  wait<T>(work: (signal: AbortSignal) => Promise<T>, o?: { canSkip?: boolean }): Promise<Waited<T>>;
}

/** The longest answer `offer.save` takes. */
const MAX_ANSWER = 2000;
export const WIDTH = 78;

/** Breaks `s` between words so that it fits an 80-column window. A longer word (an address) stays whole. */
export function wrap(s: string, indent = ''): string {
  const lines: string[] = [];
  let line = '';
  for (const word of s.split(/\s+/).filter(Boolean)) {
    if (line !== '' && indent.length + line.length + 1 + word.length > WIDTH) {
      lines.push(line);
      line = word;
    } else line = line === '' ? word : `${line} ${word}`;
  }
  return [...lines, line].map((l) => `${indent}${l}`).join('\n');
}

export function terminalScreen(stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream): Screen {
  return {
    say: (s) => void stdout.write(`${s}\n`),
    async ask(question) {
      const answer = await text({
        message: question,
        placeholder: 'Enter skips',
        withGuide: false,
        input: stdin,
        output: stdout,
        validate: (v) => ((v ?? '').length > MAX_ANSWER ? `That is too long. ${MAX_ANSWER} characters fit.` : undefined),
      });
      return isCancel(answer) ? null : (answer ?? '').trim();
    },
    wait: (work, o = {}) =>
      new Promise((resolve, reject) => {
        const stop = new AbortController();
        const end = (settle: () => void) => {
          stdin.off('keypress', onKey);
          stdin.off('end', onEnd);
          stdin.setRawMode(false);
          stdin.pause();
          settle();
          stop.abort();
        };
        const onKey = (_: string | undefined, key: { name?: string; ctrl?: boolean }) => {
          if (key.ctrl && (key.name === 'c' || key.name === 'd')) end(() => resolve('stopped'));
          else if (o.canSkip && (key.name === 'return' || key.name === 'enter')) end(() => resolve('skipped'));
        };
        const onEnd = () => end(() => resolve('stopped'));
        emitKeypressEvents(stdin);
        stdin.on('keypress', onKey);
        stdin.on('end', onEnd);
        stdin.setRawMode(true);
        stdin.resume();
        work(stop.signal).then(
          (done) => stop.signal.aborted || end(() => resolve({ done })),
          (err: unknown) => stop.signal.aborted || end(() => reject(err)),
        );
      }),
  };
}
