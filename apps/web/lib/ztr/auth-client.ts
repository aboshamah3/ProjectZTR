import { oauthProviderClient } from '@better-auth/oauth-provider/client';
import { organizationClient } from 'better-auth/client/plugins';
import { createAuthClient } from 'better-auth/react';

/** Better Auth browser client. Core serves `/api/auth/*` on the same origin. */
export const authClient = createAuthClient({
  baseURL: typeof window !== 'undefined' ? window.location.origin : 'http://localhost',
  plugins: [organizationClient(), oauthProviderClient()],
});

export type AuthSession = typeof authClient.$Infer.Session;
