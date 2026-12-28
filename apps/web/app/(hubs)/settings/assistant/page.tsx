'use client';

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { CopyButton } from '../../../connect/copy-button';
import { Guides } from '../../../connect/connect-steps';
import { ConnectedAssistants } from './components/connected-assistants';
import { ASSISTANT_INSTRUCTION, useMcpAddress } from './components/mcp-address';

/**
 * Settings → AI assistant: the one MCP address and a copy action. Copying is not connecting: an
 * assistant shows as allowed only after it signed in and the person allowed it.
 */
export default function AssistantPage() {
  const url = useMcpAddress();
  return (
    <Card data-tour="mcp-connect" className="max-w-3xl">
      <CardHeader>
        <CardTitle>Connect your AI assistant</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <p className="text-sm text-secondary-foreground">{ASSISTANT_INSTRUCTION}</p>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="mcp-address" className="text-sm font-medium">
            Your address
          </label>
          {url === null ? (
            <Skeleton className="h-9 w-full max-w-xl" />
          ) : (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input
                id="mcp-address"
                readOnly
                value={url}
                data-testid="mcp-url"
                className="font-mono sm:max-w-xl"
                onFocus={(e) => e.currentTarget.select()}
              />
              <CopyButton text={url} label="Copy address" variant="primary" />
            </div>
          )}
          <Dialog>
            <DialogTrigger asChild>
              <button type="button" className="mt-1 cursor-pointer self-start text-sm font-medium text-primary-accent hover:underline">
                Steps for each assistant
              </button>
            </DialogTrigger>
            {/* The title and the close button stay; the guides scroll under them. */}
            <DialogContent className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-2xl rounded-lg">
              <DialogHeader className="pe-8">
                <DialogTitle className="leading-snug">Steps for each assistant</DialogTitle>
                <DialogDescription>Open the one you use and follow its steps.</DialogDescription>
              </DialogHeader>
              <DialogBody className="-mx-1 flex min-h-0 flex-col gap-8 overflow-y-auto px-1 py-1">
                {url === null ? <Skeleton className="h-60 w-full shrink-0" data-testid="guides-loading" /> : <Guides address={url} />}
              </DialogBody>
            </DialogContent>
          </Dialog>
        </div>
        <ConnectedAssistants />
        <Accordion type="single" collapsible variant="outline">
          <AccordionItem value="help">
            <AccordionTrigger className="py-3 text-sm">Help</AccordionTrigger>
            <AccordionContent className="flex flex-col gap-2 pb-4 text-sm text-secondary-foreground">
              <p>Your assistant opens a ProjectZTR sign-in page the first time it connects. Sign in as yourself and allow access.</p>
              <p>Nothing is sent and nothing is paid for until it passes the sending and approval rules you set here.</p>
              <p>
                If the assistant cannot open a sign-in page, the workspace owner can create an operator key under Workspace, ProjectZTR
                API keys, and give it to the assistant as a bearer token. The key acts as the owner, so keep it secret.
              </p>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </CardContent>
    </Card>
  );
}
