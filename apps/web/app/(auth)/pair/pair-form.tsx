'use client';

import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { LoaderCircleIcon } from 'pulsoicon-react';
import { BRAND } from '@ztr/sdk';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Problem, Screen } from '../forms/screen';
import { answerPairing, getPairing, isSignedIn } from './pairing';

const MAY = [
  'Read your contacts, lists, campaigns and results.',
  'Save what you sell and who you sell it to.',
  'Write campaign drafts. A draft sends nothing.',
];
const MAY_NOT =
  'It cannot send a message, spend money, approve anything, start a campaign, install tools, export contacts or change your limits.';

const codeOf = (error: unknown): string | undefined => (error as { code?: string } | null)?.code;

function errorText(error: unknown): string {
  switch (codeOf(error)) {
    case 'not_found':
      return 'No terminal is waiting with this code. A code works once, for ten minutes. Check it, or start again in the terminal to get a new one.';
    case 'forbidden':
      return 'Only the owner of this workspace can allow a terminal. Sign in as the owner and open this page again.';
    case 'throttled':
      return 'Too many tries. Wait a minute and try again.';
    default:
      return 'That did not work. Check your connection and try again.';
  }
}

function CodeForm({ error, onCode }: { error: unknown; onCode: (code: string) => void }) {
  const [typed, setTyped] = useState('');

  function submit(e: FormEvent) {
    e.preventDefault();
    if (typed.trim()) onCode(typed.trim());
  }

  return (
    <Screen
      title="Allow your terminal"
      text={`The ${BRAND.name} setup window in your own terminal shows a code of eight letters. Type it here. Do not type a code that somebody sent you.`}
    >
      {error ? <Problem>{errorText(error)}</Problem> : null}
      <form onSubmit={submit} className="space-y-5">
        <div className="space-y-2">
          <Label htmlFor="pair-code">Code</Label>
          <Input
            id="pair-code"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder="BCDF-GHJK"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={20}
            className="font-mono uppercase"
          />
        </div>
        <Button type="submit" className="w-full" disabled={!typed.trim()}>
          Continue
        </Button>
      </form>
    </Screen>
  );
}

/**
 * `/pair`: the owner types the code their terminal shows, sees what it asks for, and answers. A code in
 * the address is ignored: a link with one can come from a stranger, for the stranger's own terminal.
 */
export function PairForm() {
  const router = useRouter();
  const [code, setCode] = useState('');
  const [sending, setSending] = useState<'allow' | 'deny' | null>(null);
  const [answered, setAnswered] = useState<'allow' | 'deny' | null>(null);
  const [answerError, setAnswerError] = useState<unknown>(null);

  // Before the code is typed, so that nobody types it twice.
  const session = useQuery({
    queryKey: ['pairing', 'signed-in'],
    queryFn: isSignedIn,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const request = useQuery({
    queryKey: ['pairing', 'request', code],
    queryFn: () => getPairing(code),
    enabled: code !== '' && answered === null,
    retry: false,
    gcTime: 0,
  });

  const signedOut =
    session.data === false || codeOf(request.error) === 'unauthenticated' || codeOf(answerError) === 'unauthenticated';
  useEffect(() => {
    if (signedOut) router.replace(`/sign-in?${new URLSearchParams({ callbackUrl: '/pair' })}`);
  }, [signedOut, router]);

  async function decide(allow: boolean) {
    const answer = allow ? 'allow' : 'deny';
    setSending(answer);
    setAnswerError(null);
    try {
      await answerPairing(code, allow);
      setAnswered(answer);
    } catch (e) {
      setAnswerError(e);
    } finally {
      setSending(null);
    }
  }

  if (answered === 'allow') {
    return (
      <Screen title="Your terminal is allowed" text="Go back to it: it goes on by itself in a few seconds. You can close this page.">
        <p className="text-sm text-secondary-foreground text-center">
          To take this back, delete the key “Terminal setup window” in{' '}
          <Link href="/settings/workspace#api-keys" className="font-medium text-primary hover:underline">
            Settings, Workspace, {BRAND.name} API keys
          </Link>
          .
        </p>
      </Screen>
    );
  }
  if (answered === 'deny') {
    return <Screen title="Nothing was allowed" text="The terminal was told no. You can close this page." />;
  }
  if (session.isPending || signedOut) {
    return (
      <p role="status" className="text-sm text-muted-foreground text-center">
        One moment…
      </p>
    );
  }
  if (code === '' || request.error) {
    const again = (next: string) => {
      setAnswerError(null);
      if (next === code) void request.refetch();
      else setCode(next);
    };
    return <CodeForm error={request.error} onCode={again} />;
  }
  if (!request.data) {
    return (
      <p role="status" className="text-sm text-muted-foreground text-center">
        Looking for your terminal…
      </p>
    );
  }

  return (
    <Screen
      title="Is this the code in your terminal?"
      text="Allow it only if you started the setup yourself and see this code in your own terminal window now."
    >
      <p className="rounded-md bg-muted py-4 text-center font-mono text-3xl font-semibold tracking-widest text-foreground">
        {request.data.code}
      </p>
      <div className="space-y-3 text-sm text-secondary-foreground">
        <p>If you allow it, the terminal can:</p>
        <ul className="list-disc space-y-1 ps-5" aria-label="What the terminal can do">
          {MAY.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <p>{MAY_NOT}</p>
      </div>
      {answerError ? <Problem>{errorText(answerError)}</Problem> : null}
      <div className="flex gap-2.5">
        <Button type="button" variant="outline" className="flex-1" disabled={sending !== null} onClick={() => void decide(false)}>
          {sending === 'deny' && <LoaderCircleIcon className="size-4 animate-spin" animated={false} />}
          Do not allow
        </Button>
        <Button type="button" className="flex-1" disabled={sending !== null} onClick={() => void decide(true)}>
          {sending === 'allow' && <LoaderCircleIcon className="size-4 animate-spin" animated={false} />}
          Allow
        </Button>
      </div>
    </Screen>
  );
}
