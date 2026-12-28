'use client';

import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { missingField, type CredentialField, type FieldValues } from '@/lib/ztr/credential-fields';
import { SecretInput } from './secret-input';

/**
 * The shared key form behind the Connect dialog and the Settings field: one input per schema
 * field, Enter or Save submits. Values live only in this component's state, are trimmed by the
 * payload builder, and are cleared after a successful save and on unmount. `onSave` resolves to
 * an error message to show inline (the form keeps the inputs so the person can paste again), or
 * null when the key was saved.
 */
export function CredentialForm({
  fields,
  onSave,
  submitLabel = 'Save',
  pendingLabel = 'Saving...',
  onCancel,
  error,
  autoFocus = false,
  footer,
  submitVariant = 'primary',
  initialValues,
}: {
  fields: CredentialField[];
  onSave: (values: FieldValues) => Promise<string | null>;
  submitLabel?: string;
  pendingLabel?: string;
  onCancel?: (() => void) | undefined;
  /** An error from outside the form (e.g. the provider check), shown under the fields. */
  error?: string | null | undefined;
  autoFocus?: boolean;
  /** Extra content on the left of the actions row (e.g. a "Get a key" link). */
  footer?: ReactNode;
  /** `outline` when another button on the page is the primary one. */
  submitVariant?: 'primary' | 'outline';
  /** Starting values of non-secret fields (e.g. a saved base URL); never a secret. */
  initialValues?: FieldValues | undefined;
}) {
  const id = useId();
  const [values, setValues] = useState<FieldValues>(() =>
    Object.fromEntries(fields.filter((f) => !f.secret && initialValues?.[f.name] !== undefined).map((f) => [f.name, initialValues![f.name]!])),
  );
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const shown = message ?? error ?? null;
  const ready = missingField(fields, values) === null;

  // Nothing typed outlives the form.
  useEffect(() => () => setValues({}), []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    // The dialog is portalled, but React still bubbles its submit to a form around the trigger.
    e.stopPropagation();
    if (pending || !ready) return;
    setPending(true);
    setMessage(null);
    let err: string | null;
    try {
      err = await onSave(values);
    } catch {
      err = 'Could not save. Try again.';
    }
    setPending(false);
    if (err === null) setValues({});
    else setMessage(err);
  }

  const errorId = `${id}-error`;
  return (
    <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4" noValidate>
      {fields.map((f, i) => {
        const inputId = `${id}-${f.name}`;
        const descId = f.description ? `${inputId}-desc` : undefined;
        const describedBy = [descId, shown ? errorId : undefined].filter(Boolean).join(' ') || undefined;
        return (
          <div key={f.name} className="flex flex-col gap-1.5">
            <Label htmlFor={inputId}>
              {f.label}
              {!f.required ? <span className="ms-1 font-normal text-muted-foreground">(optional)</span> : null}
            </Label>
            <SecretInput
              id={inputId}
              name={f.name}
              secret={f.secret}
              value={values[f.name] ?? ''}
              disabled={pending}
              invalid={shown !== null}
              aria-describedby={describedBy}
              aria-required={f.required || undefined}
              autoFocus={autoFocus && i === 0}
              placeholder={f.secret ? 'Paste here' : undefined}
              onChange={(e) => {
                const v = e.target.value;
                setValues((prev) => ({ ...prev, [f.name]: v }));
                if (message) setMessage(null);
              }}
            />
            {f.description ? (
              <p id={descId} className="text-xs text-muted-foreground">
                {f.description}
              </p>
            ) : null}
          </div>
        );
      })}
      {shown ? (
        <p id={errorId} role="alert" className="text-sm text-destructive">
          {shown}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {footer ? <div className="me-auto text-sm">{footer}</div> : null}
        <div className="flex gap-2">
          {onCancel ? (
            <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
          <Button type="submit" variant={submitVariant} disabled={pending || !ready}>
            {pending ? pendingLabel : submitLabel}
          </Button>
        </div>
      </div>
    </form>
  );
}
