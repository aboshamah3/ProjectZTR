// What an assistant sends, made readable for the action it is for. Some models send a list, an object, a
// number or a yes/no as text (`"emails": "[\"anna@example.com\"]"`), because a workflow tool cannot say the
// type of every field. Where the action's own schema expects one of these and refuses the text, the text is
// read as JSON. A field that may be text is never touched, nothing is guessed, and the executor validates the
// result as strictly as before: only the way it was written down changes, not what was said.
import type { ActionDef } from '@ztr/sdk';

type Issue = { code?: string; expected?: string; path?: PropertyKey[]; errors?: Issue[][] };

/** The kinds of value text is read as. No date, no literal: the `true` of an attestation has to be sent as `true`. */
const KINDS: Record<string, (v: unknown) => boolean> = {
  array: Array.isArray,
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  record: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  number: (v) => typeof v === 'number',
  int: (v) => typeof v === 'number',
  boolean: (v) => typeof v === 'boolean',
};
/** A person's yes is never read out of text. */
const YES = /^(attest|approve|consent|agree|accept|confirm)/i;

/** The kinds the schema would take where `issue` points; for a choice of several, those of each. */
function expectedKinds(issue: Issue): string[] {
  if (issue.code === 'invalid_type' && issue.expected !== undefined) return [issue.expected];
  if (issue.code !== 'invalid_union') return [];
  return (issue.errors ?? []).flatMap((choice) => choice.filter((i) => (i.path ?? []).length === 0).flatMap(expectedKinds));
}

function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  let v = input;
  for (const key of path) {
    if (v === null || typeof v !== 'object' || !Object.hasOwn(v, key)) return undefined;
    v = (v as Record<PropertyKey, unknown>)[key];
  }
  return v;
}

/** A copy of `input` with `value` at `path`, which exists. */
function withValue(input: unknown, [key, ...rest]: readonly PropertyKey[], value: unknown): unknown {
  if (key === undefined) return value;
  const copy = (Array.isArray(input) ? [...input] : { ...(input as object) }) as Record<PropertyKey, unknown>;
  copy[key] = withValue(copy[key], rest, value);
  return copy;
}

/** Text inside read text (a list sent as text in an object sent as text) takes another round. */
const ROUNDS = 4;

/** `input` with text read as JSON where the schema of `def` expects a list, an object, a number or a yes/no there. */
export function readText(def: Pick<ActionDef<any, any>, 'input'>, input: Record<string, unknown>): Record<string, unknown> {
  let out: unknown = input;
  for (let round = 0; round < ROUNDS; round++) {
    const parsed = def.input.safeParse(out);
    if (parsed.success) break;
    let read = false;
    for (const issue of parsed.error.issues as unknown as Issue[]) {
      const path = issue.path ?? [];
      const text = valueAt(out, path);
      if (path.length === 0 || typeof text !== 'string') continue;
      const kinds = expectedKinds(issue);
      if (!kinds.some((k) => Object.hasOwn(KINDS, k))) continue;
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        continue;
      }
      if (!kinds.some((k) => KINDS[k]?.(value))) continue;
      if (typeof value === 'boolean' && path.some((k) => YES.test(String(k)))) continue;
      out = withValue(out, path, value);
      read = true;
    }
    if (!read) break;
  }
  return out as Record<string, unknown>;
}

const TAKES_CSV: ReadonlySet<string> = new Set(['import.csv.preview', 'import.csv.start']);

/** `csv`, a list as plain text, becomes the file the import takes: no assistant has to write base64 by hand. */
function csvAsFile(input: Record<string, unknown>): Record<string, unknown> {
  const { csv, ...rest } = input;
  return typeof csv === 'string' ? { ...rest, contentBase64: Buffer.from(csv, 'utf8').toString('base64') } : input;
}

/** What `executeAction` gets for an assistant's `input` to `def` (an unknown action is refused there). */
export function inputFor(def: ActionDef<any, any> | undefined, input: Record<string, unknown>): Record<string, unknown> {
  if (def === undefined) return input;
  return readText(def, TAKES_CSV.has(def.id) && def.toolId === undefined ? csvAsFile(input) : input);
}
