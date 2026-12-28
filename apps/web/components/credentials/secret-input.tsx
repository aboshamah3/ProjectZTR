'use client';

import { useState, type ComponentProps } from 'react';
import { Eye, EyeOff } from 'pulsoicon-react';
import { cn } from '@/lib/utils';

// Secret entry and display, adapted from the 21st.dev "API Key Field" (ui.ballmac.com): one
// bordered row with a monospace value and quiet icon buttons on the right, on this app's input
// tokens. Here it takes a key instead of showing one, so there is no copy button.

const shell =
  'flex h-10 w-full min-w-0 items-center gap-1 rounded-md border border-input bg-background pe-1 ps-3 shadow-xs shadow-black/5 transition-[color,box-shadow]';

const iconButton =
  'flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30 disabled:pointer-events-none disabled:opacity-50';

/**
 * A key input: masked by default with a show/hide eye (a `secret={false}` field is plain text),
 * monospace, no autofill, spellcheck or password-manager capture. The value stays in the
 * caller's component state.
 */
export function SecretInput({
  secret = true,
  invalid = false,
  className,
  disabled,
  ...props
}: Omit<ComponentProps<'input'>, 'type'> & { secret?: boolean; invalid?: boolean }) {
  const [shown, setShown] = useState(false);
  return (
    <div
      data-slot="secret-input"
      className={cn(
        shell,
        'has-[:focus-visible]:border-ring has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/30',
        invalid && 'border-destructive/60 ring-destructive/10 dark:border-destructive dark:ring-destructive/20',
        disabled && 'cursor-not-allowed opacity-60',
        className,
      )}
    >
      <input
        {...props}
        type={secret && !shown ? 'password' : 'text'}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        data-1p-ignore=""
        data-lpignore="true"
        data-form-type="other"
        className="h-full min-w-0 flex-1 bg-transparent font-mono text-[13px] text-foreground outline-none placeholder:font-sans placeholder:text-muted-foreground/80 disabled:cursor-not-allowed"
      />
      {secret ? (
        <button
          type="button"
          className={iconButton}
          aria-label={shown ? 'Hide value' : 'Show value'}
          aria-pressed={shown}
          title={shown ? 'Hide value' : 'Show value'}
          disabled={disabled}
          onClick={() => setShown((s) => !s)}
        >
          {shown ? <EyeOff aria-hidden="true" className="size-4" animated={false} /> : <Eye aria-hidden="true" className="size-4" animated={false} />}
        </button>
      ) : null}
    </div>
  );
}

/** A saved key shown only as its masked hint (`sk_l••••••••9f2c`, or all dots). Never the value. */
export function MaskedValue({ text, label, className }: { text: string; label: string; className?: string }) {
  const visible = text.replace(/•+/g, '');
  return (
    <div data-slot="masked-value" className={cn(shell, 'bg-muted/40 pe-3', className)}>
      <code translate="no" dir="ltr" className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[13px] text-secondary-foreground select-none [scrollbar-width:none]">
        <span aria-hidden="true">{text}</span>
        <span className="sr-only">{visible ? `${label} saved, partly hidden: ${text.replace(/•+/g, ' hidden ')}` : `${label} saved, hidden`}</span>
      </code>
    </div>
  );
}
