import { useRef } from 'react';
import { authClient } from '@/lib/ztr/auth-client';
import { plainError } from '@/lib/ztr/errors';
import { leaveTo } from '../forms/leave-to';
import { assistantRequestUrl } from '../forms/waiting-assistant';

export interface Credentials {
  email: string;
  password: string;
  rememberMe: boolean;
}

/**
 * What a sign-in led to. `workspace`: the person is signed in and the page goes on. `assistant`: signed in for
 * an assistant's request, and the browser is already on its way there. `refused`: why not, in plain words.
 */
export type SignInResult = { to: 'workspace' } | { to: 'assistant' } | { refused: string };

const NO_ANSWER = 'Sign-in did not work. Check your connection and try again.';

/** The part of the auth client's error this page reads; its own type leaves out `error`, the OAuth code. */
type Refusal = { status?: number; message?: string; error?: string };

function reason({ status, message }: Refusal): string {
  if (status === 429) return 'Too many tries. Wait a minute and try again. What you typed is still here.';
  if (status === 401) return 'The email or password is not right. Check both and try again.';
  return plainError(message ?? '', NO_ANSWER);
}

/** Signs a person in; also when they came with an assistant's request, however old it is. */
export function useSignIn(): (credentials: Credentials) => Promise<SignInResult> {
  // Where to ask for an outdated request again. Kept between tries: after a wrong password the address no
  // longer has it.
  const askAgainAt = useRef<string | null>(null);

  async function send(credentials: Credentials): Promise<SignInResult> {
    const { data, error } = await authClient.signIn.email(credentials);
    const refusal = error as Refusal | null;
    // Core signs an assistant's request for ten minutes. After that the sign-in goes without it, and core is
    // asked for the same request again. The second try has nothing signed left in the address.
    if (refusal?.error === 'invalid_signature' && window.location.search !== '') {
      askAgainAt.current = assistantRequestUrl(window.location.search);
      window.history.replaceState(null, '', window.location.pathname);
      return send(credentials);
    }
    if (refusal) return { refused: reason(refusal) };
    if (askAgainAt.current) {
      leaveTo(askAgainAt.current);
      return { to: 'assistant' };
    }
    // A request that is still good goes on at the address core returns: the consent page, or the assistant itself
    // when it was allowed before. The auth client opens that address, any scheme; opening it here as well would
    // send the browser there twice.
    const next = data as { redirect?: boolean; url?: string } | null;
    return { to: next?.redirect && next.url ? 'assistant' : 'workspace' };
  }

  return (credentials) => send(credentials).catch(() => ({ refused: NO_ANSWER }));
}
