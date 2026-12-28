import { z } from 'zod';

/**
 * Campaign step kinds. `email` and `wait` are core's own; every other kind
 * is declared by a channel tool in its manifest (`outreach.steps[]`).
 */
export type StepKind = 'email' | 'wait' | 'whatsapp_template' | 'telegram_message' | 'linkedin_task' | 'call';
export const STEP_KINDS = ['email', 'wait', 'whatsapp_template', 'telegram_message', 'linkedin_task', 'call'] as const satisfies readonly StepKind[];
/** The kinds a tool declares; core never runs one without that tool. */
export const TOOL_STEP_KINDS = ['whatsapp_template', 'telegram_message', 'linkedin_task', 'call'] as const satisfies readonly StepKind[];
export type ToolStepKind = (typeof TOOL_STEP_KINDS)[number];

/** The channel a tool step sends on, or `task` for a step that only creates work for a person. */
export const OUTREACH_STEP_CHANNELS = ['email', 'whatsapp', 'telegram', 'voice', 'linkedin', 'task'] as const;
export type OutreachStepChannel = (typeof OUTREACH_STEP_CHANNELS)[number];

/** Longest channel-rule text shown next to a step in the campaign editor. */
export const STEP_WARNING_MAX = 400;

/**
 * One step kind a tool declares (`outreach.steps[]`). Both actions must be declared in the
 * manifest's `actions[]` and be read-only: review calls them before anything is approved.
 * - `eligibility`: `{ personIds }` → `StepEligibilityOutput`
 * - `prepare`: `{ personId, config, variables }` → `StepPrepareOutput`
 * `configSchemaRef` points at the step's config JSON Schema inside the tool package, as
 * `<file>#<JSON pointer>` (for example `./settings.schema.json#/$defs/whatsappTemplateStep`).
 */
export const OutreachStep = z
  .object({
    kind: z.enum(TOOL_STEP_KINDS),
    title: z.string().min(1).max(80),
    channel: z.enum(OUTREACH_STEP_CHANNELS),
    configSchemaRef: z.string().regex(/^\.\/[A-Za-z0-9._/-]+\.json(#\/[A-Za-z0-9$_/-]*)?$/),
    eligibility: z.string().min(1),
    prepare: z.string().min(1),
    warning: z.string().min(1).max(STEP_WARNING_MAX),
  })
  .strict();
export type OutreachStep = z.infer<typeof OutreachStep>;

/** The manifest's optional `outreach` block. */
export const OutreachBlock = z.object({ steps: z.array(OutreachStep).min(1) }).strict();
export type OutreachBlock = z.infer<typeof OutreachBlock>;

/** Most people one `eligibility` call answers for. */
export const STEP_ELIGIBILITY_MAX = 500;

export const StepEligibilityInput = z.object({ personIds: z.array(z.uuid()).min(1).max(STEP_ELIGIBILITY_MAX) }).strict();
export type StepEligibilityInput = z.infer<typeof StepEligibilityInput>;
export const StepEligibilityOutput = z.object({
  eligible: z.array(z.string()),
  ineligible: z.array(z.object({ personId: z.string(), reason: z.string() })),
});
export type StepEligibilityOutput = z.infer<typeof StepEligibilityOutput>;

/** `variables`: the values core resolved for this person (`first_name`, `company`, `sender_name`); a missing one is absent. */
export const StepPrepareInput = z
  .object({
    personId: z.uuid(),
    config: z.record(z.string(), z.unknown()),
    variables: z.record(z.string(), z.string()).default({}),
  })
  .strict();
export type StepPrepareInput = z.infer<typeof StepPrepareInput>;
/** `flag` (for example `template_not_approved`, `missing_variable:first_name`) blocks the launch until fixed; prepare never throws for it. */
export const StepPrepareOutput = z.object({ body: z.string(), payload: z.unknown(), flag: z.string().nullable() });
export type StepPrepareOutput = z.infer<typeof StepPrepareOutput>;

const TOKEN = /\{\{\s*([^{}]*?)\s*\}\}/g;

/**
 * Fills `{{name}}` tokens from `variables`. A token without a (non-blank) value stays in place and
 * is listed in `missing` (first use first), so `prepare` can flag it instead of sending a blank.
 */
export function fillStepVariables(text: string, variables: Record<string, string>): { text: string; missing: string[] } {
  const missing: string[] = [];
  const out = text.replace(TOKEN, (m, name: string) => {
    const v = variables[name];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
    if (!missing.includes(name)) missing.push(name);
    return m;
  });
  return { text: out, missing };
}

/** The action ids a step references, keyed by the field that names them. */
export function outreachActionRefs(step: OutreachStep): { field: 'eligibility' | 'prepare'; id: string }[] {
  return [
    { field: 'eligibility', id: step.eligibility },
    { field: 'prepare', id: step.prepare },
  ];
}
