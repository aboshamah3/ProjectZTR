import { z } from 'zod';

/**
 * `schema` for a file that a newer ProjectZTR may have written: a field the schema does not know is
 * dropped, at every level, so a new optional field does not break the versions before it. Everything
 * else is refused as `schema` refuses it: a wrong value, a missing field, a broken rule. Our own build
 * checks with `schema` itself, where an unknown field is an error (a typing mistake).
 *
 * It parses, removes the fields named by `unrecognized_keys` from a copy, and parses again. For a union
 * zod names them when one form fits apart from them; an input that fits two forms is refused.
 */
export function lenient<S extends z.ZodType>(schema: S): z.ZodType<z.output<S>> {
  return z.unknown().transform((input, ctx): z.output<S> => {
    let value = input;
    let result = schema.safeParse(value);
    while (!result.success && result.error.issues.some((i) => i.code === 'unrecognized_keys')) {
      if (value === input) value = structuredClone(input);
      if (!dropUnknown(value, result.error.issues)) break;
      result = schema.safeParse(value);
    }
    if (result.success) return result.data;
    for (const { path, message } of result.error.issues) ctx.addIssue({ code: 'custom', path, message });
    return z.NEVER;
  });
}

/** Deletes every field of `value` that `issues` call unknown. False when there was none. */
function dropUnknown(value: unknown, issues: readonly z.core.$ZodIssue[]): boolean {
  let dropped = false;
  for (const issue of issues) {
    if (issue.code !== 'unrecognized_keys') continue;
    const holder = issue.path.reduce<unknown>((v, key) => (v as Record<PropertyKey, unknown> | undefined)?.[key], value);
    if (holder === null || typeof holder !== 'object') continue;
    for (const key of issue.keys) {
      if (Object.hasOwn(holder, key)) dropped = delete (holder as Record<string, unknown>)[key] || dropped;
    }
  }
  return dropped;
}
