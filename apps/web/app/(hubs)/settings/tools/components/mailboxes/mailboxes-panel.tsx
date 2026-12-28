'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardToolbar } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useRunAction } from '@/lib/ztr/query';
import { errorText, formatDate, newKey } from '../../../components/util';
import { useReturnTo, withReturnTo } from '../../../components/return-to';
import type { Mailbox } from '../catalog';
import { MAILBOX_PROVIDERS_TOOL } from '../mailbox-providers/data';
import { ConnectDialog } from './connect-dialog';
import { OAuthConnect, useOAuthAuthorize, type OAuthProvider } from './gmail-connect';
import { WarmupRow, useWarmupProvider } from './warmup-row';

/** Notes shown with the mailboxes, exact. */
const CHANNEL_NOTES = [
  'Google and Microsoft sign-in need your own app registration. An app password works without one.',
  'Microsoft turns off password sign-in for sending by default from the end of December 2026.',
] as const;

interface DnsReport {
  mx: boolean;
  spf: 'pass' | 'missing' | 'invalid';
  dmarc: 'pass' | 'missing' | 'invalid';
  issues: string[];
}
interface Health {
  gmail?: 'ok' | 'failed';
  graph?: 'ok' | 'failed';
  smtp?: 'ok' | 'failed';
  imap?: 'ok' | 'failed';
  dns?: DnsReport;
  checkedAt?: string;
  lastError?: string | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function healthOf(v: unknown): Health {
  if (!isObj(v)) return {};
  const h: Health = {};
  if (v.gmail === 'ok' || v.gmail === 'failed') h.gmail = v.gmail;
  if (v.graph === 'ok' || v.graph === 'failed') h.graph = v.graph;
  if (v.smtp === 'ok' || v.smtp === 'failed') h.smtp = v.smtp;
  if (v.imap === 'ok' || v.imap === 'failed') h.imap = v.imap;
  if (typeof v.checkedAt === 'string') h.checkedAt = v.checkedAt;
  if (typeof v.lastError === 'string') h.lastError = v.lastError;
  const d = v.dns;
  if (isObj(d)) {
    h.dns = {
      mx: d.mx === true,
      spf: d.spf === 'pass' || d.spf === 'invalid' ? d.spf : 'missing',
      dmarc: d.dmarc === 'pass' || d.dmarc === 'invalid' ? d.dmarc : 'missing',
      issues: Array.isArray(d.issues) ? d.issues.filter((i): i is string => typeof i === 'string') : [],
    };
  }
  return h;
}

/** What to change in DNS for one issue reported by the mailbox check. */
function fixFor(issue: string, domain: string): string {
  if (/no MX record/i.test(issue)) {
    return `Add an MX record for ${domain} that points at your email provider's mail server (your provider's setup page lists it).`;
  }
  if (/SPF records;/i.test(issue)) {
    return `Merge the SPF records of ${domain} into one TXT record that starts with "v=spf1", then delete the others.`;
  }
  if (/no SPF record/i.test(issue)) {
    return `Add a TXT record on ${domain}: "v=spf1 include:<your provider's SPF domain> ~all".`;
  }
  if (/invalid DMARC/i.test(issue)) {
    return `Replace the TXT records on _dmarc.${domain} with exactly one, for example "v=DMARC1; p=none".`;
  }
  if (/no DMARC record/i.test(issue)) {
    return `Add a TXT record on _dmarc.${domain}: "v=DMARC1; p=none" (you can tighten the policy later).`;
  }
  return 'Ask whoever manages your DNS to correct this record, then press Check again.';
}

const RESULT_VARIANT = { pass: 'success', ok: 'success', missing: 'destructive', invalid: 'destructive', failed: 'destructive' } as const;

function Result({ label, value }: { label: string; value: keyof typeof RESULT_VARIANT | undefined }) {
  return (
    <span className="flex items-center gap-1.5 text-sm">
      {label}
      <Badge variant={value ? RESULT_VARIANT[value] : 'outline'} appearance="light" size="sm">
        {value ?? 'not checked'}
      </Badge>
    </span>
  );
}

function MailboxCard({ mailbox: m, warmup }: { mailbox: Mailbox; warmup: { id: string | null; title: string } | null }) {
  const health = healthOf(m.health);
  const domain = m.address.split('@')[1] ?? m.address;
  const [cap, setCap] = useState(String(m.dailyCap));
  const check = useRunAction('mailboxes.check');
  const pause = useRunAction('mailboxes.pause');
  const resume = useRunAction('mailboxes.resume');
  const updateCap = useRunAction('mailboxes.update_cap');
  const isGmail = m.kind === 'gmail';
  const isMicrosoft = m.kind === 'microsoft';
  const reconnect = useOAuthAuthorize(isMicrosoft ? 'microsoft' : 'google');
  const onError = (e: unknown) => toast.error(errorText(e));
  const busy = check.isPending || pause.isPending || resume.isPending || updateCap.isPending;
  const issues = health.dns?.issues ?? [];

  return (
    <Card aria-label={m.address} data-testid={`mailbox-${m.id}`}>
      <CardHeader className="min-h-12 py-3">
        <CardTitle className="min-w-0 break-words text-sm">
          {m.displayName ? `${m.displayName} · ` : ''}
          {m.address}
        </CardTitle>
        <CardToolbar>
          <Badge variant={m.status === 'active' ? 'success' : m.status === 'paused' ? 'warning' : 'destructive'} appearance="light">
            {m.status === 'needs_reauth' ? 'Needs reconnect' : m.status === 'active' ? 'Connected' : m.status === 'paused' ? 'Paused' : 'Disconnected'}
          </Badge>
        </CardToolbar>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 py-4">
        <div className="flex flex-wrap gap-4">
          {isGmail ? (
            <Result label="Gmail" value={health.gmail} />
          ) : isMicrosoft ? (
            <Result label="Microsoft 365" value={health.graph} />
          ) : (
            <>
              <Result label="SMTP" value={health.smtp} />
              <Result label="IMAP" value={health.imap} />
            </>
          )}
          <Result label="MX" value={health.dns ? (health.dns.mx ? 'pass' : 'missing') : undefined} />
          <Result label="SPF" value={health.dns?.spf} />
          <Result label="DMARC" value={health.dns?.dmarc} />
        </div>
        <p className="text-xs text-muted-foreground">
          Last checked {formatDate(health.checkedAt)} · last sync {formatDate(m.lastSyncedAt)}
        </p>
        {health.lastError ? <p className="break-words text-sm text-destructive">{health.lastError}</p> : null}
        {warmup ? <WarmupRow mailboxId={m.id} provider={warmup} /> : null}
        {m.status === 'needs_reauth' ? (
          <div className="flex flex-wrap items-center gap-3 rounded-md border border-destructive/40 p-3 text-sm" role="alert">
            <p className="flex-1">
              The {isMicrosoft ? 'Microsoft' : 'Google'} sign-in for this mailbox expired or was revoked. Sending and reply detection are
              stopped until you reconnect it.
            </p>
            <Button variant="primary" size="sm" disabled={reconnect.pending} onClick={() => reconnect.authorize(isMicrosoft ? m.address : undefined)}>
              Reconnect
            </Button>
          </div>
        ) : null}
        {issues.length > 0 ? (
          <div className="flex flex-col gap-2">
            <h4 className="text-sm font-medium">What to fix</h4>
            <ul className="flex flex-col gap-2" aria-label="DNS issues">
              {issues.map((issue, i) => (
                <li key={i} className="rounded-md border border-border p-3 text-sm">
                  <p className="text-foreground">{issue}</p>
                  <p className="mt-1 text-secondary-foreground" data-testid="dns-fix">
                    Fix: {fixFor(issue, domain)}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`cap-${m.id}`}>Daily cap</Label>
            <Input id={`cap-${m.id}`} className="w-28" inputMode="numeric" value={cap} onChange={(e) => setCap(e.target.value.replace(/\D/g, ''))} />
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={busy || cap === '' || Number(cap) === m.dailyCap}
            onClick={() =>
              updateCap.mutate(
                { input: { id: m.id, dailyCap: Number(cap) }, idempotencyKey: newKey() },
                { onSuccess: () => toast.success('Daily cap saved'), onError },
              )
            }
          >
            Save cap
          </Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => check.mutate({ input: { id: m.id }, idempotencyKey: newKey() }, { onError })}>
            {check.isPending ? 'Checking...' : 'Check'}
          </Button>
          {m.status === 'paused' ? (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => resume.mutate({ input: { id: m.id }, idempotencyKey: newKey() }, { onError })}>
              Resume
            </Button>
          ) : m.status === 'active' ? (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => pause.mutate({ input: { id: m.id }, idempotencyKey: newKey() }, { onError })}>
              Pause
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * The mailboxes row, expanded in place: each mailbox with its checks, cap and warm-up, then the
 * ways to connect one (app password in the standard dialog; Google or Microsoft sign-in, which
 * leaves for the provider and comes back to this row with `?connected=` or `?oauth_error=`).
 */
export function MailboxesPanel({ mailboxes }: { mailboxes: readonly Mailbox[] }) {
  const warmup = useWarmupProvider();
  const { markConnected, returnTo } = useReturnTo();
  const [dialog, setDialog] = useState(false);
  const [signIn, setSignIn] = useState<OAuthProvider | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  // Google or Microsoft redirect back here with ?connected=<address> or ?oauth_error=<code>.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const connected = q.get('connected');
    const failed = q.get('oauth_error');
    if (connected) {
      toast.success(`Connected ${connected}`);
      markConnected();
    } else if (failed) toast.error(`The sign-in did not complete (${failed}).`);
    if (connected || failed) {
      q.delete('connected');
      q.delete('oauth_error');
      const rest = q.toString();
      window.history.replaceState(null, '', `${window.location.pathname}${rest ? `?${rest}` : ''}`);
    }
  }, [markConnected]);

  return (
    <div className="flex flex-col gap-4 p-4" data-testid="mailboxes-panel" data-tour="tool-mailboxes">
      {mailboxes.length === 0 ? <p className="text-sm text-muted-foreground">No mailbox yet. Connect one to send and receive email.</p> : null}
      <div className="grid gap-4 xl:grid-cols-2">
        {mailboxes.map((m) => (
          <MailboxCard key={m.id} mailbox={m} warmup={warmup} />
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button ref={trigger} variant="primary" size="sm" onClick={() => setDialog(true)}>
          Connect a mailbox with an app password
        </Button>
        <Button variant="outline" size="sm" aria-expanded={signIn === 'google'} onClick={() => setSignIn((s) => (s === 'google' ? null : 'google'))}>
          Sign in with Google
        </Button>
        <Button variant="outline" size="sm" aria-expanded={signIn === 'microsoft'} onClick={() => setSignIn((s) => (s === 'microsoft' ? null : 'microsoft'))}>
          Sign in with Microsoft 365
        </Button>
      </div>
      {mailboxes.length === 0 ? (
        <p className="text-sm text-secondary-foreground" data-testid="mailboxes-get-one">
          No mailbox for this yet?{' '}
          <Link href={withReturnTo(`/settings/tools?group=${MAILBOX_PROVIDERS_TOOL}`, returnTo)} className="text-primary-accent underline">
            Get one from a mailbox provider
          </Link>
        </p>
      ) : null}
      {signIn ? <OAuthConnect key={signIn} provider={signIn} onClose={() => setSignIn(null)} /> : null}
      <ul className="flex flex-col gap-1 text-sm text-secondary-foreground" aria-label="Notes" data-testid="channel-notes">
        {CHANNEL_NOTES.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
      <ConnectDialog
        open={dialog}
        onOpenChange={(o) => {
          setDialog(o);
          if (!o) requestAnimationFrame(() => trigger.current?.focus());
        }}
      />
    </div>
  );
}
