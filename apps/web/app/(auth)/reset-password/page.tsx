'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { zodResolver } from '@hookform/resolvers/zod';
import { ZtrError } from '@ztr/client';
import { LoaderCircleIcon } from 'pulsoicon-react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { BRAND } from '@ztr/sdk';
import { Button } from '@/components/ui/button';
import { Form } from '@/components/ui/form';
import { ScreenLoader } from '@/components/common/screen-loader';
import { resetPassword } from '@/lib/ztr/api';
import { plainError } from '@/lib/ztr/errors';
import { newPassword } from '../forms/first-run-schema';
import { takeTokenFromAddress } from '../forms/link-token';
import { Problem, Screen } from '../forms/screen';
import { TextField } from '../forms/text-field';

const schema = z.object({ password: newPassword });
type Values = z.infer<typeof schema>;

/** `/reset-password#token=…`, the link that `./ztr reset-password` prints on the server. */
export default function ResetPasswordPage() {
  const heading = useRef<HTMLHeadingElement>(null);
  // `undefined` until the address was read.
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [linkRefused, setLinkRefused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The owner's email, once the new password is set. */
  const [changedFor, setChangedFor] = useState<string | null>(null);
  const form = useForm<Values>({ resolver: zodResolver(schema), defaultValues: { password: '' } });
  const { isSubmitting } = form.formState;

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
    if (linkRefused || changedFor !== null) heading.current?.focus();
  }, [linkRefused, changedFor]);

  const submit = form.handleSubmit(async ({ password }) => {
    if (!token) return;
    setError(null);
    try {
      setChangedFor((await resetPassword({ token, password })).email);
    } catch (err) {
      const code = err instanceof ZtrError ? err.code : undefined;
      if (code === 'forbidden') {
        setToken(null);
        setLinkRefused(true);
      } else if (code === 'throttled') {
        setError('Too many tries. Wait a minute and try again. What you typed is still here.');
      } else {
        setError(plainError(err, `${BRAND.name} did not answer. Check your connection and try again.`));
      }
    }
  });

  if (token === undefined) return <ScreenLoader />;

  if (changedFor !== null) {
    return (
      <Screen
        title="Your password is changed"
        titleRef={heading}
        text={`Every browser was signed out. Sign in as ${changedFor} with the new password.`}
      >
        <p className="text-sm text-secondary-foreground">
          Your assistants and API keys stay connected. If you see one you do not know under Settings, remove it.
        </p>
        <Button asChild>
          <Link href="/sign-in">Sign in</Link>
        </Button>
      </Screen>
    );
  }

  if (token === null) {
    return (
      <Screen
        title="Choose a new password"
        titleRef={heading}
        text={linkRefused ? undefined : 'You need a link from the server for this.'}
      >
        {linkRefused && (
          <Problem>
            This link no longer works. It was used, it is more than an hour old, a newer link replaced it, or part of it
            is missing.
          </Problem>
        )}
        <div className="space-y-3 text-sm text-secondary-foreground">
          <p>
            On the computer or server where {BRAND.name} runs, open a terminal in the {BRAND.name} folder and run:
          </p>
          <code className="block break-words rounded-md bg-muted px-3 py-2 font-mono text-xs text-foreground">
            ./ztr reset-password
          </code>
          <p>It prints a link for the owner. Open it in this browser. It works once, for an hour.</p>
        </div>
      </Screen>
    );
  }

  return (
    <Screen title="Choose a new password" text={`For the owner of this ${BRAND.name}.`}>
      {error && <Problem>{error}</Problem>}
      <Form {...form}>
        <form noValidate onSubmit={submit} className="flex flex-col gap-5">
          <TextField<Values>
            name="password"
            label="New password"
            type="password"
            autoComplete="new-password"
            description="At least 8 characters."
          />
          <Button type="submit" disabled={isSubmitting}>
            {isSubmitting && <LoaderCircleIcon className="animate-spin" animated={false} />}
            Change password
          </Button>
        </form>
      </Form>
    </Screen>
  );
}
