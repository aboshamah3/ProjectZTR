'use client';

import Link from 'next/link';
import { BRAND } from '@ztr/sdk';
import { CONNECT_TEXT, addressReach, connectGuides, type ConnectGuide } from '@ztr/sdk/connect';
import { Logo } from '@/components/brand/logo';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Alert, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { HOME_PATH } from '@/config/home';
import { useMcpAddress } from '../(hubs)/settings/assistant/components/mcp-address';
import { CopyButton } from './copy-button';

function Command({ text }: { text: string }) {
  return (
    <div className="mt-2 flex flex-col items-start gap-2 sm:flex-row sm:items-center">
      <code className="block w-full min-w-0 rounded-md bg-muted px-3 py-2 font-mono text-xs text-foreground wrap-anywhere">{text}</code>
      <CopyButton text={text} label="Copy command" />
    </div>
  );
}

function Guide({ guide }: { guide: ConnectGuide }) {
  return (
    <AccordionItem value={guide.id}>
      <AccordionTrigger className="py-3 text-start text-sm">{guide.name}</AccordionTrigger>
      <AccordionContent className="flex flex-col gap-4 pb-4 text-sm text-secondary-foreground">
        <ol className="flex list-decimal flex-col gap-3 ps-5" aria-label={`Steps for ${guide.name}`}>
          {guide.steps.map((step) => (
            <li key={step.text}>
              {step.text}
              {step.command ? <Command text={step.command} /> : null}
            </li>
          ))}
        </ol>
        {guide.notes.length > 0 ? (
          <ul className="flex list-disc flex-col gap-1.5 ps-5" aria-label="Good to know">
            {guide.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        ) : null}
        {guide.source ? (
          <p className="text-xs text-muted-foreground">
            <a href={guide.source} target="_blank" rel="noreferrer" className="font-medium text-primary-accent hover:underline">
              Official page<span className="sr-only"> for {guide.name} (opens in a new tab)</span>
            </a>
          </p>
        ) : null}
      </AccordionContent>
    </AccordionItem>
  );
}

export function Guides({ address }: { address: string }) {
  const guides = connectGuides(address);
  const blocked = guides.filter((g) => !g.usable);
  return (
    <>
      <section className="flex flex-col gap-3" aria-labelledby="steps">
        <h2 id="steps" className="text-base font-semibold">
          Which assistant do you use?
        </h2>
        <Accordion type="single" collapsible variant="outline">
          {guides.filter((g) => g.usable).map((g) => (
            <Guide key={g.id} guide={g} />
          ))}
        </Accordion>
      </section>
      {blocked.length > 0 ? (
        <section className="flex flex-col gap-3" aria-labelledby="blocked">
          <h2 id="blocked" className="text-base font-semibold">
            Not with this address
          </h2>
          <ul className="flex flex-col divide-y divide-border rounded-lg border border-border text-sm">
            {blocked.map((g) => (
              <li key={g.id} className="flex flex-col gap-0.5 px-4 py-3">
                <span className="font-medium">{g.name}</span>
                <span className="text-muted-foreground">{CONNECT_TEXT.needsPublicHttps}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

/** The address, a copy button and the steps per assistant (the list lives in `@ztr/sdk`, connect.ts). */
export function ConnectSteps() {
  const address = useMcpAddress();
  return (
    <div className="flex min-w-0 grow flex-col">
      <header className="mx-auto flex w-full max-w-2xl flex-wrap items-center justify-between gap-3 px-4 pt-6">
        <Link href="/" aria-label="Zero-to-Revenue, home">
          <Logo size={28} />
        </Link>
        <Button asChild variant="outline">
          <Link href={HOME_PATH}>Open your workspace</Link>
        </Button>
      </header>
      <main className="mx-auto flex w-full max-w-2xl flex-col gap-8 px-4 py-8">
        <div className="flex flex-col gap-1.5">
          <h1 className="text-2xl font-semibold tracking-tight">Connect your AI assistant</h1>
          <p className="text-sm text-secondary-foreground">
            Give your assistant this address. It opens a {BRAND.name} sign-in page, where you allow it.
          </p>
        </div>
        <section className="flex flex-col gap-3">
          <label htmlFor="connect-address" className="text-sm font-medium">
            Your address
          </label>
          {address === null ? (
            <Skeleton className="h-9 w-full" />
          ) : (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input id="connect-address" readOnly value={address} className="font-mono" onFocus={(e) => e.currentTarget.select()} />
              <CopyButton text={address} label="Copy address" variant="primary" />
            </div>
          )}
          {address !== null && addressReach(address) === 'this_computer' ? (
            <Alert variant="info" appearance="light" role="note">
              <AlertTitle>{CONNECT_TEXT.onlyThisComputer}</AlertTitle>
            </Alert>
          ) : null}
        </section>
        {address === null ? <Skeleton className="h-60 w-full" /> : <Guides address={address} />}
        <section className="flex flex-col gap-3 text-sm text-secondary-foreground" aria-labelledby="then">
          <h2 id="then" className="text-base font-semibold text-foreground">
            When it is connected
          </h2>
          <p>Say this to your assistant:</p>
          <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center">
            <p className="w-full min-w-0 rounded-md bg-muted px-3 py-2 text-foreground">{CONNECT_TEXT.firstWords}</p>
            <CopyButton text={CONNECT_TEXT.firstWords} label="Copy sentence" />
          </div>
          <p>
            With the settings you start with, every campaign waits for your yes. Paid calls run without a question unless you ask
            to be asked every time. A spending limit, which you can switch on, stops what would go over it. You can
            disconnect an assistant at any time in Settings, AI assistant.
          </p>
        </section>
      </main>
    </div>
  );
}
