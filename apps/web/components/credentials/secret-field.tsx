'use client';

import { useState, type ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { hintFor, type CredentialField, type CredentialHint, type FieldValues } from '@/lib/ztr/credential-fields';
import { CredentialForm } from './credential-form';
import { MaskedValue } from './secret-input';

export type KeyStatus = 'valid' | 'invalid' | 'unchecked';

const STATUS: Record<KeyStatus, { label: string; variant: 'success' | 'destructive' | 'secondary' }> = {
  valid: { label: 'Valid', variant: 'success' },
  invalid: { label: 'Invalid', variant: 'destructive' },
  unchecked: { label: 'Not checked', variant: 'secondary' },
};

function KeyStatusBadge({ status }: { status: KeyStatus }) {
  const s = STATUS[status];
  return (
    <Badge variant={s.variant} appearance="light" data-testid="key-status">
      {s.label}
    </Badge>
  );
}

/**
 * The Settings way to hold a key, with no dialog. Empty: the input(s) and Save. Saved: each field
 * shown masked from its hint (all dots when there is none), a status badge, Edit (back to the
 * inputs, with Cancel) and Remove (inline confirm). The value is never shown or fetched.
 */
export function SecretField({
  fields,
  saved,
  hint,
  status,
  meta,
  onSave,
  onRemove,
  saveLabel = 'Save',
  savingLabel = 'Saving...',
  removeText = 'The key is deleted. Anything that uses it stops until a new key is saved.',
  error,
  extra,
  renderForm,
}: {
  fields: CredentialField[];
  saved: boolean;
  hint?: CredentialHint | undefined;
  status: KeyStatus;
  /** Readable metadata of the saved credential (non-secret fields such as a client id). */
  meta?: Record<string, unknown> | null | undefined;
  /** Resolves to an inline error, or null once saved (the parent then refetches). */
  onSave: (values: FieldValues) => Promise<string | null>;
  onRemove?: (() => Promise<void>) | undefined;
  saveLabel?: string;
  savingLabel?: string;
  removeText?: string;
  /** A check failure to show under the saved value or the form. */
  error?: string | null | undefined;
  /** Content beside the actions (e.g. a "Get a key" link). */
  extra?: ReactNode;
  /**
   * A custom form for the empty and edit states (e.g. the AI key, which also takes a provider and
   * model). `done` returns to the saved view; `cancel` is set only while editing.
   */
  renderForm?: (done: () => void, cancel: (() => void) | undefined) => ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);

  if ((!saved || editing) && renderForm) {
    return (
      <div data-testid="secret-field-form" className="max-w-lg">
        {renderForm(() => setEditing(false), editing ? () => setEditing(false) : undefined)}
      </div>
    );
  }

  if (!saved || editing) {
    return (
      <div data-testid="secret-field-form" className="max-w-lg">
        <CredentialForm
          fields={fields}
          submitLabel={saveLabel}
          pendingLabel={savingLabel}
          error={error}
          autoFocus={editing}
          footer={extra}
          onCancel={editing ? () => setEditing(false) : undefined}
          onSave={async (values) => {
            const err = await onSave(values);
            if (err === null) setEditing(false);
            return err;
          }}
        />
      </div>
    );
  }

  return (
    <div data-testid="secret-field-saved" className="flex max-w-lg flex-col gap-3">
      {fields.map((f) => {
        const plain = !f.secret && typeof meta?.[f.name] === 'string' ? (meta[f.name] as string) : null;
        return (
          <div key={f.name} className="flex flex-col gap-1.5">
            <span className="text-sm font-medium leading-none text-foreground">{f.label}</span>
            {plain !== null ? (
              <MaskedValue text={plain} label={f.label} />
            ) : (
              <MaskedValue text={hintFor(hint, fields.length > 1 ? f.name : undefined)} label={f.label} />
            )}
          </div>
        );
      })}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {confirming ? (
        <div
          role="group"
          aria-label="Confirm remove"
          className="flex flex-col gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm"
        >
          <p>{removeText}</p>
          <div className="flex gap-2">
            <Button
              variant="destructive"
              size="sm"
              disabled={removing}
              onClick={async () => {
                if (!onRemove) return;
                setRemoving(true);
                try {
                  await onRemove();
                  setConfirming(false);
                } finally {
                  setRemoving(false);
                }
              }}
            >
              {removing ? 'Removing...' : 'Remove key'}
            </Button>
            <Button variant="outline" size="sm" disabled={removing} onClick={() => setConfirming(false)} autoFocus>
              Keep it
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <KeyStatusBadge status={status} />
          <div className="ms-auto flex items-center gap-2">
            {extra}
            <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
              Edit
            </Button>
            {onRemove ? (
              <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => setConfirming(true)}>
                Remove
              </Button>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
