import { z } from 'zod';
import { ZtrError } from './errors.js';
import type { Choice } from './vocab.js';

export type { Choice } from './vocab.js';

/** A provider option resource: what `tools.options` asks the provider to list (`campaigns`, `accounts`). */
export const OPTION_RESOURCE = /^[a-z][a-z0-9_.-]{0,63}$/;
/** Most items one options page holds. */
export const OPTIONS_PAGE_MAX = 50;
/** An `x-context` value: the page context name, without `$context.`. */
const CONTEXT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Most items a static list may carry (the industry vocabulary has 534). */
const STATIC_ITEMS_MAX = 2000;

export const ChoiceSchema: z.ZodType<Choice> = z
  .object({
    value: z.union([z.string(), z.number()]),
    label: z.string().min(1),
    description: z.string().optional(),
    disabledReason: z.string().optional(),
  })
  .strict();

/**
 * Where a field's choices come from (the JSON Schema annotation `x-options`):
 * - `static`: the list itself.
 * - `action`: a core or tool read action; `output[itemsKey]` is a list of rows, each read with
 *   `valueKey`, `labelKey` and the optional `descriptionKey`. `searchArg` names the input key the
 *   typed search goes to.
 * - `provider`: the connected provider's own list, through `tools.options`. `dependsOn` maps a
 *   dependency name sent to the provider to a sibling property key in the same schema.
 * `allowCustom` lets the person type a value that is not in the list.
 */
export type FieldOptions =
  | { kind: 'static'; items: Choice[]; allowCustom?: boolean }
  | {
      kind: 'action';
      action: string;
      itemsKey: string;
      valueKey: string;
      labelKey: string;
      descriptionKey?: string;
      args?: Record<string, unknown>;
      searchArg?: string;
      allowCustom?: boolean;
    }
  | { kind: 'provider'; resource: string; dependsOn?: Record<string, string>; allowCustom?: boolean };

const Key = z.string().min(1).max(100);

export const FieldOptions: z.ZodType<FieldOptions> = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('static'),
      items: z.array(ChoiceSchema).min(1).max(STATIC_ITEMS_MAX),
      allowCustom: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('action'),
      action: z.string().min(1),
      itemsKey: Key,
      valueKey: Key,
      labelKey: Key,
      descriptionKey: Key.optional(),
      args: z.record(z.string(), z.unknown()).optional(),
      searchArg: Key.optional(),
      allowCustom: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('provider'),
      resource: z.string().regex(OPTION_RESOURCE, 'resource must be a lowercase slug'),
      dependsOn: z.record(z.string().regex(CONTEXT_NAME), z.string().min(1)).optional(),
      allowCustom: z.boolean().optional(),
    })
    .strict(),
]);

/** Input of a provider's `options.list` (and of `tools.options`, beside the tool and provider). */
export const OptionsQuery = z
  .object({
    resource: z.string().regex(OPTION_RESOURCE),
    search: z.string().max(200).optional(),
    cursor: z.string().max(500).optional(),
    dependencies: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  })
  .strict();
export type OptionsQuery = z.infer<typeof OptionsQuery>;

/** One page of choices; `nextCursor` is null on the last page. */
export const OptionsPage = z
  .object({
    items: z.array(ChoiceSchema).max(OPTIONS_PAGE_MAX),
    nextCursor: z.string().nullable(),
  })
  .strict();
export type OptionsPage = z.infer<typeof OptionsPage>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const issuesText = (error: z.ZodError): string =>
  error.issues.map((i) => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ');

/** The validated `x-options` of one property schema, or null when it has none. Throws ZtrError('invalid_input') naming `path` when malformed. */
export function fieldOptionsOf(prop: unknown, path: string): FieldOptions | null {
  if (!isRecord(prop) || !('x-options' in prop)) return null;
  const parsed = FieldOptions.safeParse(prop['x-options']);
  if (!parsed.success) {
    throw new ZtrError('invalid_input', `${path}: x-options is not valid (${issuesText(parsed.error)})`, { path });
  }
  return parsed.data;
}

/** Checks the `x-context` of one property schema, when it has one. */
function assertContext(prop: Record<string, unknown>, path: string): void {
  if (!('x-context' in prop)) return;
  const name = prop['x-context'];
  if (typeof name !== 'string' || !CONTEXT_NAME.test(name)) {
    throw new ZtrError('invalid_input', `${path}: x-context must be a context name such as "personId" (without "$context.")`, { path });
  }
}

/** Validates the annotations of one object level: each property, its `dependsOn` targets and their cycles. */
function assertObjectLevel(properties: Record<string, unknown>, where: string, nested: boolean): void {
  const deps = new Map<string, string[]>();
  for (const [key, prop] of Object.entries(properties)) {
    const path = `${where}.${key}`;
    if (!isRecord(prop)) continue;
    assertContext(prop, path);
    const options = fieldOptionsOf(prop, path);
    if (options?.kind === 'provider' && options.dependsOn) {
      const targets = Object.values(options.dependsOn);
      for (const target of targets) {
        if (target === key) {
          throw new ZtrError('invalid_input', `${path}: x-options.dependsOn names the field itself`, { path });
        }
        if (!Object.hasOwn(properties, target)) {
          throw new ZtrError('invalid_input', `${path}: x-options.dependsOn names "${target}", which is not a property of ${where}`, { path });
        }
      }
      deps.set(key, targets);
    }
    if (nested && prop.type === 'object' && isRecord(prop.properties)) {
      assertObjectLevel(prop.properties, path, false);
    }
  }
  assertNoCycle(deps, where);
}

function assertNoCycle(deps: Map<string, string[]>, where: string): void {
  const done = new Set<string>();
  const visit = (key: string, trail: string[]): void => {
    if (done.has(key)) return;
    const at = trail.indexOf(key);
    if (at >= 0) {
      const cycle = [...trail.slice(at), key].join(' -> ');
      throw new ZtrError('invalid_input', `${where}: x-options.dependsOn forms a cycle (${cycle})`, { path: where });
    }
    for (const next of deps.get(key) ?? []) visit(next, [...trail, key]);
    done.add(key);
  };
  for (const key of deps.keys()) visit(key, []);
}

/** Walks an object schema (one nested level, as the renderer supports) and validates every `x-options` and `x-context`. */
export function assertSchemaAnnotations(schema: unknown, where: string): void {
  if (!isRecord(schema) || !isRecord(schema.properties)) return;
  assertObjectLevel(schema.properties, where, true);
}

/**
 * zod refinement for a JSON Schema the manifest carries inline: any annotation error becomes an
 * issue whose message names the field.
 */
export function refineSchemaAnnotations(where: string) {
  return <T>(schema: T, ctx: z.core.$RefinementCtx<T>): void => {
    try {
      assertSchemaAnnotations(schema, where);
    } catch (e) {
      ctx.addIssue({ code: 'custom', message: e instanceof Error ? e.message : String(e) });
    }
  };
}
