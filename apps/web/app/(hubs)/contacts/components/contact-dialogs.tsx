'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { PersonTimeline } from '@/components/hub/person-timeline';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import DialogContent, { Dialog, DialogBody, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useRunAction } from '@/lib/ztr/query';
import { errorMessage, personName, type PersonView } from './format';

/** The suppressions "Do not contact" records: every address the person has, on its channels. */
function suppressionsFor(person: Pick<PersonView, 'contactPoints'>): { channel: 'email' | 'whatsapp' | 'voice' | 'telegram' | 'linkedin'; address: string }[] {
  const out: { channel: 'email' | 'whatsapp' | 'voice' | 'telegram' | 'linkedin'; address: string }[] = [];
  for (const c of person.contactPoints) {
    if (c.kind === 'email') out.push({ channel: 'email', address: c.value });
    else if (c.kind === 'phone') out.push({ channel: 'whatsapp', address: c.value }, { channel: 'voice', address: c.value });
    else if (c.platform === 'telegram' || c.platform === 'linkedin') out.push({ channel: c.platform, address: c.value });
  }
  return out;
}

/** Do not contact (`suppression.add`, reason manual) for every address of the person. */
export function SuppressDialog({ open, onOpenChange, person }: { open: boolean; onOpenChange: (o: boolean) => void; person: PersonView }) {
  const suppress = useRunAction('suppression.add');
  const targets = suppressionsFor(person);
  const shown = Array.from(new Set(targets.map((t) => t.address)));

  async function submit() {
    try {
      for (const t of targets) await suppress.mutateAsync({ input: { channel: t.channel, address: t.address, reason: 'manual' } });
      onOpenChange(false);
      toast.success(`${personName(person)} will not be contacted`);
    } catch (e) {
      toast.error(errorMessage(e, 'Could not save Do not contact'));
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Do not contact {personName(person)}?</AlertDialogTitle>
          <AlertDialogDescription className="break-words">
            {shown.length > 0
              ? `Nothing will be sent to ${shown.join(', ')} until this is lifted.`
              : 'This contact has no email, phone or messaging address to block.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button type="button" variant="destructive" disabled={targets.length === 0 || suppress.isPending} onClick={() => void submit()}>
            Do not contact
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * Erase a person (`privacy.erase_person`), confirmed by typing their name. Browser-only by the
 * owner's decision: MCP cannot reach it.
 */
export function EraseDialog({
  open,
  onOpenChange,
  person,
  onErased,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  person: PersonView;
  onErased?: () => void;
}) {
  const erase = useRunAction('privacy.erase_person');
  const [typed, setTyped] = useState('');
  const name = personName(person);

  async function submit() {
    if (typed.trim() !== name.trim()) return;
    try {
      await erase.mutateAsync({ input: { personId: person.id } });
      onOpenChange(false);
      toast.success('Erasure started');
      onErased?.();
    } catch (e) {
      toast.error(errorMessage(e, 'Could not erase'));
    }
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(o) => {
        if (!o) setTyped('');
        onOpenChange(o);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">Erase {name}?</AlertDialogTitle>
          <AlertDialogDescription>
            This permanently removes the contact&apos;s data. Only a suppression record stays, so they are never contacted again. It
            cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="erase-confirm" className="break-words">
            Type the name to confirm: <bdi>{name}</bdi>
          </Label>
          <Input id="erase-confirm" dir="auto" value={typed} autoComplete="off" onChange={(e) => setTyped(e.target.value)} />
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button type="button" variant="destructive" disabled={typed.trim() !== name.trim() || erase.isPending} onClick={() => void submit()}>
            Erase permanently
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** The whole history of one contact (`people.timeline`, paged) in the standard centered modal. */
export function HistoryDialog({ open, onOpenChange, person }: { open: boolean; onOpenChange: (o: boolean) => void; person: PersonView }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="break-words">History of {personName(person)}</DialogTitle>
        </DialogHeader>
        <DialogBody className="max-h-[70vh] overflow-y-auto">{open && <PersonTimeline personId={person.id} />}</DialogBody>
      </DialogContent>
    </Dialog>
  );
}
