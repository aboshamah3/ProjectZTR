import { Agent } from 'undici';
import { ZtrError, type JsonSchema } from '@ztr/sdk';
import { isAllowed, isAllowedPackage } from './allowlist.js';
import { buildContext, type PieceAuth, type PieceDeps } from './context.js';
import { propsToJsonSchema, type PieceProp } from './props.js';

interface PieceAction {
  name?: string;
  displayName?: string;
  description?: string;
  props?: Record<string, PieceProp>;
  run(ctx: Record<string, unknown>): Promise<unknown>;
}

interface PieceLike {
  actions(): Record<string, PieceAction>;
}

export interface LoadedPiece {
  pkg: string;
  piece: PieceLike;
}

export async function loadPiece(pkg: string, exportName: string): Promise<LoadedPiece> {
  if (!isAllowedPackage(pkg)) {
    throw new ZtrError('blocked_by_policy', `piece package '${pkg}' is not on the allowlist`);
  }
  const mod = (await import(pkg)) as Record<string, unknown>;
  const piece = (mod[exportName] ?? (mod.default as Record<string, unknown> | undefined)?.[exportName]) as
    | PieceLike
    | undefined;
  if (!piece || typeof piece.actions !== 'function') {
    throw new ZtrError('not_found', `piece '${pkg}' has no export '${exportName}'`);
  }
  return { pkg, piece };
}

export function listActions(
  loaded: LoadedPiece,
): { name: string; displayName: string; description: string; inputSchema: JsonSchema }[] {
  const out = [];
  for (const [name, action] of Object.entries(loaded.piece.actions())) {
    if (!isAllowed(loaded.pkg, name)) continue;
    out.push({
      name,
      displayName: action.displayName ?? name,
      description: action.description ?? '',
      inputSchema: propsToJsonSchema(action.props ?? {}),
    });
  }
  return out;
}

export async function runPieceAction(
  loaded: LoadedPiece,
  name: string,
  auth: PieceAuth | undefined,
  props: Record<string, unknown>,
  deps: PieceDeps,
): Promise<unknown> {
  if (!isAllowed(loaded.pkg, name)) {
    throw new ZtrError('blocked_by_policy', `piece action '${loaded.pkg}:${name}' is not on the allowlist`);
  }
  const action = loaded.piece.actions()[name];
  if (!action) throw new ZtrError('not_found', `piece action '${name}' not found`);

  const propsValue: Record<string, unknown> = { ...props };
  const missing: string[] = [];
  for (const [key, prop] of Object.entries(action.props ?? {})) {
    if (propsValue[key] === undefined || propsValue[key] === null) {
      if (prop.defaultValue !== undefined) propsValue[key] = prop.defaultValue;
      else if (prop.required) missing.push(key);
    }
  }
  if (missing.length > 0) {
    throw new ZtrError('invalid_input', `missing required prop: ${missing.join(', ')}`, { missing });
  }
  return withTlsGuard(() => action.run(buildContext(auth, propsValue, deps)));
}

// ---------------------------------------------------------------------------------------------
// TLS guard. Some pieces (the bundled pieces-common FetchHttpClient, e.g. in piece-hunter 0.2.2)
// set `process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"` before each request, which turns off
// certificate verification for every TLS connection the process opens. While any piece action
// runs:
//   - `process.env` is a view that drops any write of "0" to that variable, so it never takes
//     effect for the piece or for any other connection opened meanwhile (AI calls, providers);
//   - global `fetch` sends through an undici Agent with an explicit `rejectUnauthorized: true`,
//     replacing any dispatcher the piece passes (an explicit option also wins over the env var).
// Both are restored when the last concurrent piece run ends.

const TLS_VAR = 'NODE_TLS_REJECT_UNAUTHORIZED';
let strictAgent: Agent | undefined;
let depth = 0;
let realEnv: NodeJS.ProcessEnv | undefined;
let realFetch: typeof fetch | undefined;
let guardedFetch: typeof fetch | undefined;

/** The dispatcher piece traffic uses: certificate verification always on. */
export function verifiedDispatcher(): Agent {
  return (strictAgent ??= new Agent({ connect: { rejectUnauthorized: true } }));
}

function isDisable(key: string | symbol, value: unknown): boolean {
  return key === TLS_VAR && String(value) === '0';
}

function enterGuard(): void {
  if (depth++ > 0) return;
  const env = process.env;
  realEnv = env;
  process.env = new Proxy(env, {
    set: (target, key, value) => (isDisable(key, value) ? true : Reflect.set(target, key, value)),
    defineProperty: (target, key, desc) =>
      isDisable(key, desc.value) ? true : Reflect.defineProperty(target, key, desc),
  });
  const base = globalThis.fetch;
  realFetch = base;
  guardedFetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    base(input, { ...(init ?? {}), dispatcher: verifiedDispatcher() } as RequestInit)) as typeof fetch;
  globalThis.fetch = guardedFetch;
}

function exitGuard(): void {
  if (--depth > 0) return;
  if (realEnv) process.env = realEnv;
  // Leave a fetch someone else installed meanwhile alone.
  if (realFetch && globalThis.fetch === guardedFetch) globalThis.fetch = realFetch;
  realEnv = realFetch = guardedFetch = undefined;
}

/** Runs `fn` with the TLS guard on; exported for tests. */
export async function withTlsGuard<T>(fn: () => Promise<T>): Promise<T> {
  enterGuard();
  try {
    return await fn();
  } finally {
    exitGuard();
  }
}
