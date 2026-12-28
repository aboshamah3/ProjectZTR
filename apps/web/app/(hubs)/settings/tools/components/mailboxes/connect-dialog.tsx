'use client';

import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import DialogContent, { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { api } from '@/lib/ztr/api';
import { useQueryClient } from '@tanstack/react-query';
import { credentialName, errorText, newKey } from '../../../components/util';

interface Endpoint {
  host: string;
  port: string;
  secure: boolean;
}

const SMTP_DEFAULT: Endpoint = { host: '', port: '465', secure: true };
const IMAP_DEFAULT: Endpoint = { host: '', port: '993', secure: true };

function EndpointFields({ label, value, onChange }: { label: 'SMTP' | 'IMAP'; value: Endpoint; onChange: (v: Endpoint) => void }) {
  const id = label.toLowerCase();
  return (
    <fieldset className="grid grid-cols-[1fr_6rem] gap-3 rounded-lg border border-border p-3">
      <legend className="px-1 text-sm font-medium">{label} server</legend>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-host`}>{label} host</Label>
        <Input id={`${id}-host`} value={value.host} onChange={(e) => onChange({ ...value, host: e.target.value })} required />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-port`}>{label} port</Label>
        <Input
          id={`${id}-port`}
          inputMode="numeric"
          value={value.port}
          onChange={(e) => onChange({ ...value, port: e.target.value.replace(/\D/g, '') })}
          required
        />
      </div>
      <div className="col-span-2 flex items-center gap-2">
        <Switch id={`${id}-secure`} checked={value.secure} onCheckedChange={(secure) => onChange({ ...value, secure })} />
        <Label htmlFor={`${id}-secure`}>Use TLS</Label>
      </div>
    </fieldset>
  );
}

/** Connect an SMTP/IMAP mailbox: the app password goes to `credentials.set`, then `mailboxes.connect`. */
export function ConnectDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const qc = useQueryClient();
  const [address, setAddress] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [smtp, setSmtp] = useState<Endpoint>(SMTP_DEFAULT);
  const [imap, setImap] = useState<Endpoint>(IMAP_DEFAULT);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = (o: boolean) => {
    if (!o) setPassword(''); // never keep the secret around
    onOpenChange(o);
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setPending(true);
    const secret = password;
    setPassword('');
    try {
      const name = credentialName('mailbox', address.trim());
      await api.run('credentials.set', {
        name,
        kind: 'smtp_imap',
        value: secret,
        meta: { address: address.trim(), smtpHost: smtp.host.trim(), imapHost: imap.host.trim(), ...(username.trim() ? { username: username.trim() } : {}) },
      });
      await api.run(
        'mailboxes.connect',
        {
          address: address.trim(),
          ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
          ...(username.trim() ? { username: username.trim() } : {}),
          smtp: { host: smtp.host.trim(), port: Number(smtp.port), secure: smtp.secure },
          imap: { host: imap.host.trim(), port: Number(imap.port), secure: imap.secure },
          credentialName: name,
        },
        { idempotencyKey: newKey() },
      );
      toast.success(`${address.trim()} connected`);
      setAddress('');
      setDisplayName('');
      setUsername('');
      setSmtp(SMTP_DEFAULT);
      setImap(IMAP_DEFAULT);
      onOpenChange(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setPending(false);
      void qc.invalidateQueries({ queryKey: ['action'] });
    }
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto" data-testid="mailbox-dialog">
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>Connect a mailbox</DialogTitle>
            <DialogDescription>Use an app password from your email provider, not your normal password.</DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mb-address">Email address</Label>
              <Input id="mb-address" type="email" value={address} onChange={(e) => setAddress(e.target.value)} required />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mb-name">Sender name</Label>
              <Input id="mb-name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mb-user">Login name (if different from the address)</Label>
              <Input id="mb-user" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
            </div>
            <EndpointFields label="SMTP" value={smtp} onChange={setSmtp} />
            <EndpointFields label="IMAP" value={imap} onChange={setImap} />
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mb-password">App password</Label>
              <Input
                id="mb-password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            {error ? (
              <p className="text-sm text-destructive" role="alert">
                {error}
              </p>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={pending}>
              Connect
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
