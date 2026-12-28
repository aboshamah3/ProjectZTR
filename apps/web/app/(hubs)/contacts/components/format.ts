import { useEffect, useState } from 'react';
import type { ActionMap } from '@ztr/client';
import { plainError } from '@/lib/ztr/errors';

export type PersonView = ActionMap['people.get']['output'];

/** A stored field value as plain text (never HTML). */
export function textOf(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return '';
  }
}

/** Name shown for a person: display name, else first email, else a neutral label. */
export function personName(p: Pick<PersonView, 'displayName' | 'contactPoints'>): string {
  if (p.displayName) return p.displayName;
  const email = p.contactPoints.find((c) => c.kind === 'email');
  return email?.value ?? 'Unnamed person';
}

/** Message of a failed action in plain words (never `HTTP 500` or a raw permission string). */
export function errorMessage(e: unknown, fallback: string): string {
  return plainError(e, fallback);
}

/** Waits `ms` after the last change before returning the value. */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}
