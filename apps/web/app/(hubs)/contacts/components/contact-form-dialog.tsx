'use client';

import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Alert, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import DialogContent, {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useRunAction } from '@/lib/ztr/query';
import { errorMessage, textOf, type PersonView } from './format';

/** The fields the form edits (`people.update`), in display order: the person page's editable fields. */
const EDIT_FIELDS: readonly { key: string; label: string; type?: string }[] = [
  { key: 'name', label: 'Name' },
  { key: 'title', label: 'Title' },
  { key: 'company', label: 'Company' },
  { key: 'domain', label: 'Website' },
  { key: 'linkedin_url', label: 'LinkedIn', type: 'url' },
  { key: 'country', label: 'Country' },
  { key: 'city', label: 'City' },
];

type Values = Record<string, string>;

function initialValues(person: PersonView | null): Values {
  const v: Values = { email: '', phone: '' };
  for (const f of EDIT_FIELDS) v[f.key] = person ? textOf(person.values[f.key]) : '';
  return v;
}

/**
 * Add or edit a contact in the standard centered modal. Add (`people.create`) needs one of name,
 * email, phone or company; an existing person with the same email or phone is reused. Edit saves
 * the changed fields with `people.update` (each a locked, human edit) and adds a new email or phone
 * with `people.contact_points.add`. Closing with unsaved changes asks first, inside this dialog.
 */
export function ContactFormDialog({
  open,
  onOpenChange,
  person = null,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The person to edit; none = add a contact. */
  person?: PersonView | null;
  /** After a save, with the person's id. */
  onSaved?: (personId: string) => void;
}) {
  const create = useRunAction('people.create');
  const update = useRunAction('people.update');
  const addPoint = useRunAction('people.contact_points.add');
  const [values, setValues] = useState<Values>(() => initialValues(person));
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editing = person !== null;
  const start = initialValues(person);
  const dirty = Object.keys(values).some((k) => (values[k] ?? '').trim() !== (start[k] ?? '').trim());
  const pending = create.isPending || update.isPending || addPoint.isPending;

  // A fresh form each time the dialog opens (or opens on another person).
  useEffect(() => {
    if (open) {
      setValues(initialValues(person));
      setConfirmDiscard(false);
      setError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, person?.id]);

  const set = (k: string, v: string) => {
    setValues((prev) => ({ ...prev, [k]: v }));
    setConfirmDiscard(false);
  };
  const t = (k: string) => (values[k] ?? '').trim();
  const canAdd = t('name') !== '' || t('email') !== '' || t('phone') !== '' || t('company') !== '';

  function requestClose(o: boolean) {
    if (o) return onOpenChange(true);
    if (dirty && !pending) {
      setConfirmDiscard(true);
      return;
    }
    onOpenChange(false);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      if (!editing) {
        if (!canAdd) return;
        const fields: Record<string, string> = {};
        for (const f of EDIT_FIELDS) if (f.key !== 'title' && f.key !== 'company' && t(f.key) !== '') fields[f.key] = t(f.key);
        const r = await create.mutateAsync({
          input: {
            ...(t('email') ? { emails: [t('email')] } : {}),
            ...(t('phone') ? { phones: [t('phone')] } : {}),
            ...(Object.keys(fields).length > 0 ? { fields } : {}),
            ...(t('title') ? { title: t('title') } : {}),
            ...(t('company') ? { organization: { name: t('company') } } : {}),
          },
        });
        if (!r.created) toast.message('This contact already exists; it is shown below');
        else toast.success('Contact added');
        onOpenChange(false);
        onSaved?.(r.personId);
        return;
      }
      const changed: Record<string, string> = {};
      for (const f of EDIT_FIELDS) if (t(f.key) !== '' && t(f.key) !== (start[f.key] ?? '').trim()) changed[f.key] = t(f.key);
      if (Object.keys(changed).length > 0) await update.mutateAsync({ input: { personId: person.id, fields: changed } });
      if (t('email')) await addPoint.mutateAsync({ input: { personId: person.id, kind: 'email', value: t('email') } });
      if (t('phone')) await addPoint.mutateAsync({ input: { personId: person.id, kind: 'phone', value: t('phone') } });
      toast.success('Contact saved');
      onOpenChange(false);
      onSaved?.(person.id);
    } catch (err) {
      setError(errorMessage(err, editing ? 'Could not save the contact' : 'Could not add the contact'));
    }
  }

  const field = (key: string, label: string, opts: { type?: string; max?: number; autoFocus?: boolean } = {}) => (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={`contact-${key}`}>{label}</Label>
      <Input
        id={`contact-${key}`}
        type={opts.type ?? 'text'}
        dir="auto"
        maxLength={opts.max ?? 500}
        autoFocus={opts.autoFocus}
        value={values[key] ?? ''}
        onChange={(e) => set(key, e.target.value)}
      />
    </div>
  );

  // Opened from page state, not a Radix trigger: without this, closing drops focus on the body.
  const opener = useRef<HTMLElement | null>(null);

  return (
    <Dialog open={open} onOpenChange={requestClose}>
      <DialogContent
        className="max-w-lg"
        onOpenAutoFocus={() => {
          opener.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
        }}
        onCloseAutoFocus={(e) => {
          const el = opener.current;
          opener.current = null;
          if (el?.isConnected) {
            e.preventDefault();
            el.focus();
          }
        }}
      >
        <form onSubmit={submit} noValidate={false}>
          <DialogHeader>
            <DialogTitle>{editing ? 'Edit contact' : 'Add contact'}</DialogTitle>
            <DialogDescription>
              {editing
                ? 'Your edits are kept: later imports and tools do not overwrite them.'
                : 'Give at least a name, an email, a phone or a company. Someone with the same email or phone is reused, never duplicated.'}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4">
            {/* No autoFocus: Radix focuses this first field itself, after noting what opened the dialog. */}
            {field('name', 'Name')}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {field('email', editing ? 'Add an email' : 'Email', { type: 'email', max: 320 })}
              {field('phone', editing ? 'Add a phone' : 'Phone', { type: 'tel', max: 64 })}
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {field('title', 'Title')}
              {field('company', 'Company')}
            </div>
            {editing && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {EDIT_FIELDS.filter((f) => !['name', 'title', 'company'].includes(f.key)).map((f) => (
                  <div key={f.key}>{field(f.key, f.label, { type: f.type })}</div>
                ))}
              </div>
            )}
            {error && (
              <Alert variant="destructive" appearance="light" role="alert">
                <AlertTitle>{error}</AlertTitle>
              </Alert>
            )}
            {confirmDiscard && (
              <Alert variant="warning" appearance="light" role="alert" data-testid="discard-confirm">
                <AlertTitle className="flex flex-wrap items-center gap-2">
                  <span className="me-auto">Discard your changes?</span>
                  <Button type="button" size="sm" variant="outline" onClick={() => setConfirmDiscard(false)}>
                    Keep editing
                  </Button>
                  <Button type="button" size="sm" variant="destructive" onClick={() => onOpenChange(false)}>
                    Discard
                  </Button>
                </AlertTitle>
              </Alert>
            )}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => requestClose(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || (editing ? !dirty : !canAdd)}>
              {editing ? 'Save' : 'Add contact'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
