'use client';

import { createContext, useContext, useId, useState, type ComponentProps, type KeyboardEvent } from 'react';
import { useFormContext, useWatch, type Control, type FieldValues } from 'react-hook-form';
import { X } from 'pulsoicon-react';
import { fieldOptionsOf, type FieldOptions } from '@ztr/sdk';
import { RemoteSelect } from '@/components/blocks/remote-select';
import { Badge, BadgeButton } from '@/components/ui/badge';
import { FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage, useFormField } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import type { OptionsScope } from '@/lib/ztr/options';
import { textOf } from './format';

/* ------------------------------------------------------------------------------------------------
 * Schema compilation. Supported (and nothing else): string (formats email, uri, date-time,
 * password; `x-secret`; `pattern`), number, integer, boolean, enum, array of strings, one level of nested
 * object; keywords required, minLength, maxLength, minimum, maximum, exclusiveMinimum, uniqueItems,
 * default, title, description; the annotations `x-options` (choices), `x-labels` (names of an enum's
 * values) and `x-context` (filled from the page).
 * Anything else compiles to an `unsupported` field that renders read-only JSON (a required one to `invalid`).
 * ---------------------------------------------------------------------------------------------- */

type StringFormat = 'email' | 'uri' | 'date-time' | 'password';

interface Base {
  /** Property name in the action input. */
  key: string;
  /** Internal react-hook-form path (`f0`, `f2.f1`): never derived from tool-supplied names. */
  path: string;
  title: string;
  description?: string;
  required: boolean;
  default?: unknown;
}

export type FieldSpec =
  | (Base & { kind: 'string'; format?: StringFormat; secret: boolean; minLength?: number; maxLength?: number; pattern?: string })
  | (Base & { kind: 'number'; integer: boolean; minimum?: number; maximum?: number; above?: number })
  | (Base & { kind: 'boolean' })
  | (Base & { kind: 'enum'; options: (string | number | boolean)[]; labels: string[] })
  | (Base & { kind: 'tags'; minLength?: number; maxLength?: number; minItems?: number; maxItems?: number })
  | (Base & { kind: 'object'; fields: FieldSpec[] })
  | (Base & { kind: 'choice'; source: FieldOptions; valueType: 'string' | 'number' })
  | (Base & { kind: 'choices'; source: FieldOptions; minItems?: number; maxItems?: number })
  | (Base & { kind: 'context'; name: string })
  | (Base & { kind: 'invalid'; reason: string })
  | (Base & { kind: 'unsupported' });

const CANNOT_EDIT_REASON = "This setting can't be edited here yet.";
const CONTEXT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LEGACY_CONTEXT = /^\$context\.([A-Za-z_][A-Za-z0-9_]*)$/;

/**
 * Keywords that never change what a field accepts. `$defs`/`definitions` only hold schemas other
 * places point at (a tool's settings file keeps its step schemas there); a field that uses
 * `$ref` is still unsupported.
 */
const IGNORED = new Set(['$schema', '$id', '$comment', 'examples', '$defs', 'definitions']);
const COMMON = ['type', 'title', 'description', 'default'];
const ALLOWED: Record<string, Set<string>> = {
  string: new Set([...COMMON, 'format', 'minLength', 'maxLength', 'x-secret', 'pattern']),
  number: new Set([...COMMON, 'minimum', 'maximum', 'exclusiveMinimum']),
  integer: new Set([...COMMON, 'minimum', 'maximum', 'exclusiveMinimum']),
  boolean: new Set(COMMON),
  enum: new Set([...COMMON, 'enum', 'x-labels']),
  // Lists never hold a value twice here (the tag input and the picker both refuse one).
  array: new Set([...COMMON, 'items', 'minItems', 'maxItems', 'uniqueItems']),
  object: new Set([...COMMON, 'properties', 'required', 'additionalProperties']),
};
const FORMATS = new Set<StringFormat>(['email', 'uri', 'date-time', 'password']);

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const optNum = (v: unknown): v is number | undefined => v === undefined || (typeof v === 'number' && Number.isFinite(v));
const optLen = (v: unknown): v is number | undefined => v === undefined || (Number.isInteger(v) && (v as number) >= 0);

function onlyKnownKeys(s: Record<string, unknown>, allowed: Set<string>): boolean {
  return Object.keys(s).every((k) => allowed.has(k) || IGNORED.has(k));
}

/** A JSON Schema `pattern` as a RegExp (ECMA-262, unicode), or null when it does not compile. */
export function patternOf(pattern: unknown): RegExp | null {
  if (typeof pattern !== 'string') return null;
  try {
    return new RegExp(pattern, 'u');
  } catch {
    return null;
  }
}

export function humanize(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
  return words === '' ? key : words.charAt(0).toUpperCase() + words.slice(1);
}

/** An enum value's name from `x-labels`, else `fallback`. */
function labelOf(labels: unknown, value: unknown, fallback: string): string {
  const l = isObj(labels) && Object.prototype.hasOwnProperty.call(labels, String(value)) ? labels[String(value)] : undefined;
  return typeof l === 'string' && l !== '' ? l : fallback;
}

/** Compiles one property schema; `depth` 0 is a top-level property, 1 is inside a nested object. */
function compileField(key: string, path: string, raw: unknown, required: boolean, depth: number): FieldSpec {
  const spec = compileKnown(key, path, raw, required, depth);
  // A required setting the form cannot edit would block saving without saying why.
  return spec.kind === 'unsupported' && required ? { ...spec, kind: 'invalid', reason: CANNOT_EDIT_REASON } : spec;
}

function compileKnown(key: string, path: string, raw: unknown, required: boolean, depth: number): FieldSpec {
  const s = isObj(raw) ? raw : {};
  const base: Base = {
    key,
    path,
    title: typeof s.title === 'string' && s.title !== '' ? s.title : humanize(key),
    required,
    ...(typeof s.description === 'string' && s.description !== '' ? { description: s.description } : {}),
    ...('default' in s ? { default: s.default } : {}),
    // A `const` has exactly one valid value: it is shown read-only and submitted as that value.
    ...(!('default' in s) && 'const' in s ? { default: s.const } : {}),
  };
  const unsupported: FieldSpec = { ...base, kind: 'unsupported' };
  if (!isObj(raw)) return unsupported;
  const invalid = (reason: string): FieldSpec => ({ ...base, kind: 'invalid', reason });

  // Annotations first: they decide how the field is filled, whatever its type or enum says.
  if ('x-context' in s || (typeof s.default === 'string' && LEGACY_CONTEXT.test(s.default))) {
    const name = 'x-context' in s ? s['x-context'] : LEGACY_CONTEXT.exec(s.default as string)![1];
    if (typeof name !== 'string' || !CONTEXT_NAME.test(name)) return invalid('x-context must be a context name such as "personId".');
    return { ...base, kind: 'context', name };
  }
  let source: FieldOptions | null;
  try {
    source = fieldOptionsOf(s, key);
  } catch (e) {
    return invalid(e instanceof Error ? e.message : String(e));
  }
  if (source !== null) {
    const known = new Set([...Array.from(ALLOWED[typeof s.type === 'string' ? s.type : ''] ?? []), 'x-options', 'enum']);
    if (!onlyKnownKeys(s, known)) return invalid(`${key}: x-options is combined with keywords this form cannot read.`);
    if (s.type === 'string' && (s.format === undefined || s.format === 'uuid')) {
      return { ...base, kind: 'choice', source, valueType: 'string' };
    }
    if (s.type === 'integer' || s.type === 'number') return { ...base, kind: 'choice', source, valueType: 'number' };
    if (s.type === 'array' && isObj(s.items) && s.items.type === 'string' && optLen(s.minItems) && optLen(s.maxItems)) {
      return {
        ...base,
        kind: 'choices',
        source,
        ...(s.minItems !== undefined ? { minItems: s.minItems as number } : {}),
        ...(s.maxItems !== undefined ? { maxItems: s.maxItems as number } : {}),
      };
    }
    return invalid(`${key}: x-options is not supported on this kind of field.`);
  }

  if ('enum' in s) {
    const opts = s.enum;
    if (!onlyKnownKeys(s, ALLOWED.enum!) || !Array.isArray(opts) || opts.length === 0) return unsupported;
    if (!opts.every((o) => ['string', 'number', 'boolean'].includes(typeof o))) return unsupported;
    if (s.type !== undefined && !opts.every((o) => typeof o === (s.type === 'integer' ? 'number' : s.type))) {
      return unsupported;
    }
    return { ...base, kind: 'enum', options: opts as (string | number | boolean)[], labels: opts.map((o) => labelOf(s['x-labels'], o, textOf(o))) };
  }

  const type = s.type;
  if (typeof type !== 'string' || !(type in ALLOWED) || !onlyKnownKeys(s, ALLOWED[type]!)) return unsupported;

  switch (type) {
    case 'string': {
      const format = s.format;
      if (format !== undefined && !FORMATS.has(format as StringFormat)) return unsupported;
      if (!optLen(s.minLength) || !optLen(s.maxLength)) return unsupported;
      if (s['x-secret'] !== undefined && typeof s['x-secret'] !== 'boolean') return unsupported;
      if (s.pattern !== undefined && patternOf(s.pattern) === null) return unsupported;
      return {
        ...base,
        kind: 'string',
        secret: s['x-secret'] === true,
        ...(format !== undefined ? { format: format as StringFormat } : {}),
        ...(s.minLength !== undefined ? { minLength: s.minLength as number } : {}),
        ...(s.maxLength !== undefined ? { maxLength: s.maxLength as number } : {}),
        ...(s.pattern !== undefined ? { pattern: s.pattern as string } : {}),
      };
    }
    case 'number':
    case 'integer':
      if (!optNum(s.minimum) || !optNum(s.maximum) || !optNum(s.exclusiveMinimum)) return unsupported;
      return {
        ...base,
        kind: 'number',
        integer: type === 'integer',
        ...(s.minimum !== undefined ? { minimum: s.minimum as number } : {}),
        ...(s.maximum !== undefined ? { maximum: s.maximum as number } : {}),
        ...(s.exclusiveMinimum !== undefined ? { above: s.exclusiveMinimum as number } : {}),
      };
    case 'boolean':
      return { ...base, kind: 'boolean' };
    case 'array': {
      const items = s.items;
      if (!isObj(items) || items.type !== 'string') return unsupported;
      if (!optLen(s.minItems) || !optLen(s.maxItems)) return unsupported;
      const listed = items.enum;
      if (
        Array.isArray(listed) &&
        listed.length > 0 &&
        listed.every((v) => typeof v === 'string' && v !== '') &&
        onlyKnownKeys(items, new Set(['type', 'enum', 'x-labels']))
      ) {
        return {
          ...base,
          kind: 'choices',
          source: { kind: 'static', items: (listed as string[]).map((v) => ({ value: v, label: labelOf(items['x-labels'], v, humanize(v)) })) },
          ...(s.minItems !== undefined ? { minItems: s.minItems as number } : {}),
          ...(s.maxItems !== undefined ? { maxItems: s.maxItems as number } : {}),
        };
      }
      if (!onlyKnownKeys(items, ALLOWED.string!) || items.format !== undefined || items['x-secret'] !== undefined) {
        return unsupported;
      }
      if (!optLen(items.minLength) || !optLen(items.maxLength)) return unsupported;
      return {
        ...base,
        kind: 'tags',
        ...(items.minLength !== undefined ? { minLength: items.minLength as number } : {}),
        ...(items.maxLength !== undefined ? { maxLength: items.maxLength as number } : {}),
        ...(s.minItems !== undefined ? { minItems: s.minItems as number } : {}),
        ...(s.maxItems !== undefined ? { maxItems: s.maxItems as number } : {}),
      };
    }
    case 'object': {
      if (depth >= 1) return unsupported;
      const fields = compileProperties(s, path, depth + 1);
      return fields === null ? unsupported : { ...base, kind: 'object', fields };
    }
    default:
      return unsupported;
  }
}

/** Fields of an object schema, or `null` when its `properties`/`required` are malformed. */
function compileProperties(s: Record<string, unknown>, parentPath: string, depth: number): FieldSpec[] | null {
  const props = s.properties ?? {};
  if (!isObj(props)) return null;
  const req = s.required ?? [];
  if (!Array.isArray(req) || !req.every((r) => typeof r === 'string')) return null;
  if (s.additionalProperties !== undefined && typeof s.additionalProperties !== 'boolean') return null;
  const fields: FieldSpec[] = [];
  Object.keys(props).forEach((key, i) => {
    if (key === '__proto__') return;
    const path = parentPath === '' ? `f${i}` : `${parentPath}.f${i}`;
    fields.push(compileField(key, path, props[key], (req as string[]).includes(key), depth));
  });
  return fields;
}

/** Compiles a root schema: `null` when it is not a supported object schema (whole-form fallback). */
export function compileSchema(schema: unknown): FieldSpec[] | null {
  try {
    if (!isObj(schema)) return null;
    if (schema.type !== undefined && schema.type !== 'object') return null;
    if (schema.type === undefined && schema.properties === undefined) return null;
    if (!onlyKnownKeys(schema, ALLOWED.object!)) return null;
    return compileProperties(schema, '', 0);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Field renderers (our `form`, `input`, `select`, `switch`, `textarea`, `badge`).
 * ---------------------------------------------------------------------------------------------- */

function FieldLabel({ spec }: { spec: FieldSpec }) {
  return (
    <FormLabel>
      {spec.title}
      {spec.required ? (
        <span className="text-destructive" aria-hidden="true">
          {' '}
          *
        </span>
      ) : null}
    </FormLabel>
  );
}

function inputType(spec: Extract<FieldSpec, { kind: 'string' }>): string {
  if (spec.secret || spec.format === 'password') return 'password';
  if (spec.format === 'email') return 'email';
  if (spec.format === 'uri') return 'url';
  if (spec.format === 'date-time') return 'datetime-local';
  return 'text';
}

function StringField({
  spec,
  control,
  storedSecret,
}: {
  spec: Extract<FieldSpec, { kind: 'string' }>;
  control: Control<FieldValues>;
  storedSecret: boolean;
}) {
  const secret = spec.secret;
  return (
    <FormField
      control={control}
      name={spec.path}
      render={({ field }) => (
        <FormItem>
          <FieldLabel spec={spec} />
          <FormControl>
            <Input
              type={inputType(spec)}
              aria-required={spec.required || undefined}
              autoComplete={secret || spec.format === 'password' ? 'new-password' : undefined}
              placeholder={
                secret ? (storedSecret ? 'Stored. Enter a new value to replace it' : 'Not set') : undefined
              }
              name={field.name}
              ref={field.ref}
              onBlur={field.onBlur}
              value={typeof field.value === 'string' ? field.value : ''}
              onChange={(e) => field.onChange(e.target.value)}
            />
          </FormControl>
          {spec.description ? <FormDescription>{spec.description}</FormDescription> : null}
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function NumberField({ spec, control }: { spec: Extract<FieldSpec, { kind: 'number' }>; control: Control<FieldValues> }) {
  return (
    <FormField
      control={control}
      name={spec.path}
      render={({ field }) => (
        <FormItem>
          <FieldLabel spec={spec} />
          <FormControl>
            <Input
              type="number"
              inputMode={spec.integer ? 'numeric' : 'decimal'}
              step={spec.integer ? 1 : 'any'}
              aria-required={spec.required || undefined}
              name={field.name}
              ref={field.ref}
              onBlur={field.onBlur}
              value={typeof field.value === 'string' ? field.value : ''}
              onChange={(e) => field.onChange(e.target.value)}
            />
          </FormControl>
          {spec.description ? <FormDescription>{spec.description}</FormDescription> : null}
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function BooleanField({ spec, control }: { spec: Extract<FieldSpec, { kind: 'boolean' }>; control: Control<FieldValues> }) {
  return (
    <FormField
      control={control}
      name={spec.path}
      render={({ field }) => (
        <FormItem>
          <div className="flex items-center gap-2.5">
            <FormControl>
              <Switch checked={field.value === true} onCheckedChange={(v) => field.onChange(v === true)} />
            </FormControl>
            <FieldLabel spec={spec} />
          </div>
          {spec.description ? <FormDescription>{spec.description}</FormDescription> : null}
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function EnumField({ spec, control }: { spec: Extract<FieldSpec, { kind: 'enum' }>; control: Control<FieldValues> }) {
  return (
    <FormField
      control={control}
      name={spec.path}
      render={({ field }) => (
        <FormItem>
          <FieldLabel spec={spec} />
          <Select
            value={typeof field.value === 'string' && field.value !== '' ? field.value : undefined}
            onValueChange={(v) => field.onChange(v)}
          >
            <FormControl>
              <SelectTrigger aria-required={spec.required || undefined}>
                <SelectValue placeholder="Select…" />
              </SelectTrigger>
            </FormControl>
            <SelectContent>
              {spec.options.map((o, i) => (
                <SelectItem key={i} value={String(i)}>
                  {spec.labels[i] ?? textOf(o)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {spec.description ? <FormDescription>{spec.description}</FormDescription> : null}
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

/** Smallest local tag input (`components/ui` has none): an `Input` that adds `Badge`s on Enter or comma. */
function TagInput({
  value,
  onChange,
  ...inputProps
}: { value: string[]; onChange: (v: string[]) => void } & Omit<ComponentProps<'input'>, 'value' | 'onChange'>) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const t = draft.trim();
    if (t !== '' && !value.includes(t)) onChange([...value, t]);
    setDraft('');
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      add();
    } else if (e.key === 'Backspace' && draft === '' && value.length > 0) {
      onChange(value.slice(0, -1));
    }
  };
  return (
    <div className="flex flex-col gap-2">
      {value.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {value.map((tag) => (
            <Badge key={tag} variant="secondary" appearance="light" className="gap-1">
              {tag}
              <BadgeButton aria-label={`Remove ${tag}`} onClick={() => onChange(value.filter((t) => t !== tag))}>
                <X animated={false} />
              </BadgeButton>
            </Badge>
          ))}
        </div>
      ) : null}
      <Input
        {...inputProps}
        value={draft}
        placeholder="Type and press Enter"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={(e) => {
          add();
          inputProps.onBlur?.(e);
        }}
      />
    </div>
  );
}

function TagsField({ spec, control }: { spec: Extract<FieldSpec, { kind: 'tags' }>; control: Control<FieldValues> }) {
  return (
    <FormField
      control={control}
      name={spec.path}
      render={({ field }) => (
        <FormItem>
          <FieldLabel spec={spec} />
          <FormControl>
            <TagInput
              aria-required={spec.required || undefined}
              name={field.name}
              ref={field.ref}
              onBlur={field.onBlur}
              value={Array.isArray(field.value) ? (field.value as string[]) : []}
              onChange={(v) => field.onChange(v)}
            />
          </FormControl>
          {spec.description ? <FormDescription>{spec.description}</FormDescription> : null}
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

/* ------------------------------------------------------------------------------------------------
 * Choices and page context. `SchemaForm` provides the provider scope and the page context here, so a
 * field inside a nested object gets them too.
 * ---------------------------------------------------------------------------------------------- */

export interface FormEnv {
  /** Which connected provider a `provider` source asks. */
  scope: OptionsScope;
  /** The provider's name, for messages ("Could not load from HeyReach."). */
  vendorLabel?: string;
  /** The page's context (`personId`, `campaignId`), for `x-context` fields. */
  context: Record<string, unknown>;
}

export const FormEnvContext = createContext<FormEnv>({ scope: {}, context: {} });

/** A value a choice field stores (choices keep their own type: HeyReach ids stay numbers). */
export type ChoiceValue = string | number;

export const isChoiceValue = (x: unknown): x is ChoiceValue => typeof x === 'string' || typeof x === 'number';

/** A sibling's current form value as a dependency value, or undefined when it has none. */
function depValueOf(spec: FieldSpec | undefined, raw: unknown, context: Record<string, unknown>): ChoiceValue | undefined {
  const ok = (v: unknown): v is ChoiceValue => (typeof v === 'string' && v !== '') || (typeof v === 'number' && Number.isFinite(v));
  if (spec === undefined) return undefined;
  switch (spec.kind) {
    case 'choice':
    case 'string':
      return ok(raw) ? raw : undefined;
    case 'number': {
      const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
      return Number.isFinite(n) ? n : undefined;
    }
    case 'enum': {
      const o = typeof raw === 'string' && raw !== '' ? spec.options[Number(raw)] : undefined;
      return ok(o) ? o : undefined;
    }
    case 'context': {
      const v = context[spec.name];
      return ok(v) ? v : undefined;
    }
    default:
      return undefined;
  }
}

function ChoiceControl({
  spec,
  value,
  onChange,
  onBlur,
  siblings,
}: {
  spec: Extract<FieldSpec, { kind: 'choice' | 'choices' }>;
  value: unknown;
  onChange: (v: unknown) => void;
  onBlur: () => void;
  siblings: FieldSpec[];
}) {
  const { control } = useFormContext();
  const env = useContext(FormEnvContext);
  const { formItemId, error } = useFormField();
  const dependsOn = spec.source.kind === 'provider' ? (spec.source.dependsOn ?? {}) : {};
  const names = Object.keys(dependsOn);
  const targets = names.map((n) => siblings.find((f) => f.key === dependsOn[n]));
  const paths = targets.map((t) => t?.path ?? '');
  const watched = useWatch({ control, name: paths, disabled: paths.length === 0 }) as unknown;
  const raws = Array.isArray(watched) ? watched : [];
  const deps: Record<string, ChoiceValue | undefined> = {};
  const dependencyLabels: Record<string, string> = {};
  names.forEach((n, i) => {
    deps[n] = depValueOf(targets[i], raws[i], env.context);
    dependencyLabels[n] = targets[i]?.title ?? humanize(n);
  });
  const multiple = spec.kind === 'choices';
  const current = multiple
    ? Array.isArray(value)
      ? (value as unknown[]).filter(isChoiceValue)
      : []
    : typeof value === 'string' || typeof value === 'number'
      ? value
      : null;
  return (
    <div onBlur={onBlur}>
      <RemoteSelect
        id={formItemId}
        source={spec.source}
        scope={env.scope}
        multiple={multiple}
        value={current}
        onChange={onChange}
        deps={deps}
        dependencyLabels={dependencyLabels}
        context={env.context}
        aria-invalid={!!error}
        {...(env.vendorLabel !== undefined ? { vendorLabel: env.vendorLabel } : {})}
      />
    </div>
  );
}

function ChoiceField({
  spec,
  control,
  siblings,
}: {
  spec: Extract<FieldSpec, { kind: 'choice' | 'choices' }>;
  control: Control<FieldValues>;
  siblings: FieldSpec[];
}) {
  return (
    <FormField
      control={control}
      name={spec.path}
      render={({ field }) => (
        <FormItem>
          <FieldLabel spec={spec} />
          <ChoiceControl spec={spec} value={field.value} onChange={field.onChange} onBlur={field.onBlur} siblings={siblings} />
          {spec.description ? <FormDescription>{spec.description}</FormDescription> : null}
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

/** A field the form cannot offer: its title and why, in the error style. */
function InvalidField({ spec }: { spec: Extract<FieldSpec, { kind: 'invalid' }> }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-sm font-medium text-foreground">
        {spec.title}
        {spec.required ? (
          <span className="text-destructive" aria-hidden="true">
            {' '}
            *
          </span>
        ) : null}
      </div>
      <p className="text-xs text-destructive">{spec.reason}</p>
    </div>
  );
}

/** Pretty JSON for the read-only fallback; never throws. */
function jsonText(value: unknown): string {
  if (value === undefined) return '';
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return textOf(value);
  }
}

const UNSUPPORTED_NOTICE = "This field can't be edited here; its current value is kept.";

/** Read-only JSON of a value whose schema the form does not support. */
export function UnsupportedField({ title, value, notice = UNSUPPORTED_NOTICE }: { title: string; value: unknown; notice?: string }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-2.5">
      <Label htmlFor={id}>{title}</Label>
      <Textarea id={id} readOnly value={jsonText(value)} rows={3} className="font-mono text-xs" />
      <div className="text-xs text-muted-foreground -mt-0.5">{notice}</div>
    </div>
  );
}

/**
 * Renders one compiled field; `stored` is the incoming value at the same level (for secrets/fallbacks),
 * `siblings` the fields of that level (a choice reads the ones it depends on).
 */
export function SchemaField({ spec, stored, siblings = [] }: { spec: FieldSpec; stored: Record<string, unknown>; siblings?: FieldSpec[] }) {
  const { control } = useFormContext();
  const current = Object.prototype.hasOwnProperty.call(stored, spec.key) ? stored[spec.key] : undefined;
  switch (spec.kind) {
    case 'string':
      return (
        <StringField
          spec={spec}
          control={control}
          storedSecret={spec.secret && current !== undefined && current !== null && current !== ''}
        />
      );
    case 'number':
      return <NumberField spec={spec} control={control} />;
    case 'boolean':
      return <BooleanField spec={spec} control={control} />;
    case 'enum':
      return <EnumField spec={spec} control={control} />;
    case 'tags':
      return <TagsField spec={spec} control={control} />;
    case 'choice':
    case 'choices':
      return <ChoiceField spec={spec} control={control} siblings={siblings} />;
    case 'context':
      return null; // filled from the page, never shown
    case 'invalid':
      // A required setting the form cannot edit but that has a value to keep shows as before: read-only.
      if (spec.reason === CANNOT_EDIT_REASON && (current !== undefined || spec.default !== undefined)) {
        return <UnsupportedField title={spec.title} value={current !== undefined ? current : spec.default} />;
      }
      return <InvalidField spec={spec} />;
    case 'object': {
      const inner = isObj(current) ? current : {};
      return (
        <fieldset className="flex flex-col gap-5 rounded-lg border border-border p-4">
          <legend className="px-1 text-sm font-medium text-foreground">
            {spec.title}
            {spec.required ? <span className="text-destructive"> *</span> : null}
          </legend>
          {spec.description ? <div className="text-xs text-muted-foreground">{spec.description}</div> : null}
          {spec.fields.map((f) => (
            <SchemaField key={f.path} spec={f} stored={inner} siblings={spec.fields} />
          ))}
        </fieldset>
      );
    }
    case 'unsupported':
      return <UnsupportedField title={spec.title} value={current !== undefined ? current : spec.default} />;
  }
}

export { isObj };
