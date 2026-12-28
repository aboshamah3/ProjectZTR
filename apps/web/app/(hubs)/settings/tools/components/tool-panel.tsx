'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Alert, AlertContent, AlertDescription, AlertIcon } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Info, Settings } from 'pulsoicon-react';
import { PanelError } from '@/components/renderer/format';
import { PanelWarning } from '@/components/renderer/panel';
import { toolPanelsOf, useUiManifest } from '@/components/renderer/slot';
import { ProviderCards, type ProviderControls } from '@/components/hub/provider-cards';
import { connectionOf, vendorKeyName } from '@/lib/ztr/connections';
import { AI_KEY_REQUIRED, REAPPROVAL_REQUIRED, permissionList } from '@/lib/ztr/tool-state';
import { useAction, useRunAction } from '@/lib/ztr/query';
import { useReturnTo, withReturnTo } from '../../components/return-to';
import { errorText, newKey } from '../../components/util';
import type { Waiting } from '../../workspace/components/package-state';
import type { CardStatus, Membership } from './catalog';
import { MAILBOX_PROVIDERS_TOOL } from './mailbox-providers/data';
import { ProvisionPanel } from './mailbox-providers/provision-panel';
import { settingsContent } from './settings-content';
import { StatusLine, ToolSettingsDialog } from './settings-dialog';
import { StatusDot } from './status-dot';
import { ToolMenu, useModule } from './tool-menu';

/**
 * One provider in one tool: its connection (`ProviderCards`), then a footer with a Settings button,
 * only when this provider has something to set here, and the "⋯" menu. Settings open in a dialog, so
 * nothing unfolds inside the card. `row`: the compact line of a vendor that serves several tools (its
 * key is entered once, above). Diagnosis data stays in core (`tools.status`, `tools.check`,
 * `system.describe`) for MCP; the page shows only the one-line reason of a failed connection.
 */
export function ToolPanel({
  membership,
  name,
  logo,
  recommendedWhy,
  onChecking,
  row,
}: {
  membership: Membership;
  /** The provider as its card names it. */
  name: string;
  logo: string | null;
  /** Why this tool is recommended for the workspace (`connections.list` `recommended`), if it is. */
  recommendedWhy?: string | null | undefined;
  onChecking?: ((busy: boolean) => void) | undefined;
  /** The provider's status in this tool: shows the compact line. */
  row?: CardStatus;
}) {
  const { tool, providerId } = membership;
  const id = tool.id;
  const inRow = row !== undefined;
  const installed = tool.state !== 'available';
  // A line reads what tools.list already has: a vendor with nine tools asks nothing more to open.
  const status = useAction('tools.status', { id }, { enabled: installed && tool.source !== 'core' && !inRow });
  const manifest = useUiManifest();
  const creds = useAction('credentials.list', {});
  const install = useRunAction('tools.install');
  const { markConnected, returnTo } = useReturnTo();
  const [settingsOpen, setSettingsOpen] = useState(false);

  const whole = useModule(tool);
  const others = [whole.name, ...whole.parts].filter((n) => n !== tool.name);
  const comesWith = others.length > 0 ? `${others.join(', ')} is added with it: they are one module.` : null;

  const state = status.data?.state ?? tool.state;
  const reason = status.data?.reason ?? tool.reason;
  const connections = status.data?.connections ?? tool.connections;
  const { newPermissions }: Waiting = status.data ?? tool;
  const waits = installed && state === 'paused' && reason === REAPPROVAL_REQUIRED;
  const connection = connectionOf(connections, providerId);
  const vendor = membership.provider?.vendor;
  const hasKey = !membership.provider?.needsKey || (creds.data?.credentials ?? []).some((c) => c.name === vendorKeyName(vendor ?? providerId));
  const panels = useMemo(
    () => (manifest.data === undefined ? [] : [...toolPanelsOf(manifest.data, 'settings.tool', id), ...toolPanelsOf(manifest.data, 'settings.automations', id)]),
    [manifest.data, id],
  );
  const content = settingsContent({ tool, providerId, panels, connections, toolActive: state === 'active', hasKey });

  if (tool.source === 'core') {
    return (
      <p className="text-sm text-muted-foreground" data-testid={`tool-panel-${id}`}>
        Part of ProjectZTR: always on, nothing to connect.
      </p>
    );
  }

  const title = inRow ? (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-sm font-medium">{tool.name}</span>
      <StatusDot status={row} />
    </div>
  ) : null;

  const add = (
    <Button
      variant={inRow ? 'outline' : 'primary'}
      size="sm"
      disabled={install.isPending}
      onClick={() =>
        install.mutate(
          { input: { id }, idempotencyKey: newKey() },
          {
            onSuccess: (r) => {
              if (r.note) toast.error(r.note);
              // Without a mailbox it is added only: the button below says what comes next.
              if (r.state === 'active' && !membership.needsMailbox) {
                toast.success(`${tool.name} is connected.`);
                markConnected();
              }
            },
            onError: (e) => toast.error(errorText(e)),
          },
        )
      }
    >
      {install.isPending ? 'Adding...' : inRow ? 'Add' : `Add ${tool.name}`}
    </Button>
  );

  const why = recommendedWhy ? (
    <p className="text-sm text-secondary-foreground" data-testid="tool-recommended-why">
      <Badge variant="primary" appearance="light" size="sm" className="me-2">
        Recommended
      </Badge>
      {recommendedWhy}
    </p>
  ) : null;

  const footer = (controls: ProviderControls) => (
    <>
      {content.available && !controls.gated ? (
        <Button
          size="sm"
          variant={controls.needsSettings ? 'primary' : 'outline'}
          className="max-lg:h-9 max-lg:min-w-9"
          disabled={controls.busy}
          onClick={() => setSettingsOpen(true)}
          data-testid={`tool-settings-${id}`}
          aria-label={inRow ? `${tool.name} settings` : undefined}
        >
          <Settings animated={false} />
          {/* A line keeps room for the tool's name: next to Connect, and on a phone, the icon is enough. */}
          {inRow && connection?.state !== 'active' ? null : <span className={inRow ? 'max-sm:hidden' : undefined}>Settings</span>}
        </Button>
      ) : null}
      {inRow ? null : (
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" data-testid="provider-checked-at">
          {controls.checkedAt ? `Checked ${controls.checkedAt.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : null}
        </span>
      )}
      <ToolMenu tool={tool} state={state} reason={reason} name={name} controls={controls} inRow={inRow} />
    </>
  );

  return (
    <div className={inRow ? undefined : 'flex flex-col gap-4'} data-testid={`tool-panel-${id}`} data-tour={`tool-${id}`}>
      {inRow ? null : why}
      {/* A tool with nothing to set still says how it is doing. */}
      {!inRow && !content.available && content.status ? <StatusLine view={content.status.view} toolId={id} /> : null}
      {membership.needsMailbox && connection?.state === 'active' ? (
        <Button size="sm" className="self-start" asChild>
          <Link href={withReturnTo('/settings/tools/mailboxes', returnTo)}>Connect a mailbox</Link>
        </Button>
      ) : null}
      {!installed ? (
        inRow ? (
          <div className="flex flex-col gap-2 px-3 py-2.5">
            <div className="flex min-w-0 items-center gap-3">
              <div className="min-w-0 flex-1">{title}</div>
              {add}
            </div>
            {why}
          </div>
        ) : (
          <div className="flex flex-col items-start gap-3">
            <p className="text-sm text-secondary-foreground">{`Add ${tool.name} first, then connect ${name} here.`}{comesWith ? ` ${comesWith}` : ''}</p>
            {add}
          </div>
        )
      ) : status.isError ? (
        <PanelError error={status.error} title="Couldn't load this tool" />
      ) : !inRow && !status.data ? (
        <Skeleton className="h-32 w-full" />
      ) : (
        <ProviderCards
          toolId={id}
          providers={status.data?.providers ?? tool.providers}
          connections={connections}
          recommendedProviderId={tool.recommendedProviderId}
          settingsSchema={tool.settingsSchema}
          submitLabel="Check & connect"
          onlyProviderId={providerId}
          openProviderId={providerId}
          layout={inRow ? 'row' : 'bare'}
          rowTitle={title}
          footer={footer}
          onChecking={onChecking}
          newPermissions={waits ? (newPermissions ?? []) : null}
          onChange={(v) => {
            if (v.state === 'active') markConnected();
          }}
        />
      )}

      {id === MAILBOX_PROVIDERS_TOOL && !inRow && state === 'active' && connection?.state === 'active' ? <ProvisionPanel providerId={providerId} name={name} /> : null}

      {/* The risk of using the tool, next to connecting it; the settings dialog shows it too. */}
      {installed && connection?.state !== 'active'
        ? content.warnings.map((w) => <PanelWarning key={w} warning={w} className={inRow ? 'px-3 pb-2.5' : undefined} />)
        : null}

      {waits ? (
        <div className={inRow ? 'px-3 pb-2.5' : undefined}>
          <Alert variant="warning" appearance="light">
            <AlertIcon>
              <Info animated={false} />
            </AlertIcon>
            <AlertContent>
              <AlertDescription>{`${tool.name} asks for new permissions${permissionList(newPermissions)}. Press Connect to allow them.`}</AlertDescription>
            </AlertContent>
          </Alert>
        </div>
      ) : null}

      {installed && state === 'needs_key' && reason === AI_KEY_REQUIRED ? (
        <Alert variant="warning" appearance="light">
          <AlertIcon>
            <Info animated={false} />
          </AlertIcon>
          <AlertContent>
            <AlertDescription>
              {'This tool runs on the in-app AI key. '}
              <Link className="text-primary-accent underline" href="/settings/workspace#ai">
                Add the AI key
              </Link>
              {' under Workspace to turn it on.'}
            </AlertDescription>
          </AlertContent>
        </Alert>
      ) : null}

      {content.available ? (
        <ToolSettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} tool={tool} providerId={providerId} name={name} logo={logo} content={content} />
      ) : null}
    </div>
  );
}
