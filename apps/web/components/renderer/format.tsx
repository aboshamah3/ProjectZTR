'use client';

import Link from 'next/link';
import { Alert, AlertContent, AlertDescription, AlertIcon, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { TriangleAlert } from 'pulsoicon-react';
import { errorCode } from './context';
import { plainError } from '@/lib/ztr/errors';

export type CellFormat = 'text' | 'badge' | 'date' | 'money' | 'link';

/** Any value as plain text. Objects become JSON; nothing is ever interpreted as markup. */
export function textOf(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString();
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

/** The URL when it is an absolute `http:` or `https:` URL, else `null` (rendered as text). */
export function safeHref(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (s === '') return null;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  return url.protocol === 'http:' || url.protocol === 'https:' ? s : null;
}

function formatDate(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date)) return textOf(value);
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? textOf(value) : d.toLocaleString();
}

function formatMoney(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  if (value !== null && typeof value === 'object') {
    const { amount, currency } = value as { amount?: unknown; currency?: unknown };
    if (typeof amount === 'number' && Number.isFinite(amount) && typeof currency === 'string') {
      try {
        return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount);
      } catch {
        return `${amount.toFixed(2)} ${currency}`;
      }
    }
  }
  return textOf(value);
}

/** Renders a tool-supplied value as React text in the given format. */
export function FormattedValue({ value, format = 'text' }: { value: unknown; format?: CellFormat }) {
  switch (format) {
    case 'link': {
      const href = safeHref(value);
      if (href === null) return <>{textOf(value)}</>;
      return (
        <a href={href} title={href} target="_blank" rel="noopener noreferrer nofollow" className="inline-block max-w-72 truncate align-bottom text-primary-accent hover:underline">
          {href}
        </a>
      );
    }
    case 'badge': {
      // A stored name reads as words: "reply.received" is "Reply received".
      const text =
        typeof value === 'boolean'
          ? value
            ? 'Yes'
            : 'No'
          : typeof value === 'string' && /^[a-z]+([._][a-z]+)+$/.test(value)
            ? `${value[0]!.toUpperCase()}${value.slice(1).replace(/[._]/g, ' ')}`
            : textOf(value);
      if (text === '') return null;
      return (
        <Badge variant="secondary" appearance="light" className="whitespace-nowrap">
          {text}
        </Badge>
      );
    }
    case 'date':
      return <>{formatDate(value)}</>;
    case 'money':
      return <>{formatMoney(value)}</>;
    default:
      return <>{textOf(value)}</>;
  }
}

/**
 * Inline error of one panel: a plain title, plus core's message when it says something a person can
 * use (never the error code, `HTTP 500` or a raw permission string). A tool that has no key yet
 * (`needs_key`) is not an error: it gets one plain sentence and a link to Connections.
 */
export function PanelError({ error, title = "Couldn't load this panel" }: { error: unknown; title?: string }) {
  const message = plainError(error, '');
  const code = errorCode(error);
  if (code === 'needs_key') {
    return (
      <p data-testid="panel-needs-key" className="text-sm text-secondary-foreground">
        Not connected yet. Add its key in{' '}
        <Link href="/settings/tools" className="text-primary-accent hover:underline">
          Settings, Tools &amp; integrations
        </Link>
        .
      </p>
    );
  }
  return (
    <Alert variant="destructive" appearance="light" size="sm">
      <AlertIcon>
        <TriangleAlert animated={false} />
      </AlertIcon>
      <AlertContent>
        <AlertTitle>{title}</AlertTitle>
        {message !== '' ? <AlertDescription>{message}</AlertDescription> : null}
      </AlertContent>
    </Alert>
  );
}
