'use client';

import { createContext, ReactNode, useCallback, useContext, useMemo } from 'react';
import { authClient, type AuthSession } from '@/lib/ztr/auth-client';

export interface AuthContextValue {
  /** Better Auth session, `null` when signed out. */
  session: AuthSession | null;
  user: AuthSession['user'] | null;
  /** Active workspace (Better Auth organization) id. */
  activeWorkspaceId: string | null;
  /** Role in the active workspace, when known. */
  role: string | null;
  /**
   * True while the role is still being read. Pages that show a different view to a member wait for
   * it (their loading state), so an owner never sees the member view flash on first paint.
   */
  roleLoading: boolean;
  isPending: boolean;
  refetch: () => Promise<unknown>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const { data, isPending, refetch } = authClient.useSession();
  const member = authClient.useActiveMember();

  const signOut = useCallback(async () => {
    await authClient.signOut();
    await refetch();
  }, [refetch]);

  const value = useMemo<AuthContextValue>(() => {
    const session = data ?? null;
    const activeOrganizationId = (session?.session as { activeOrganizationId?: string | null } | undefined)
      ?.activeOrganizationId;
    return {
      session,
      user: session?.user ?? null,
      activeWorkspaceId: activeOrganizationId ?? null,
      role: member.data?.role ?? null,
      roleLoading: isPending || (activeOrganizationId != null && member.isPending && !member.data),
      isPending,
      refetch: () => refetch(),
      signOut,
    };
  }, [data, isPending, refetch, signOut, member.data, member.isPending]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** Session, active workspace and role for the signed-in user. */
export function useSession(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useSession must be used inside <AuthProvider>');
  return ctx;
}
