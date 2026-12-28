// The core logger: a thin wrapper over the console in which every message and every data
// argument passes through `redact`, so a secret the broker knows never reaches a log line.
import { redact } from './credentials/redact.js';

type Level = 'debug' | 'info' | 'warn' | 'error';

function format(msg: string, data?: unknown): string {
  const text = redact(msg) as string;
  if (data === undefined) return `[core] ${text}`;
  let rendered: string;
  try {
    rendered = JSON.stringify(redact(data));
  } catch {
    rendered = '[unserializable]';
  }
  return `[core] ${text} ${rendered}`;
}

function write(level: Level, msg: string, data?: unknown): void {
  const line = format(msg, data);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export const log = {
  debug: (msg: string, data?: unknown) => write('debug', msg, data),
  info: (msg: string, data?: unknown) => write('info', msg, data),
  warn: (msg: string, data?: unknown) => write('warn', msg, data),
  error: (msg: string, data?: unknown) => write('error', msg, data),
};
