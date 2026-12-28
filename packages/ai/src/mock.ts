// Scripted model for end-to-end runs (`ZTR_AI_MOCK=1`). It never calls a provider: it
// answers every structured call with a value built from the JSON schema the AI SDK passes in
// `responseFormat`, so any `runStructured` schema gets a valid object. The offer interview is
// scripted: two questions, then the summary. Refused when NODE_ENV is production.
import type { LanguageModel } from 'ai';
import { ZtrError } from '@ztr/sdk';

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** True when `ZTR_AI_MOCK=1`; throws when that is set together with NODE_ENV=production. */
export function aiMockEnabled(env: Record<string, string | undefined> = process.env): boolean {
  if (env.ZTR_AI_MOCK !== '1') return false;
  if (env.NODE_ENV === 'production') {
    throw new ZtrError('forbidden', 'ZTR_AI_MOCK is refused when NODE_ENV is production');
  }
  return true;
}

/** A minimal value that satisfies `schema` (objects get every property, unions their first non-null branch). */
export function sampleFromSchema(schema: unknown, depth = 0): unknown {
  if (!isObj(schema) || depth > 12) return null;
  if ('const' in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum.find((v) => v !== null) ?? schema.enum[0];
  for (const key of ['anyOf', 'oneOf'] as const) {
    const branches = schema[key];
    if (Array.isArray(branches) && branches.length > 0) {
      const pick = branches.find((b) => !(isObj(b) && b.type === 'null')) ?? branches[0];
      return sampleFromSchema(pick, depth + 1);
    }
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    return Object.assign({}, ...schema.allOf.map((s) => sampleFromSchema(s, depth + 1) as object));
  }
  let type = schema.type;
  if (Array.isArray(type)) type = type.find((t) => t !== 'null') ?? type[0];
  if (type === undefined && isObj(schema.properties)) type = 'object';
  switch (type) {
    case 'object': {
      const out: Json = {};
      const props = isObj(schema.properties) ? schema.properties : {};
      for (const [k, s] of Object.entries(props)) out[k] = sampleFromSchema(s, depth + 1);
      return out;
    }
    case 'array': {
      const n = Math.max(1, typeof schema.minItems === 'number' ? schema.minItems : 1);
      const max = typeof schema.maxItems === 'number' ? schema.maxItems : n;
      return Array.from({ length: Math.min(n, max) }, () => sampleFromSchema(schema.items, depth + 1));
    }
    case 'string': {
      if (schema.format === 'email') return 'mock@example.com';
      if (schema.format === 'uri' || schema.format === 'url') return 'https://example.com/';
      if (schema.format === 'date-time') return new Date(0).toISOString();
      let s = 'Scripted mock text';
      const min = typeof schema.minLength === 'number' ? schema.minLength : 0;
      while (s.length < min) s += ' mock';
      if (typeof schema.maxLength === 'number') s = s.slice(0, schema.maxLength);
      return s;
    }
    case 'integer':
    case 'number':
      return typeof schema.minimum === 'number' ? schema.minimum : typeof schema.exclusiveMinimum === 'number' ? schema.exclusiveMinimum + 1 : 1;
    case 'boolean':
      return true;
    case 'null':
      return null;
    default:
      return null;
  }
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === 'string' ? p : isObj(p) && typeof p.text === 'string' ? p.text : '')).join('\n');
  }
  return '';
}

/** The scripted answer for one call: the interview asks two questions, everything else is sampled. */
export function scriptedAnswer(schema: unknown, prompt: string): unknown {
  const props = isObj(schema) && isObj(schema.properties) ? schema.properties : null;
  if (props && 'question' in props && 'summary' in props) {
    const asked = Number(/Questions asked so far: (\d+)/.exec(prompt)?.[1] ?? '0');
    if (prompt.includes('You must finish now') || asked >= 2) {
      return { question: null, summary: sampleFromSchema(props.summary) };
    }
    return { question: `Scripted interview question ${asked + 1}?`, summary: null };
  }
  if (!isObj(schema)) return { ok: true };
  return sampleFromSchema(schema);
}

interface CallOptions {
  prompt?: { role: string; content: unknown }[];
  responseFormat?: { type: string; schema?: unknown };
}

/** The scripted language model (AI SDK provider spec v4). */
export function scriptedModel(): LanguageModel {
  return {
    specificationVersion: 'v4',
    provider: 'ztr-mock',
    modelId: 'ztr-scripted',
    supportedUrls: {},
    async doGenerate(opts: CallOptions) {
      const prompt = (opts.prompt ?? []).map((m) => textOf(m.content)).join('\n');
      const schema = opts.responseFormat?.type === 'json' ? opts.responseFormat.schema : undefined;
      return {
        content: [{ type: 'text', text: JSON.stringify(scriptedAnswer(schema, prompt)) }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 50, noCache: 50, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 20, text: 20, reasoning: undefined },
        },
        warnings: [],
      };
    },
    async doStream() {
      throw new ZtrError('unavailable', 'the scripted model does not stream');
    },
  } as unknown as LanguageModel;
}
