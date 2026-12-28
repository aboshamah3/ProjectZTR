'use client';

import { useEffect, useId, useState } from 'react';
import { Ban, Eye, MoreHorizontal, Pencil, Trash2, Trophy } from 'pulsoicon-react';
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
import DialogContent, { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useDealWritesContext, type Deal, type Stage } from './deals-data';

/** What the edit and delete controls need of a deal (a list row or `deals.get`). */
export interface EditableDeal {
  id: string;
  stageId: string;
  title: string;
  valueCents: number | null;
  currency: string | null;
}

/** The first won and the first lost stage, for "Mark won" and "Mark lost". */
function closingStages(stages: Stage[]): { won: Stage | undefined; lost: Stage | undefined } {
  return { won: stages.find((s) => s.kind === 'won'), lost: stages.find((s) => s.kind === 'lost') };
}

const centsText = (c: number | null) => (c == null ? '' : (c / 100).toFixed(c % 100 === 0 ? 0 : 2));

/** "1,250.50" or "1250.5" to cents; null for an empty field; NaN when it is not an amount. */
function parseAmount(text: string): number | null {
  const t = text.replace(/[,\s]/g, '').trim();
  if (t === '') return null;
  if (!/^\d+(\.\d{0,2})?$/.test(t)) return Number.NaN;
  return Math.round(Number(t) * 100);
}

/** Edit a deal's title and value (`deals.update`), in the standard centered modal. */
export function EditDealDialog({ deal, open, onOpenChange }: { deal: EditableDeal; open: boolean; onOpenChange: (open: boolean) => void }) {
  const writes = useDealWritesContext();
  const id = useId();
  const [title, setTitle] = useState(deal.title);
  const [amount, setAmount] = useState(centsText(deal.valueCents));
  const [currency, setCurrency] = useState(deal.currency ?? 'USD');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!open) return;
    setTitle(deal.title);
    setAmount(centsText(deal.valueCents));
    setCurrency(deal.currency ?? 'USD');
    setError(null);
  }, [open, deal.title, deal.valueCents, deal.currency]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const t = title.trim();
    if (!t) return setError('Give the deal a name.');
    const cents = parseAmount(amount);
    if (Number.isNaN(cents)) return setError('Enter the value as a number, like 2500 or 2500.50.');
    const cur = currency.trim().toUpperCase();
    if (cents !== null && !/^[A-Z]{3}$/.test(cur)) return setError('Use a three-letter currency code, like USD or EUR.');
    const patch: { title?: string; valueCents?: number; currency?: string } = {};
    if (t !== deal.title) patch.title = t;
    if (cents !== null && cents !== deal.valueCents) patch.valueCents = cents;
    if (cents !== null && cur !== (deal.currency ?? '')) patch.currency = cur;
    if (Object.keys(patch).length === 0) return onOpenChange(false);
    setSaving(true);
    try {
      await writes.update(deal.id, patch);
      onOpenChange(false);
    } catch {
      // The toast says why; the form stays open with what was typed.
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-testid="deal-edit-dialog">
        <form onSubmit={submit} noValidate>
          <DialogHeader>
            <DialogTitle>Edit deal</DialogTitle>
            <DialogDescription>The deal&apos;s name and value. Change the stage from its stage badge.</DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-title`}>Deal name</Label>
              <Input id={`${id}-title`} value={title} maxLength={500} onChange={(e) => setTitle(e.target.value)} dir="auto" />
            </div>
            <div className="grid grid-cols-[1fr_6rem] gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${id}-value`}>Value</Label>
                <Input id={`${id}-value`} inputMode="decimal" value={amount} placeholder="No value yet" onChange={(e) => setAmount(e.target.value)} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${id}-currency`}>Currency</Label>
                <Input id={`${id}-currency`} value={currency} maxLength={3} onChange={(e) => setCurrency(e.target.value.toUpperCase())} />
              </div>
            </div>
            {error ? (
              <p className="text-sm text-destructive" role="alert">
                {error}
              </p>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** "Delete this deal?" before `deals.delete`. */
export function DeleteDealDialog({
  deal,
  name,
  open,
  onOpenChange,
  onDeleted,
}: {
  deal: EditableDeal;
  name: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted?: () => void;
}) {
  const writes = useDealWritesContext();
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent data-testid="deal-delete-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {name}?</AlertDialogTitle>
          <AlertDialogDescription>
            The deal leaves the board and the list. The contact, their messages and meetings stay.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => {
              onDeleted?.();
              void writes.remove(deal).catch(() => undefined);
            }}
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * A row's three-dots menu: Open, Edit, Mark won, Mark lost, Delete (with a confirmation). Only for
 * an owner or admin; a member gets no menu.
 */
export function DealRowMenu({
  deal,
  name,
  stages,
  onOpen,
}: {
  deal: Deal;
  name: string;
  stages: Stage[];
  onOpen: () => void;
}) {
  const writes = useDealWritesContext();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  if (!writes.canEdit) return null;
  const { won, lost } = closingStages(stages);
  const stageId = writes.moves.get(deal.id)?.to ?? deal.stageId;
  const moveTo = (to: string) => writes.move(deal, to);
  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button mode="icon" variant="ghost" size="sm" aria-label={`Actions for ${name}`} data-testid="deal-row-menu">
            <MoreHorizontal animated={false} aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-40">
          <DropdownMenuItem onSelect={onOpen}>
            <Eye animated={false} aria-hidden />
            Open
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setEditing(true)}>
            <Pencil animated={false} aria-hidden />
            Edit
          </DropdownMenuItem>
          {won ? (
            <DropdownMenuItem disabled={stageId === won.id} onSelect={() => moveTo(won.id)}>
              <Trophy animated={false} aria-hidden />
              Mark won
            </DropdownMenuItem>
          ) : null}
          {lost ? (
            <DropdownMenuItem disabled={stageId === lost.id} onSelect={() => moveTo(lost.id)}>
              <Ban animated={false} aria-hidden />
              Mark lost
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(true)}>
            <Trash2 animated={false} aria-hidden />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <EditDealDialog deal={deal} open={editing} onOpenChange={setEditing} />
      <DeleteDealDialog deal={deal} name={name} open={deleting} onOpenChange={setDeleting} />
    </>
  );
}

