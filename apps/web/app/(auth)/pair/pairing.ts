import { errorFromBody, ZtrError } from '@ztr/client';
import { authClient } from '@/lib/ztr/auth-client';

/** A terminal that waits for an answer (core: `apps/core/src/auth/routes.ts`, `mountPairing`). */
export interface PairingRequest {
  code: string;
  startedAt: string;
  expiresAt: string;
}

async function ask(path: string, body?: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`/api/v1/pairing/${path}`, {
      credentials: 'same-origin',
      ...(body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new ZtrError('unavailable', 'Could not reach the server');
  }
  const answer: unknown = await res.json().catch(() => undefined);
  if (!res.ok) throw errorFromBody(res.status, answer);
  return answer;
}

/** Asks core, not the session the page may still hold from before a sign-in. */
export async function isSignedIn(): Promise<boolean> {
  const { data, error } = await authClient.getSession();
  if (error) throw new ZtrError('unavailable', 'Could not check the session');
  return data !== null;
}

export async function getPairing(code: string): Promise<PairingRequest> {
  return (await ask(`request?${new URLSearchParams({ code })}`)) as PairingRequest;
}

export async function answerPairing(code: string, allow: boolean): Promise<void> {
  await ask('answer', { code, allow });
}
