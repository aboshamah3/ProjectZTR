'use client';

import { useEffect } from 'react';
import { BRAND } from '@ztr/sdk';
import { Button } from '@/components/ui/button';
import { Screen } from '../forms/screen';
import { SetupLinkHelp } from '../forms/setup-link-help';
import { assistantRequestUrl, keepAssistantRequest } from '../forms/waiting-assistant';

/** `/sign-in` on an instance nobody has claimed: there is no account to sign in with yet. */
export function NotSetUp({ search, onCheckAgain }: { search: string; onCheckAgain: () => void }) {
  const assistantWaits = assistantRequestUrl(search) !== null;

  useEffect(() => keepAssistantRequest(search), [search]);

  return (
    <Screen
      title={`This ${BRAND.name} is not set up yet`}
      text="Nobody has an account here. To create the first one, you need a setup link."
    >
      <SetupLinkHelp />
      {assistantWaits && (
        <p className="text-sm font-medium text-foreground">
          Your assistant is waiting. Open the setup link in this browser within an hour, and you go back to the
          assistant’s request as soon as the workspace is ready.
        </p>
      )}
      <Button type="button" variant="outline" onClick={onCheckAgain}>
        Check again
      </Button>
    </Screen>
  );
}
