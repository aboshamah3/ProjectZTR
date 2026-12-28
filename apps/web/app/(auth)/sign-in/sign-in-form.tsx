'use client';

import { useId, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { zodResolver } from '@hookform/resolvers/zod';
import { useQuery } from '@tanstack/react-query';
import { LoaderCircleIcon } from 'pulsoicon-react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { BRAND } from '@ztr/sdk';
import { HOME_PATH } from '@/config/home';
import { getSystemStatus } from '@/lib/ztr/api';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Form } from '@/components/ui/form';
import { Label } from '@/components/ui/label';
import { safeReturnPath } from '../forms/return-path';
import { Problem, Screen } from '../forms/screen';
import { TextField } from '../forms/text-field';
import { NotSetUp } from './not-set-up';
import { useSignIn, type Credentials } from './use-sign-in';

/** Only what is missing or cannot be an address. Whether the two are right is for core to say. */
const credentials: z.ZodType<Credentials> = z.object({
  email: z
    .string()
    .trim()
    .min(1, 'Enter your email address.')
    .email('Enter an email address, like you@company.com.'),
  password: z.string().min(1, 'Enter your password.'),
  rememberMe: z.boolean(),
});

export function SignInForm() {
  const router = useRouter();
  const address = useSearchParams();
  const signIn = useSignIn();
  const rememberId = useId();
  /** The browser is on its way to the assistant. With an app's own scheme this page stays open. */
  const [handedOver, setHandedOver] = useState(false);
  const status = useQuery({
    queryKey: ['system.status'],
    queryFn: getSystemStatus,
    // The setup may finish in another tab: look again when the person comes back to this one.
    refetchOnWindowFocus: 'always',
  });
  const form = useForm<Credentials>({
    resolver: zodResolver(credentials),
    defaultValues: { email: '', password: '', rememberMe: false },
  });
  const { errors, isSubmitting } = form.formState;

  const submit = form.handleSubmit(async (values) => {
    const result = await signIn(values);
    if ('refused' in result) {
      form.setError('root', { message: result.refused });
    } else if (result.to === 'assistant') {
      setHandedOver(true);
    } else {
      router.push(safeReturnPath(address.get('callbackUrl'), HOME_PATH));
      router.refresh();
    }
  });

  // The form does not wait for the status: nearly every visitor of this page has a workspace.
  if (status.data?.initialized === false) {
    return <NotSetUp search={address.toString()} onCheckAgain={() => void status.refetch()} />;
  }

  return (
    <Screen title={`Sign in to ${BRAND.name}`}>
      {errors.root && <Problem>{errors.root.message}</Problem>}
      <Form {...form}>
        <form noValidate onSubmit={submit} className="flex flex-col gap-5">
          <TextField<Credentials>
            name="email"
            label="Email"
            type="email"
            autoComplete="username"
            placeholder="Your email"
          />
          <TextField<Credentials>
            name="password"
            label="Password"
            type="password"
            autoComplete="current-password"
            placeholder="Your password"
          />
          <Controller
            control={form.control}
            name="rememberMe"
            render={({ field: { value, onChange, ...field } }) => (
              <div className="flex items-center gap-2">
                <Checkbox
                  {...field}
                  id={rememberId}
                  checked={value}
                  onCheckedChange={(checked) => onChange(checked === true)}
                />
                <Label htmlFor={rememberId} variant="secondary" className="text-muted-foreground">
                  Remember me
                </Label>
              </div>
            )}
          />
          {handedOver && (
            <p role="status" className="text-center text-sm text-secondary-foreground">
              You are signed in. Go on in the page or app that opens.
            </p>
          )}
          <Button type="submit" disabled={isSubmitting || handedOver}>
            {isSubmitting && <LoaderCircleIcon className="animate-spin" animated={false} />}
            Continue
          </Button>
          <p className="text-center text-xs text-muted-foreground">
            Forgot your password? Run <code>./ztr reset-password</code> on the server.
          </p>
        </form>
      </Form>
    </Screen>
  );
}
