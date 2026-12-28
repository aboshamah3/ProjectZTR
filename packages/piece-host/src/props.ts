import type { JsonSchema } from '@ztr/sdk';

/** The slice of an Activepieces property definition that we read. */
export interface PieceProp {
  type: string;
  displayName?: string;
  description?: string;
  required?: boolean;
  defaultValue?: unknown;
  options?: { options?: { label?: string; value: unknown }[] };
}

function enumOf(prop: PieceProp): unknown[] {
  return (prop.options?.options ?? []).map((o) => o.value);
}

/** JSON Schema for one property, or null when the property has no input representation. */
export function propToSchema(prop: PieceProp): JsonSchema | null {
  let schema: JsonSchema;
  switch (prop.type) {
    case 'SHORT_TEXT':
    case 'LONG_TEXT':
    case 'COLOR':
    case 'FILE':
      schema = { type: 'string' };
      break;
    case 'NUMBER':
      schema = { type: 'number' };
      break;
    case 'CHECKBOX':
      schema = { type: 'boolean' };
      break;
    case 'DATE_TIME':
      schema = { type: 'string', format: 'date-time' };
      break;
    case 'STATIC_DROPDOWN':
      schema = { enum: enumOf(prop) };
      break;
    case 'STATIC_MULTI_SELECT_DROPDOWN':
      schema = { type: 'array', items: { enum: enumOf(prop) } };
      break;
    case 'ARRAY':
      schema = { type: 'array' };
      break;
    case 'OBJECT':
    case 'JSON':
    case 'DYNAMIC':
      schema = { type: 'object' };
      break;
    case 'DROPDOWN':
      schema = { type: ['string', 'number', 'boolean', 'object'], 'x-dynamic-options': true };
      break;
    case 'MULTI_SELECT_DROPDOWN':
      schema = { type: 'array', 'x-dynamic-options': true };
      break;
    default:
      return null; // MARKDOWN, CUSTOM and anything unknown
  }
  if (prop.displayName) schema.title = prop.displayName;
  if (prop.description) schema.description = prop.description;
  if (prop.defaultValue !== undefined) schema.default = prop.defaultValue;
  return schema;
}

export function propsToJsonSchema(props: Record<string, PieceProp>): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const [name, prop] of Object.entries(props)) {
    const s = propToSchema(prop);
    if (!s) continue;
    properties[name] = s;
    if (prop.required) required.push(name);
  }
  return { type: 'object', properties, required, additionalProperties: true };
}
