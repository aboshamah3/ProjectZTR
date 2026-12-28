'use client';

import { useEffect, useId, useMemo, useRef } from 'react';
import type { JsonSchema } from '@ztr/sdk';
import { useForm, type FieldErrors, type FieldValues, type Resolver } from 'react-hook-form';
import { TriangleAlert } from 'pulsoicon-react';
import { Alert, AlertDescription, AlertIcon } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Form } from '@/components/ui/form';
import type { OptionsScope } from '@/lib/ztr/options';
import {
  compileSchema,
  FormEnvContext,
  humanize,
  isChoiceValue,
  isObj,
  patternOf,
  SchemaField,
  UnsupportedField,
  type FieldSpec,
  type FormEnv,
} from './fields';

export interface SchemaFormProps {
  schema: JsonSchema;
  /** Stored value. Secret (`x-secret`) fields never show it; a blank secret is left out on submit. */
  value?: Record<string, unknown>;
  onSubmit: (value: Record<string, unknown>) => void | Promise<void>;
  submitLabel: string;
  /** Disables the submit button (a write in flight). */
  pending?: boolean;
  /**
   * The submit button's look. `outline` when the page already shows its own primary button: one
   * primary button per page. Default `primary`.
   */
  submitVariant?: 'primary' | 'outline';
  /** Which connected provider the fields with the provider's own choices ask (a provider's settings form). */
  optionsScope?: OptionsScope;
  /** The provider's name, for the pickers' messages. */
  vendorLabel?: string;
  /** The form element's id, for a submit button outside it (`<button form={id}>`). */
  id?: string;
  /** The caller has the submit button (a dialog's footer): the form shows none. */
  hideSubmit?: boolean;
  /** Labelled sections, in this order, by property name. Fields in no section come after them. */
  groups?: readonly { title: string; keys: readonly string[] }[];
  /** Whether the form holds changes that are not saved. */
  onDirtyChange?: (dirty: boolean) => void;
  /** The page's context: fields marked `x-context` (or a legacy `$context.` default) are filled from it. */
  context?: Record<string, unknown>;
}

type Values = Record<string, unknown>;

const has = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/* ---------------------------------------------- initial values -------------------------------- */

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** ISO date-time → `datetime-local` input value (local time, minutes). */
function toLocalInput(v: unknown): string {
  if (typeof v !== 'string' || v === '') return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function initialOf(spec: FieldSpec, stored: Record<string, unknown>): unknown {
  const v = has(stored, spec.key) ? stored[spec.key] : undefined;
  const pick = <T,>(ok: (x: unknown) => x is T): T | undefined =>
    ok(v) ? v : ok(spec.default) ? (spec.default as T) : undefined;
  const isStr = (x: unknown): x is string => typeof x === 'string';
  switch (spec.kind) {
    case 'string':
      if (spec.secret) return '';
      if (spec.format === 'date-time') return toLocalInput(pick(isStr));
      return pick(isStr) ?? '';
    case 'number': {
      const n = pick((x): x is number => typeof x === 'number' && Number.isFinite(x));
      return n === undefined ? '' : String(n);
    }
    case 'boolean':
      return pick((x): x is boolean => typeof x === 'boolean') ?? false;
    case 'enum': {
      const find = (x: unknown) => spec.options.findIndex((o) => o === x);
      const i = find(v) >= 0 ? find(v) : find(spec.default);
      return i >= 0 ? String(i) : '';
    }
    case 'tags': {
      const arr = pick((x): x is unknown[] => Array.isArray(x)) ?? [];
      return arr.filter(isStr);
    }
    case 'choice':
      // The saved value as it is (a number stays a number), even one the vendor no longer lists.
      return pick(isChoiceValue) ?? null;
    case 'choices': {
      const arr = pick((x): x is unknown[] => Array.isArray(x)) ?? [];
      return arr.filter(isChoiceValue);
    }
    case 'object': {
      const inner = isObj(v) ? v : isObj(spec.default) ? spec.default : {};
      return initialValues(spec.fields, inner);
    }
    case 'context':
    case 'invalid':
    case 'unsupported':
      return undefined;
  }
}

function initialValues(fields: FieldSpec[], stored: Record<string, unknown>): Values {
  const out: Values = {};
  for (const f of fields) {
    // Not form state: context comes from the page, and the rest keep their stored value on submit.
    if (f.kind === 'unsupported' || f.kind === 'invalid' || f.kind === 'context') continue;
    out[f.path.split('.').pop()!] = initialOf(f, stored);
  }
  return out;
}

/* ---------------------------------------------- validation ------------------------------------ */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isUri(s: string): boolean {
  try {
    new URL(s);
    return true;
  } catch {
    return false;
  }
}

const entries = (n: number) => `${n} ${n === 1 ? 'entry' : 'entries'}`;

/** Whether a list field is submitted (so its limits apply): it has items, is required, or was saved before. */
function listSent(spec: FieldSpec, arr: unknown[], stored: Record<string, unknown>): boolean {
  return arr.length > 0 || spec.required || (has(stored, spec.key) && stored[spec.key] !== undefined);
}

function fieldError(spec: FieldSpec, raw: unknown, stored: Record<string, unknown>): string | null {
  const storedHas = has(stored, spec.key) && stored[spec.key] !== undefined && stored[spec.key] !== null;
  switch (spec.kind) {
    case 'string': {
      const s = typeof raw === 'string' ? raw : '';
      if (s.trim() === '') {
        if (spec.secret && storedHas && stored[spec.key] !== '') return null; // blank keeps the stored secret
        return spec.required ? 'This field is required' : null;
      }
      if (spec.minLength !== undefined && s.length < spec.minLength) return `Must be at least ${spec.minLength} characters`;
      if (spec.maxLength !== undefined && s.length > spec.maxLength) return `Must be at most ${spec.maxLength} characters`;
      if (spec.format === 'email' && !EMAIL.test(s.trim())) return 'Enter a valid email address';
      if (spec.format === 'uri' && !isUri(s.trim())) return 'Enter a valid URL';
      if (spec.format === 'date-time' && Number.isNaN(new Date(s).getTime())) return 'Enter a valid date and time';
      if (spec.pattern !== undefined && patternOf(spec.pattern)?.test(s) === false) return 'This value does not have the expected form';
      return null;
    }
    case 'number': {
      const s = typeof raw === 'string' ? raw.trim() : '';
      if (s === '') return spec.required ? 'This field is required' : null;
      const n = Number(s);
      if (!Number.isFinite(n)) return 'Enter a number';
      if (spec.integer && !Number.isInteger(n)) return 'Enter a whole number';
      if (spec.above !== undefined && n <= spec.above) return `Must be more than ${spec.above}`;
      if (spec.minimum !== undefined && n < spec.minimum) return `Must be at least ${spec.minimum}`;
      if (spec.maximum !== undefined && n > spec.maximum) return `Must be at most ${spec.maximum}`;
      return null;
    }
    case 'enum':
      return spec.required && (typeof raw !== 'string' || raw === '') ? 'This field is required' : null;
    case 'tags': {
      const arr = Array.isArray(raw) ? (raw as string[]) : [];
      if (spec.required && arr.length === 0) return 'This field is required';
      for (const t of arr) {
        if (spec.minLength !== undefined && t.length < spec.minLength) return `Each entry needs at least ${spec.minLength} characters`;
        if (spec.maxLength !== undefined && t.length > spec.maxLength) return `Each entry allows at most ${spec.maxLength} characters`;
      }
      if (listSent(spec, arr, stored)) {
        if (spec.minItems !== undefined && arr.length < spec.minItems) return `Add at least ${entries(spec.minItems)}`;
        if (spec.maxItems !== undefined && arr.length > spec.maxItems) return `Add at most ${entries(spec.maxItems)}`;
      }
      return null;
    }
    case 'choice': {
      if (raw === null || raw === undefined || raw === '') return spec.required ? `Choose ${spec.title}` : null;
      // A typed custom value in a number field.
      if (spec.valueType === 'number' && typeof raw === 'string' && !Number.isFinite(Number(raw.trim()))) return 'Enter a number';
      return null;
    }
    case 'choices': {
      const arr = Array.isArray(raw) ? raw : [];
      if (arr.length === 0 && spec.required) return `Choose ${spec.title}`;
      if (listSent(spec, arr, stored)) {
        if (spec.minItems !== undefined && arr.length < spec.minItems) return `Choose at least ${spec.minItems}`;
        if (spec.maxItems !== undefined && arr.length > spec.maxItems) return `Choose at most ${spec.maxItems}`;
      }
      return null;
    }
    // Not edited here: a context field comes from the page (a missing one blocks the whole form), the others
    // keep their value (a required one without a value blocks the whole form).
    case 'boolean':
    case 'object':
    case 'context':
    case 'invalid':
    case 'unsupported':
      return null;
  }
}

function validate(fields: FieldSpec[], values: Values, stored: Record<string, unknown>): FieldErrors {
  const errors: Record<string, unknown> = {};
  for (const f of fields) {
    const name = f.path.split('.').pop()!;
    if (f.kind === 'object') {
      const innerStored = has(stored, f.key) && isObj(stored[f.key]) ? (stored[f.key] as Record<string, unknown>) : {};
      const inner = validate(f.fields, isObj(values[name]) ? (values[name] as Values) : {}, innerStored);
      if (Object.keys(inner).length > 0) errors[name] = inner;
      continue;
    }
    const message = fieldError(f, values[name], stored);
    if (message !== null) errors[name] = { type: 'validate', message };
  }
  return errors as FieldErrors;
}

/* ---------------------------------------------- output ---------------------------------------- */

function outputOf(
  fields: FieldSpec[],
  values: Values,
  stored: Record<string, unknown>,
  context: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const name = f.path.split('.').pop()!;
    const raw = values[name];
    const prev = has(stored, f.key) ? stored[f.key] : undefined;
    let v: unknown;
    switch (f.kind) {
      case 'string': {
        const s = typeof raw === 'string' ? raw : '';
        if (s === '') v = undefined;
        else if (f.format === 'date-time') v = new Date(s).toISOString();
        else v = s;
        break;
      }
      case 'number': {
        const s = typeof raw === 'string' ? raw.trim() : '';
        v = s === '' ? undefined : Number(s);
        break;
      }
      case 'boolean':
        v = raw === true;
        break;
      case 'enum': {
        const i = typeof raw === 'string' && raw !== '' ? Number(raw) : -1;
        v = i >= 0 && i < f.options.length ? f.options[i] : undefined;
        break;
      }
      case 'tags': {
        const arr = Array.isArray(raw) ? (raw as string[]) : [];
        v = arr.length > 0 || f.required || prev !== undefined ? arr : undefined;
        break;
      }
      case 'object': {
        const inner = outputOf(f.fields, isObj(raw) ? (raw as Values) : {}, isObj(prev) ? prev : {}, context);
        v = Object.keys(inner).length > 0 || f.required || prev !== undefined ? inner : undefined;
        break;
      }
      case 'choice':
        if (raw === null || raw === undefined || raw === '') v = undefined;
        else if (f.valueType === 'number') v = typeof raw === 'number' ? raw : Number(String(raw).trim());
        else v = String(raw);
        break;
      case 'choices': {
        const arr = Array.isArray(raw) ? (raw as unknown[]).filter(isChoiceValue).map(String) : [];
        v = arr.length > 0 || f.required || prev !== undefined ? arr : undefined;
        break;
      }
      case 'context':
        // Always the page's value, never the stored one or a `$context.` default.
        v = context[f.name];
        break;
      case 'invalid':
      case 'unsupported':
        v = prev !== undefined ? prev : f.default;
    }
    if (v !== undefined) out[f.key] = v;
  }
  return out;
}

/* ---------------------------------------------- blockers ------------------------------------- */

/** The context names the form needs that the page does not give, in field order. */
function missingContext(fields: FieldSpec[], context: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const f of fields) {
    if (f.kind === 'context' && context[f.name] === undefined && !out.includes(f.name)) out.push(f.name);
    if (f.kind === 'object') for (const n of missingContext(f.fields, context)) if (!out.includes(n)) out.push(n);
  }
  return out;
}

/** Whether a required field the form cannot offer has no value to keep, so the form cannot be saved. */
function blockedByInvalid(fields: FieldSpec[], stored: Record<string, unknown>): boolean {
  return fields.some((f) => {
    const prev = has(stored, f.key) ? stored[f.key] : undefined;
    if (f.kind === 'invalid') return f.required && prev === undefined && f.default === undefined;
    if (f.kind === 'object') return blockedByInvalid(f.fields, isObj(prev) ? prev : isObj(f.default) ? f.default : {});
    return false;
  });
}

/** "campaignId" → "campaign", "linkedinPostId" → "linkedin post". */
const pageName = (name: string): string => humanize(name.replace(/Id$/, '') || name).toLowerCase();

/* ---------------------------------------------- component ------------------------------------- */

/**
 * A form generated from an action's JSON Schema. Supports exactly: string (email, uri, date-time,
 * password; `x-secret`; `pattern`), number, integer, boolean, enum, array of strings, one nested object level;
 * required, minLength, maxLength, minimum, maximum, minItems, maxItems, default, title, description; `x-options`
 * (a picker: static, action or the provider in `optionsScope`) and `x-context` (filled from `context`, never
 * shown; a missing value blocks the form). Anything else renders read-only JSON with a notice and passes its
 * stored value through.
 */
export function SchemaForm({
  schema,
  value,
  onSubmit,
  submitLabel,
  pending = false,
  submitVariant = 'primary',
  optionsScope,
  vendorLabel,
  context,
  id,
  hideSubmit = false,
  groups,
  onDirtyChange,
}: SchemaFormProps) {
  // Keyed by content, so a schema built while rendering does not reset the form (and what was typed) each time.
  const schemaText = JSON.stringify(schema);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const fields = useMemo(() => compileSchema(schema), [schemaText]);
  // Keyed by content, so an inline `value={{…}}` does not reset the form on every render.
  const signature = useMemo(() => {
    try {
      return JSON.stringify(value ?? null);
    } catch {
      return String(Math.random());
    }
  }, [value]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stored = useMemo<Record<string, unknown>>(() => (isObj(value) ? value : {}), [signature]);
  const defaults = useMemo(() => (fields === null ? {} : initialValues(fields, stored)), [fields, stored]);

  const resolver = useMemo<Resolver<FieldValues>>(
    () => async (values) => {
      const errors = fields === null ? {} : validate(fields, values, stored);
      return Object.keys(errors).length > 0 ? { values: {}, errors } : { values, errors: {} };
    },
    [fields, stored],
  );

  const form = useForm<FieldValues>({ defaultValues: defaults, resolver, mode: 'onSubmit' });

  useEffect(() => {
    form.reset(defaults);
  }, [defaults, form]);

  const { isDirty } = form.formState;
  const onDirtyRef = useRef(onDirtyChange);
  onDirtyRef.current = onDirtyChange;
  useEffect(() => {
    onDirtyRef.current?.(isDirty);
  }, [isDirty]);

  const pageContext = useMemo(() => context ?? {}, [context]);
  // Keyed by content, so an inline `optionsScope={{…}}` does not hand the fields a new scope on every render.
  const scopeText = JSON.stringify(optionsScope ?? {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const scope = useMemo<OptionsScope>(() => optionsScope ?? {}, [scopeText]);
  const env = useMemo<FormEnv>(
    () => ({ scope, context: pageContext, ...(vendorLabel !== undefined ? { vendorLabel } : {}) }),
    [scope, vendorLabel, pageContext],
  );
  const missing = fields === null ? [] : missingContext(fields, pageContext);
  const blocked = missing.length > 0 || (fields !== null && blockedByInvalid(fields, stored));

  const submit = form.handleSubmit(async (values) => {
    if (blocked) return;
    await onSubmit(fields === null ? { ...stored } : outputOf(fields, values, stored, pageContext));
  });

  const groupId = useId();
  const fieldOf = (f: FieldSpec) => <SchemaField key={f.path} spec={f} stored={stored} siblings={fields ?? []} />;
  const grouped = new Set((groups ?? []).flatMap((g) => g.keys));

  return (
    <FormEnvContext.Provider value={env}>
      <Form {...form}>
        <form id={id} noValidate onSubmit={submit} className="flex flex-col gap-5">
          {missing.length > 0 ? (
            <Alert variant="warning" appearance="light" size="sm">
              <AlertIcon>
                <TriangleAlert animated={false} />
              </AlertIcon>
              <AlertDescription>{`This form only works from a ${pageName(missing[0]!)} page.`}</AlertDescription>
            </Alert>
          ) : null}
          {fields === null ? (
            <UnsupportedField
              title="Input"
              value={value}
              notice="This form can't be edited here; the stored value is submitted unchanged."
            />
          ) : (
            <>
              {(groups ?? []).map((g, i) => (
                <section key={g.title} aria-labelledby={`${groupId}-${i}`} className="flex flex-col gap-5 not-first:border-t not-first:border-border not-first:pt-5">
                  <h3 id={`${groupId}-${i}`} className="text-sm font-semibold text-mono">
                    {g.title}
                  </h3>
                  {fields.filter((f) => g.keys.includes(f.key)).map(fieldOf)}
                </section>
              ))}
              {fields.filter((f) => !grouped.has(f.key)).map(fieldOf)}
            </>
          )}
          {hideSubmit ? null : (
            <div className="flex justify-end">
              <Button type="submit" variant={submitVariant} disabled={pending || blocked || form.formState.isSubmitting}>
                {submitLabel}
              </Button>
            </div>
          )}
        </form>
      </Form>
    </FormEnvContext.Provider>
  );
}
