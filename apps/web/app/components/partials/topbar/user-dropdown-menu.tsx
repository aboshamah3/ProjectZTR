'use client';

import type { ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useTheme } from 'next-themes';
import { Moon, UserRound } from 'pulsoicon-react';
import { DropdownMenu as DropdownMenuPrimitive } from 'radix-ui';
import { useSession } from '@/providers/auth-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Switch } from '@/components/ui/switch';

/** A generic person icon in a round neutral background: the account's picture everywhere. */
export function UserAvatar() {
  return (
    <span
      aria-hidden="true"
      className="inline-flex size-9 shrink-0 items-center justify-center rounded-full border border-border bg-secondary text-secondary-foreground"
    >
      <UserRound className="size-[55%]" animated={false} />
    </span>
  );
}

/** The account menu: who is signed in and with which role, dark mode, and the way out. */
export function UserDropdownMenu({ trigger }: { trigger: ReactNode }) {
  const router = useRouter();
  const { user, role, signOut } = useSession();
  const { resolvedTheme, setTheme } = useTheme();

  async function logOut() {
    await signOut();
    router.replace('/sign-in');
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <div className="flex items-center gap-2 p-3">
          <UserAvatar />
          <div className="min-w-0 grow">
            <p className="truncate text-sm font-semibold text-mono">{user?.name}</p>
            <p className="truncate text-xs text-muted-foreground">{user?.email}</p>
          </div>
          {role ? (
            <Badge variant="primary" appearance="light" size="sm">
              {role}
            </Badge>
          ) : null}
        </div>
        <DropdownMenuSeparator />
        {/* Choosing an entry closes the menu; this one keeps it open, so the person sees the change. */}
        <DropdownMenuItem onSelect={(event) => event.preventDefault()}>
          <Moon />
          <span className="grow">Dark mode</span>
          <Switch
            aria-label="Dark mode"
            size="sm"
            checked={resolvedTheme === 'dark'}
            onCheckedChange={(on) => setTheme(on ? 'dark' : 'light')}
          />
        </DropdownMenuItem>
        <div className="mt-1 p-2">
          {/* An entry of the menu, so the arrow keys reach it; the plain one, so it keeps the button's look. */}
          <DropdownMenuPrimitive.Item asChild onSelect={() => void logOut()}>
            <Button variant="outline" size="sm" className="w-full">
              Log out
            </Button>
          </DropdownMenuPrimitive.Item>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
