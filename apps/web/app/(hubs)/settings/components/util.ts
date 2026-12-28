'use client';

import { plainError } from '@/lib/ztr/errors';

/** A fresh idempotency key for one user intent. */
export function newKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Plain message of any thrown value (core's own message, never transport text or a raw permission string). */
export function errorText(e: unknown, fallback?: string): string {
  return plainError(e, fallback);
}

/** Micro-dollars as `$1.23`. */
export function money(micros: number | null | undefined): string {
  const n = typeof micros === 'number' && Number.isFinite(micros) ? micros / 1_000_000 : 0;
  return `$${n.toFixed(2)}`;
}

/** A credential name (`^[a-z0-9][a-z0-9._-]{0,99}$`) built from free text. */
export function credentialName(prefix: string, raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '');
  return `${prefix}.${slug || 'default'}`.slice(0, 100);
}

export function formatDate(v: string | null | undefined): string {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}
