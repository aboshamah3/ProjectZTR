import { z } from 'zod';

/** Most people a `{ personIds }` target may name; larger selections use `filter` or `listId`. */
export const TARGET_PERSON_IDS_MAX = 500;

/** One tool run: the people it saved (`people.list` with `sourceRun`). */
export const SourceRunRef = z.object({ toolId: z.string().min(1).max(100), runId: z.string().min(1).max(200) }).strict();
export type SourceRunRef = z.infer<typeof SourceRunRef>;

/**
 * The `people.list` filter a tool may pass on (`people.list` input without `personIds`, `cursor`
 * and `limit`). A bulk run pages it server-side, so "select all matching" never sends ids.
 */
export const PersonListFilter = z
  .object({
    q: z.string().min(1).max(200).optional(),
    listId: z.uuid().optional(),
    stage: z.string().min(1).max(200).optional(),
    sourceRun: SourceRunRef.optional(),
    /** The primary email's status: valid, risky, invalid, unknown (not checked), none (no email). */
    emailStatus: z.enum(['valid', 'risky', 'invalid', 'unknown', 'none']).optional(),
    /** People whose latest score is at least this. */
    minScore: z.number().min(0).max(100).optional(),
  })
  .strict();
export type PersonListFilter = z.infer<typeof PersonListFilter>;

/**
 * Who a bulk action works on: exactly one of picked people (1-500), a list, the people one tool
 * run saved, or everyone matching a `people.list` filter. A target with two keys is refused.
 */
export const Target = z.union([
  z.object({ personIds: z.array(z.uuid()).min(1).max(TARGET_PERSON_IDS_MAX) }).strict(),
  z.object({ listId: z.uuid() }).strict(),
  z.object({ sourceRun: SourceRunRef }).strict(),
  z.object({ filter: PersonListFilter }).strict(),
]);
export type Target = z.infer<typeof Target>;

/** The `people.list` input (without cursor and limit) that pages a target's people. */
export function targetListInput(t: Target): Record<string, unknown> {
  if ('personIds' in t) return { personIds: [...new Set(t.personIds)] };
  if ('listId' in t) return { listId: t.listId };
  if ('sourceRun' in t) return { sourceRun: t.sourceRun };
  return { ...t.filter };
}
