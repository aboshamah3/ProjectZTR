// Campaign step rendering: a closed set of template variables, never a blank in a sent message.
import { ZtrError } from '@ztr/sdk';

export const TEMPLATE_VARS = ['first_name', 'company', 'sender_name'] as const;
export type TemplateVar = (typeof TEMPLATE_VARS)[number];

export interface StepTemplate {
  subjectTemplate: string | null;
  bodyTemplate: string | null;
}

/** Thrown by `renderStep` when a variable has no value; callers route the step to human review. */
export class MissingVariablesError extends ZtrError {
  readonly missing: TemplateVar[];
  constructor(missing: TemplateVar[]) {
    super('invalid_input', `missing value for ${missing.join(', ')}`, { missing });
    this.missing = missing;
  }
}

const TOKEN = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** Variables used by `template`; throws `invalid_input` on an unknown variable or a stray brace pair. */
export function templateVariables(template: string): TemplateVar[] {
  const found = new Set<TemplateVar>();
  for (const m of template.matchAll(TOKEN)) {
    const name = m[1] ?? '';
    if (!(TEMPLATE_VARS as readonly string[]).includes(name)) {
      throw new ZtrError('invalid_input', `unknown template variable "{{${name}}}"; allowed: ${TEMPLATE_VARS.map((v) => `{{${v}}}`).join(', ')}`, {
        variable: name,
        allowed: [...TEMPLATE_VARS],
      });
    }
    found.add(name as TemplateVar);
  }
  if (/\{\{|\}\}/.test(template.replace(TOKEN, ''))) {
    throw new ZtrError('invalid_input', 'template has an unmatched "{{" or "}}"');
  }
  return [...found];
}

/** Save-time check of a step's templates. */
export function validateStepTemplates(step: StepTemplate): void {
  templateVariables(step.subjectTemplate ?? '');
  templateVariables(step.bodyTemplate ?? '');
}

/**
 * Fills `{{first_name}}`, `{{company}}`, `{{sender_name}}`. Unknown variable → `invalid_input`;
 * a variable without a (non-blank) value → `MissingVariablesError`. Never returns a blank slot.
 */
export function renderStep(step: StepTemplate, vars: Partial<Record<string, string>>): { subject: string; text: string } {
  const subject = step.subjectTemplate ?? '';
  const body = step.bodyTemplate ?? '';
  const used = new Set([...templateVariables(subject), ...templateVariables(body)]);
  const missing = [...used].filter((v) => !vars[v] || vars[v]!.trim() === '');
  if (missing.length > 0) throw new MissingVariablesError(missing);
  const fill = (t: string) => t.replace(TOKEN, (_m, name: string) => vars[name]!.trim());
  return { subject: fill(subject), text: fill(body) };
}

/**
 * Fills the variables that have a value and lists the ones that do not, in order of first use
 * (subject before body). Unknown variable → `invalid_input`. Used by the launch review
 * (`review.ts`), which flags a recipient instead of throwing.
 */
export function fillTemplates(step: StepTemplate, vars: Partial<Record<string, string>>): { subject: string; text: string; missing: TemplateVar[] } {
  const subject = step.subjectTemplate ?? '';
  const body = step.bodyTemplate ?? '';
  const missing: TemplateVar[] = [];
  for (const v of [...templateVariables(subject), ...templateVariables(body)]) {
    if ((!vars[v] || vars[v]!.trim() === '') && !missing.includes(v)) missing.push(v);
  }
  const fill = (t: string) => t.replace(TOKEN, (m, name: string) => (vars[name] && vars[name]!.trim() !== '' ? vars[name]!.trim() : m));
  return { subject: fill(subject), text: fill(body), missing };
}
