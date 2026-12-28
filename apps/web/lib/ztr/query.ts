'use client';

import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import type { ActionMap, ZtrError } from '@ztr/client';
import { api } from './api';

type Input<K extends keyof ActionMap> = ActionMap[K]['input'];
type Output<K extends keyof ActionMap> = ActionMap[K]['output'];

/** Query key of a read action; invalidate `['action', id]` to refetch every input. */
export const actionKey = (id: string, input?: unknown) => ['action', id, input ?? {}] as const;

/** Runs a read action through TanStack Query. */
export function useAction<K extends keyof ActionMap>(
  id: K,
  input: Input<K>,
  opts: { enabled?: boolean } = {},
): UseQueryResult<Output<K>, ZtrError> {
  return useQuery<Output<K>, ZtrError>({
    queryKey: actionKey(id, input),
    queryFn: () => api.run(id, input),
    enabled: opts.enabled ?? true,
  });
}

/** Mutation wrapper for a write action; refetches every cached read action on success. */
export function useRunAction<K extends keyof ActionMap>(
  id: K,
): UseMutationResult<Output<K>, ZtrError, { input: Input<K>; idempotencyKey?: string }> {
  const qc = useQueryClient();
  return useMutation<Output<K>, ZtrError, { input: Input<K>; idempotencyKey?: string }>({
    mutationFn: ({ input, idempotencyKey }) =>
      api.run(id, input, idempotencyKey !== undefined ? { idempotencyKey } : undefined),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['action'] }),
  });
}
