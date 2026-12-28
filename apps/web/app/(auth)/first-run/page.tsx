'use client';

import { ReactNode, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { zodResolver } from '@hookform/resolvers/zod';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ZtrError } from '@ztr/client';
import { LoaderCircleIcon } from 'pulsoicon-react';
import { useForm } from 'react-hook-form';
import { BRAND } from '@ztr/sdk';
import { Button } from '@/components/ui/button';
import { Form } from '@/components/ui/form';
import { ScreenLoader } from '@/components/common/screen-loader';
import { claimInstance, getSystemStatus } from '@/lib/ztr/api';
import { authClient } from '@/lib/ztr/auth-client';
import { plainError } from '@/lib/ztr/errors';
import { useSession } from '@/providers/auth-provider';
import { FirstRunSchemaType, getFirstRunSchema } from '../forms/first-run-schema';
import { leaveTo } from '../forms/leave-to';
import { Problem, Screen } from '../forms/screen';
import { SetupLinkHelp } from '../forms/setup-link-help';
import { TextField, type TextFieldProps } from '../forms/text-field';
import { takeAssistantRequest } from '../forms/waiting-assistant';

const CONNECT_PATH = '/connect';
const PAIR_PATH = '/pair';

const FIELDS: TextFieldProps<FirstRunSchemaType>[] = [
  { name: 'name', label: 'Your name', autoComplete: 'name' },
  { name: 'email', label: 'Email', type: 'email', autoComplete: 'email' },
  {
    name: 'password',
    label: 'Password',
    type: 'password',
    autoComplete: 'new-password',
    description: 'At least 8 characters.',
  },
  {
    name: 'workspaceName',
    label: 'Workspace name',
    autoComplete: 'organization',
    description: 'Usually your company.',
  },
];

/** Reads the token from `#token=…` and removes it, so it stays out of the address bar and the history. */
function takeTokenFromAddress(): string | null {
  const token = new URLSearchParams(window.location.hash.slice(1)).get('token')?.trim();
  if (!token) return null;
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  return token;
}

export default function FirstRunPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { refetch: refetchSession } = useSession();
  // Set once this page claimed the instance: it then navigates itself, and the
  // "already initialized → /sign-in" redirect below must not race it.
  const claimed = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  // `undefined` until the address was read.
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [linkRefused, setLinkRefused] = useState(false);
  const [error, setError] = useState<ReactNode>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const status = useQuery({
    queryKey: ['system.status'],
    queryFn: getSystemStatus,
  });

  const form = useForm<FirstRunSchemaType>({
    resolver: zodResolver(getFirstRunSchema()),
    defaultValues: { name: '', email: '', password: '', workspaceName: '' },
  });

  useEffect(() => {
    function read() {
      const found = takeTokenFromAddress();
      if (found === null) {
        setToken((old) => old ?? null);
        return;
      }
      setToken(found);
      setLinkRefused(false);
      setError(null);
    }
    read();
    // A new link pasted into this tab changes only the part after `#`: the page does not load again.
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);

  useEffect(() => {
    if (status.data?.initialized && !claimed.current) router.replace('/sign-in');
  }, [status.data?.initialized, router]);

  useEffect(() => {
    if (linkRefused) heading.current?.focus();
  }, [linkRefused]);

  function showClaimError(err: unknown) {
    const { code, details } = err instanceof ZtrError ? err : { code: undefined, details: undefined };
    const fields = (details as { fields?: unknown } | undefined)?.fields;
    const refused = Array.isArray(fields) ? fields : [];
    if (code === 'forbidden' || refused.includes('setupToken')) {
      setToken(null);
      setLinkRefused(true);
      return;
    }
    if (code === 'throttled') {
      setError('Too many tries. Wait a minute and try again. What you typed is still here.');
      return;
    }
    if (code === 'conflict') {
      setError(
        <>
          This {BRAND.name} already has an owner. If that is you, use the email and password you chose:{' '}
          <Link href="/sign-in" className="underline">
            Sign in
          </Link>
        </>,
      );
      return;
    }
    const known = FIELDS.filter((f) => refused.includes(f.name));
    known.forEach((f, i) =>
      form.setError(f.name, { message: 'This was not accepted. Check it and try again.' }, { shouldFocus: i === 0 }),
    );
    if (known.length === 0) {
      setError(plainError(err, `${BRAND.name} did not answer. Check your connection and try again.`));
    }
  }

  async function create(values: FirstRunSchemaType, next: typeof CONNECT_PATH | typeof PAIR_PATH) {
    if (!token) return;
    setIsProcessing(true);
    setError(null);
    try {
      await claimInstance({ setupToken: token, ...values });
    } catch (err) {
      showClaimError(err);
      setIsProcessing(false);
      return;
    }
    claimed.current = true;
    // The protected guard reads this cached status: without the update it sees the
    // pre-claim `initialized: false` and sends the new owner back to /first-run.
    queryClient.setQueryData(['system.status'], (old: { version?: string } | undefined) => ({
      version: old?.version ?? '',
      initialized: true,
    }));
    const signedIn = await authClient.signIn.email({ email: values.email, password: values.password }).then(
      (res) => !res.error,
      () => false,
    );
    const assistant = takeAssistantRequest();
    if (assistant && next === CONNECT_PATH) {
      // Without a session, core sends the person to /sign-in and keeps the request.
      leaveTo(assistant);
      return;
    }
    if (!signedIn) {
      router.replace(`/sign-in?${new URLSearchParams({ callbackUrl: next })}`);
      return;
    }
    // Wait for the session store, so the next page sees the new session.
    await refetchSession();
    router.replace(next);
  }

  if (status.isPending || status.data?.initialized || token === undefined) return <ScreenLoader />;

  const title = `Set up ${BRAND.name}`;

  if (token === null) {
    return (
      <Screen
        title={title}
        titleRef={heading}
        text={
          linkRefused
            ? undefined
            : 'You need a setup link to create the owner account. If you already have one, open it again.'
        }
      >
        {linkRefused && (
          <Problem>
            This setup link no longer works. It is more than 24 hours old, a newer link replaced it, or part of it is
            missing. Get a new one and paste it into the address bar of this tab: what you typed is still here.
          </Problem>
        )}
        <SetupLinkHelp />
      </Screen>
    );
  }

  return (
    <Screen title={title} text="Create the owner account and your workspace.">
      {error && <Problem>{error}</Problem>}
      <Form {...form}>
        <form
          noValidate
          onSubmit={form.handleSubmit((values) => create(values, CONNECT_PATH))}
          className="flex flex-col gap-5"
        >
          {FIELDS.map((field) => (
            <TextField key={field.name} {...field} />
          ))}
          <Button type="submit" disabled={isProcessing}>
            {isProcessing && <LoaderCircleIcon className="animate-spin" animated={false} />}
            Create workspace
          </Button>
          <p className="text-sm text-muted-foreground">
            Is a setup window open in your terminal? Fill in the form, then use this link instead of the button. It
            creates the workspace first.{' '}
            <Link
              href={PAIR_PATH}
              prefetch={false}
              className="text-primary-accent underline"
              onClick={(event) => {
                // The window can only be allowed by an owner, so the workspace comes first.
                event.preventDefault();
                if (!isProcessing) void form.handleSubmit((values) => create(values, PAIR_PATH))();
              }}
            >
              Allow the setup window in your terminal
            </Link>
          </p>
        </form>
      </Form>
    </Screen>
  );
}
