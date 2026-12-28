// Pairing the terminal. The setup window in the terminal has no key and, before the claim, no
// workspace to have one in. It asks for a short code, the signed-in owner types that code on `/pair` and
// presses Allow, and the terminal then collects its key once, with a secret only it was given.
//
// The code only names a request: whoever sees or guesses it can neither answer it (that takes the owner's
// session) nor collect the key (that takes the secret). Requests live in this process's memory for ten
// minutes; a restart of core forgets them and the terminal asks for a new code. The key does not exist
// until the terminal collects it, so nothing secret waits here and an abandoned request leaves no key.
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { ZtrError } from '@ztr/sdk';
import { withWorkspace, type Db } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { memberRole } from './api-key-guard.js';
import type { Auth } from './auth.config.js';

export const PAIRING_MINUTES = 10;
/** How often the terminal asks whether somebody answered. */
export const PAIRING_POLL_SECONDS = 3;
/** Requests held at once; more are refused until some run out. */
export const MAX_PAIRINGS = 1000;
/** The key's name in Settings (Better Auth allows 32 characters). */
export const PAIRED_KEY_NAME = 'Terminal setup window';

/** No vowels (so no words) and no digits (so nothing to mistake for a letter). */
const LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';
const CODE_LENGTH = 8;

/** The person who pressed Allow, and the workspace they did it in. */
export interface AllowedBy {
  userId: string;
  workspaceId: string;
}

export interface PairingRequest {
  code: string;
  startedAt: Date;
  expiresAt: Date;
}

interface Entry extends PairingRequest {
  answer: 'waiting' | 'denied' | AllowedBy;
}

export type Collected = { status: 'waiting' | 'denied' | 'expired' } | { status: 'allowed'; by: AllowedBy };

const hashOf = (secret: string): string => createHash('sha256').update(secret, 'utf8').digest('base64url');

function newCode(): string {
  const letters = Array.from({ length: CODE_LENGTH }, () => LETTERS[randomInt(LETTERS.length)]).join('');
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}

/** `bcdf ghjk` as a person types it → `BCDF-GHJK`. */
function normalCode(typed: string): string {
  const letters = typed.toUpperCase().replace(/[^A-Z]/g, '');
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}

/** The open requests of one core process. */
export class Pairings {
  /** By the hash of the terminal's secret. */
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly clock: { now(): Date }) {}

  /** A new request: the code to show, and the secret the terminal keeps to itself. */
  start(): PairingRequest & { secret: string } {
    this.forgetExpired();
    if (this.entries.size >= MAX_PAIRINGS) throw new ZtrError('throttled', 'Too many terminals are waiting for an answer. Try again in a few minutes.');
    let code = newCode();
    while (this.byCode(code)) code = newCode();
    const secret = randomBytes(32).toString('base64url');
    const startedAt = this.clock.now();
    const request = { code, startedAt, expiresAt: new Date(startedAt.getTime() + PAIRING_MINUTES * 60_000) };
    this.entries.set(hashOf(secret), { ...request, answer: 'waiting' });
    return { ...request, secret };
  }

  /** The request a person was shown the code of, while it waits for an answer. */
  waiting(code: string): PairingRequest | null {
    const e = this.byCode(normalCode(code));
    return e ? { code: e.code, startedAt: e.startedAt, expiresAt: e.expiresAt } : null;
  }

  /** Answers a waiting request, once. False when no request with this code waits. */
  answer(code: string, answer: 'denied' | AllowedBy): boolean {
    const e = this.byCode(normalCode(code));
    if (!e) return false;
    e.answer = answer;
    return true;
  }

  /** What the terminal learns. An allowed or denied request is forgotten as soon as it is told. */
  collect(secret: string): Collected {
    this.forgetExpired();
    const hash = hashOf(secret);
    const e = this.entries.get(hash);
    if (!e) return { status: 'expired' };
    if (e.answer === 'waiting') return { status: 'waiting' };
    this.entries.delete(hash);
    return e.answer === 'denied' ? { status: 'denied' } : { status: 'allowed', by: e.answer };
  }

  private byCode(code: string): Entry | undefined {
    this.forgetExpired();
    for (const e of this.entries.values()) if (e.code === code && e.answer === 'waiting') return e;
    return undefined;
  }

  private forgetExpired(): void {
    const now = this.clock.now().getTime();
    for (const [hash, e] of this.entries) if (e.expiresAt.getTime() <= now) this.entries.delete(hash);
  }
}

/**
 * The terminal's key: `paired` metadata caps it (`principal.ts`, `registry/paired-key.ts`). The person
 * who allowed it must still own the workspace. The key is returned once and never logged; the event is
 * written first and commits last, so a key never exists without its trace.
 */
export async function createPairedKey(deps: { auth: Auth; db: Db }, by: AllowedBy): Promise<string> {
  if ((await memberRole(deps.db, by.userId, by.workspaceId)) !== 'owner') {
    throw new ZtrError('forbidden', 'Only the workspace owner may allow a terminal');
  }
  return withWorkspace(deps.db, by.workspaceId, async (tx) => {
    await emitEvent(tx, by.workspaceId, { type: 'terminal.paired', actor: `user:${by.userId}`, payload: { name: PAIRED_KEY_NAME } });
    const created = await deps.auth.api.createApiKey({
      body: { configId: 'workspace', organizationId: by.workspaceId, userId: by.userId, name: PAIRED_KEY_NAME, metadata: { paired: true } },
    });
    return created.key;
  });
}
