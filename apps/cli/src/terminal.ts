import { createInterface } from 'node:readline';

/** The person at the keyboard, if there is one. Injectable for tests. */
export interface Terminal {
  /** Someone can read the question and answer it: stdin and stdout are both terminals. */
  interactive: boolean;
  /** Prints the question and returns the typed line; '' when the input ends first (Ctrl-C, Ctrl-D). */
  ask(question: string): Promise<string>;
}

type MaybeTty = { isTTY?: boolean };

export function terminalOf(stdin: NodeJS.ReadableStream & MaybeTty, stdout: NodeJS.WritableStream & MaybeTty): Terminal {
  return {
    interactive: stdin.isTTY === true && stdout.isTTY === true,
    ask: (question) =>
      new Promise((resolve) => {
        const rl = createInterface({ input: stdin, output: stdout });
        let answer = '';
        rl.once('close', () => resolve(answer));
        rl.question(question, (line) => {
          answer = line;
          rl.close();
        });
      }),
  };
}
