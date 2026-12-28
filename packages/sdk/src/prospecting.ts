import { z } from 'zod';
import { Format } from './panels.js';

/** Most columns a source's results table may show. */
export const PROSPECTING_COLUMNS_MAX = 6;
/** Longest warning text shown next to a source. */
export const PROSPECTING_WARNING_MAX = 240;

/** Most entries in a source's row menu. */
export const PROSPECTING_ROW_ACTIONS_MAX = 3;

/** One entry of a source's row menu: an action of the tool, or a link inside the app. */
export const ProspectingRowAction = z
  .object({
    label: z.string().min(1).max(60),
    action: z.string().optional(),
    args: z.record(z.string(), z.unknown()).optional(),
    href: z
      .string()
      .regex(/^\/[^/]/, 'a path inside the app, starting with one /')
      .optional(),
  })
  .strict()
  .refine((r) => (r.action === undefined) !== (r.href === undefined), { message: 'give either action or href' });
export type ProspectingRowAction = z.infer<typeof ProspectingRowAction>;

/**
 * A prospecting source a tool declares in its manifest (`prospecting.sources[]`). The Prospecting
 * hub renders one tab per source; every button calls one of the source's actions, each of which
 * must be declared in the manifest's `actions[]`.
 */
export const ProspectingSource = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    title: z.string(),
    mode: z.enum(['search', 'watch', 'feed']),
    resultKind: z.enum(['person', 'company', 'signal']),
    /** `free`: counting costs nothing; `metered`: a count uses records; `none`: no count step. */
    count: z.enum(['free', 'metered', 'none']),
    actions: z
      .object({
        /** input: filters → { count: number | null; exact: boolean; countCostMicros: number; fetchMaxMicros: number; basis: string } */
        estimate: z.string().optional(),
        /** input: filters (+ confirmedCount when the tool requires it) → { runId: string } */
        start: z.string(),
        /** input: {} → { runs: { runId, title, state: JobState, found: number, createdAt }[] } */
        runs: z.string(),
        /** input: { runId, cursor? } → { rows: ProspectRow[]; nextCursor: string | null } */
        results: z.string(),
        /** input: { runId, resultIds, attestation } → SaveOutcome; absent for resultKind 'signal' */
        save: z.string().optional(),
        /**
         * input: { runId } → the run. Moves a started run forward (fetches what the provider found
         * so far). The Prospecting page calls it every few seconds while a run is queued or running,
         * only from a signed-in person's web session and only while the page is open; it must stay
         * within the cost confirmed at start. There is no server job: a key or agent calling it
         * goes through the normal approval gate for its effects.
         */
        refresh: z.string().optional(),
      })
      .strict(),
    /**
     * JSON schema file in the package, rendered by SchemaForm. Its fields may offer choices with
     * `x-options` (see `options.ts`); a provider's `filterFields` limits which of them it shows.
     */
    filtersSchemaRef: z.string(),
    columns: z
      .array(z.object({ key: z.string(), label: z.string(), format: Format.optional() }).strict())
      .min(1)
      .max(PROSPECTING_COLUMNS_MAX),
    warning: z.string().max(PROSPECTING_WARNING_MAX).optional(),
    /**
     * A row's menu: each entry runs one of the tool's actions (`action`, with `args`) or opens a
     * page of the app (`href`, a path starting with `/`). A string `$row.resultId` or
     * `$row.<fact key>` in `args` (or in `href`, URL-encoded) is replaced by that row's value.
     */
    rowActions: z.array(ProspectingRowAction).max(PROSPECTING_ROW_ACTIONS_MAX).optional(),
  })
  .strict();
export type ProspectingSource = z.infer<typeof ProspectingSource>;

/** The manifest's optional `prospecting` block. */
export const ProspectingBlock = z.object({ sources: z.array(ProspectingSource) }).strict();
export type ProspectingBlock = z.infer<typeof ProspectingBlock>;

/** The action IDs a source references, in declaration order. */
export function prospectingActionIds(source: ProspectingSource): string[] {
  const a = source.actions;
  const rows = (source.rowActions ?? []).map((r) => r.action);
  return [a.estimate, a.start, a.runs, a.results, a.save, a.refresh, ...rows].filter((id): id is string => id !== undefined);
}

/** One row of a run's results. `savedAs` is set once the row is saved to Contacts or as a company. */
export interface ProspectRow {
  resultId: string;
  kind: 'person' | 'company' | 'signal';
  title: string;
  subtitle: string | null;
  savedAs: { kind: 'person' | 'company'; id: string } | null;
  facts: Record<string, string | number | null>;
}

export const ProspectRowSchema = z.object({
  resultId: z.string(),
  kind: z.enum(['person', 'company', 'signal']),
  title: z.string(),
  subtitle: z.string().nullable(),
  savedAs: z.object({ kind: z.enum(['person', 'company']), id: z.string() }).nullable(),
  facts: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
});

/**
 * What a save returns: every selected result lands in exactly one list. `created: false` means the
 * person or company already existed and `id` is the existing one.
 */
export interface SaveOutcome {
  saved: { resultId: string; kind: 'person' | 'company'; id: string; created: boolean }[];
  skipped: { resultId: string; reason: string }[];
  failed: { resultId: string; error: string }[];
}

export const SaveOutcomeSchema = z.object({
  saved: z.array(
    z.object({ resultId: z.string(), kind: z.enum(['person', 'company']), id: z.string(), created: z.boolean() }),
  ),
  skipped: z.array(z.object({ resultId: z.string(), reason: z.string() })),
  failed: z.array(z.object({ resultId: z.string(), error: z.string() })),
});

// Keep the interfaces and the schemas in step.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _saveOutcome: Same<SaveOutcome, z.infer<typeof SaveOutcomeSchema>> = true;
const _prospectRow: Same<ProspectRow, z.infer<typeof ProspectRowSchema>> = true;
void _saveOutcome;
void _prospectRow;
