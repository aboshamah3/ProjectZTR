'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { Ellipsis } from 'pulsoicon-react';
import { moduleMembers, moduleOf } from '@ztr/sdk';
import type { ProviderControls } from '@/components/hub/provider-cards';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Label } from '@/components/ui/label';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { useAction, useRunAction } from '@/lib/ztr/query';
import { REAPPROVAL_REQUIRED } from '@/lib/ztr/tool-state';
import { errorText, newKey } from '../../components/util';
import type { ToolItem } from './catalog';

/**
 * The module a tool belongs to, by name, and the parts that go with it. VoyCiv is part of Cold Email: they are
 * installed and removed together. Nearly every tool is a module of its own, and nothing is read for it.
 */
export function useModule(tool: Pick<ToolItem, 'id' | 'name'>): { id: string; name: string; parts: string[] } {
  const id = moduleOf(tool.id);
  const members = moduleMembers(tool.id);
  const list = useAction('tools.list', {}, { enabled: members.length > 1 });
  const nameOf = (m: string) => (m === tool.id ? tool.name : (list.data?.modules.find((t) => t.id === m)?.name ?? m));
  return { id, name: nameOf(id), parts: members.slice(1).map(nameOf) };
}

/**
 * The "⋯" menu of a provider in a tool: first what concerns this provider's connection, then, under
 * the tool's name, what changes the whole tool (every provider of it), each naming the tool.
 */
export function ToolMenu({
  tool,
  state,
  reason,
  name,
  controls,
  inRow,
}: {
  tool: ToolItem;
  state: string;
  reason: string;
  /** The provider as its card names it. */
  name: string;
  controls: ProviderControls;
  /** One tool of a vendor that serves several: the key is managed above, Disconnect is here. */
  inRow: boolean;
}) {
  const id = tool.id;
  const whole = useModule(tool);
  const pause = useRunAction('tools.pause');
  const resume = useRunAction('tools.resume');
  const upgrade = useRunAction('tools.upgrade');
  const uninstall = useRunAction('tools.uninstall');
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const [purge, setPurge] = useState(false);
  const { copyToClipboard } = useCopyToClipboard();
  const onError = (e: unknown) => toast.error(errorText(e));
  const parts = whole.parts.join(', ');
  const busy = controls.busy || pause.isPending || resume.isPending || upgrade.isPending || uninstall.isPending;
  const update = tool.latestVersion && tool.version && tool.latestVersion !== tool.version ? tool.latestVersion : null;
  const { check, makeDefault, disconnect, deleteKey, error } = controls;
  const forProvider = check || makeDefault || error || (inRow ? disconnect : deleteKey);

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button mode="icon" variant="ghost" size="sm" className="max-lg:size-9" disabled={busy} aria-label={`More actions for ${name} in ${tool.name}`} data-testid={`tool-menu-${id}`}>
            <Ellipsis animated={false} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          {check ? <DropdownMenuItem onSelect={check}>Check again</DropdownMenuItem> : null}
          {makeDefault ? <DropdownMenuItem onSelect={makeDefault}>Make {name} the default</DropdownMenuItem> : null}
          {error ? (
            <DropdownMenuItem
              onSelect={() =>
                void copyToClipboard(error).then((copied) => {
                  if (copied) toast.success('Error details copied');
                  else toast.error(error);
                })
              }
            >
              Copy error details
            </DropdownMenuItem>
          ) : null}
          {inRow && disconnect ? <DropdownMenuItem onSelect={disconnect}>Disconnect {name}</DropdownMenuItem> : null}
          {!inRow && deleteKey ? <DropdownMenuItem onSelect={deleteKey}>Delete the {name} key</DropdownMenuItem> : null}
          {forProvider ? <DropdownMenuSeparator /> : null}
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
            {tool.providers.length > 1 ? 'Whole tool, every provider' : 'Whole tool'}
          </DropdownMenuLabel>
          {/* Neither resuming nor pausing changes a tool that waits for new permissions: Connect does. */}
          {state === 'paused' && reason === REAPPROVAL_REQUIRED ? null : state === 'paused' ? (
            <DropdownMenuItem onSelect={() => resume.mutate({ input: { id }, idempotencyKey: newKey() }, { onError })}>Resume {tool.name}</DropdownMenuItem>
          ) : (
            <DropdownMenuItem onSelect={() => pause.mutate({ input: { id }, idempotencyKey: newKey() }, { onError })}>Pause {tool.name}</DropdownMenuItem>
          )}
          {update ? (
            <DropdownMenuItem onSelect={() => upgrade.mutate({ input: { id }, idempotencyKey: newKey() }, { onSuccess: (r) => void (r.note && toast.error(r.note)), onError })}>
              Update {tool.name} to {update}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem variant="destructive" onSelect={() => setConfirmUninstall(true)}>
            Remove {whole.name}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog open={confirmUninstall} onOpenChange={setConfirmUninstall}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{parts ? `Remove ${whole.name} and ${parts}?` : `Remove ${tool.name}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {parts ? `${parts} is part of ${whole.name}, so both are removed. To stop using only one service, disconnect it instead. ` : null}
              The tool stops running, and anything that uses it (searches, sends, syncs) stops with it. Its data is kept unless you choose
              to delete it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex items-center gap-2">
            <Checkbox id={`purge-${id}`} checked={purge} onCheckedChange={(v) => setPurge(v === true)} />
            <Label htmlFor={`purge-${id}`}>{parts ? `Also delete the data of ${whole.name} and ${parts}` : 'Also delete this tool’s data'}</Label>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => uninstall.mutate({ input: { id: whole.id, purgeData: purge }, idempotencyKey: newKey() }, { onError })}>
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
