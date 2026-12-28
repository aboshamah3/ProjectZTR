'use client';

import { api } from './api';
import { useAction } from './query';
import { credentialPayload, type CredentialField, type CredentialHint, type CredentialKind, type FieldValues } from './credential-fields';
import { newKey } from '@/app/(hubs)/settings/components/util';

/**
 * Stores what a person typed with `credentials.set` (a write-only, `admin`-effect action; core
 * seals it and keeps only a masked hint readable). Called with `api.run` directly, never through
 * a react-query mutation, so the value is not kept in the mutation cache.
 */
export async function saveCredential(
  name: string,
  kind: CredentialKind,
  fields: CredentialField[],
  values: FieldValues,
): Promise<void> {
  await api.run('credentials.set', { name, kind, ...credentialPayload(kind, fields, values) }, { idempotencyKey: newKey() });
}

export interface SavedCredential {
  name: string;
  status: 'valid' | 'invalid' | 'unchecked';
  hint: CredentialHint;
  meta: unknown;
}

/** The saved credential `name` from `credentials.list` (names, status and hints only), or null. */
export function useSavedCredential(name: string | null | undefined): {
  saved: SavedCredential | null;
  isLoading: boolean;
  refetch: () => Promise<unknown>;
} {
  const list = useAction('credentials.list', {}, { enabled: !!name });
  const row = name ? list.data?.credentials.find((c) => c.name === name) : undefined;
  return {
    saved: row ? { name: row.name, status: row.status, hint: (row.hint ?? null) as CredentialHint, meta: row.meta } : null,
    isLoading: list.isLoading,
    refetch: () => list.refetch(),
  };
}
