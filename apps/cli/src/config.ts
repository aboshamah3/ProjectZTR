import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface ZtrConfig {
  url?: string;
  key?: string;
}

type Env = Record<string, string | undefined>;

/** `~/.config/ztr/config.json`, with `~` taken from `env.HOME` (tests use a temp HOME). */
export function configPath(env: Env): string {
  return join(env.HOME && env.HOME !== '' ? env.HOME : homedir(), '.config', 'ztr', 'config.json');
}

async function readConfigFile(env: Env): Promise<ZtrConfig> {
  let raw: string;
  try {
    raw = await readFile(configPath(env), 'utf8');
  } catch {
    return {};
  }
  try {
    const v = JSON.parse(raw) as { url?: unknown; key?: unknown };
    return {
      ...(typeof v.url === 'string' && v.url !== '' ? { url: v.url } : {}),
      ...(typeof v.key === 'string' && v.key !== '' ? { key: v.key } : {}),
    };
  } catch {
    return {};
  }
}

const pick = (...vals: (string | undefined)[]): string | undefined => vals.find((v) => v !== undefined && v !== '');

/** Precedence per field: flags, then `ZTR_URL`/`ZTR_API_KEY`, then the config file. */
export async function resolveConfig(flags: ZtrConfig, env: Env): Promise<ZtrConfig> {
  const file = await readConfigFile(env);
  const url = pick(flags.url, env.ZTR_URL, file.url);
  const key = pick(flags.key, env.ZTR_API_KEY, file.key);
  return { ...(url !== undefined ? { url } : {}), ...(key !== undefined ? { key } : {}) };
}

/** Writes the config file with mode 0600 (the directory 0700). */
export async function saveConfig(env: Env, config: ZtrConfig): Promise<string> {
  const path = configPath(env);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

/**
 * The key a terminal got through pairing (`ztr setup`), beside the config file. It has a file of its own:
 * it can only read and draft, so it must neither replace an owner's saved key nor be used where that is meant.
 */
export function terminalKeyPath(env: Env): string {
  return join(dirname(configPath(env)), 'terminal-key');
}

export async function readTerminalKey(env: Env): Promise<string | null> {
  try {
    return (await readFile(terminalKeyPath(env), 'utf8')).trim() || null;
  } catch {
    return null;
  }
}

/** Mode 0600 from the first byte: written beside it and renamed, whatever an older file allowed. */
export async function saveTerminalKey(env: Env, key: string): Promise<void> {
  const path = terminalKeyPath(env);
  const tmp = `${path}.${process.pid}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await rm(tmp, { force: true });
  await writeFile(tmp, `${key}\n`, { mode: 0o600, flag: 'wx' });
  await rename(tmp, path);
}
