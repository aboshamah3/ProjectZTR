import { z } from 'zod';

export const newPassword = z
  .string()
  .min(8, { message: 'Use at least 8 characters.' })
  .max(128, { message: 'Use 128 characters or fewer.' });

/** What the person types; the setup token comes from the link. The limits are core's (`auth/bootstrap.ts`). */
export const getFirstRunSchema = () =>
  z.object({
    name: z
      .string()
      .trim()
      .min(1, { message: 'Enter your name.' })
      .max(200, { message: 'Use 200 characters or fewer.' }),
    email: z
      .string()
      .trim()
      .max(254, { message: 'This email address is too long.' })
      .email({ message: 'Enter an email address, like you@company.com.' }),
    password: newPassword,
    workspaceName: z
      .string()
      .trim()
      .min(1, { message: 'Enter a name for your workspace, such as your company.' })
      .max(200, { message: 'Use 200 characters or fewer.' }),
  });

export type FirstRunSchemaType = z.infer<ReturnType<typeof getFirstRunSchema>>;
