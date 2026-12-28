import type { ActionRegistry, JsonSchema } from '@ztr/sdk';

/** Drops the draft-7 `$schema` marker so the schema embeds cleanly in an OpenAPI 3.1 document. */
function embed(schema: JsonSchema): JsonSchema {
  const { $schema: _drop, ...rest } = schema;
  return rest;
}

const ERROR_BODY: JsonSchema = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message'],
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        details: {},
      },
    },
  },
};

/**
 * OpenAPI 3.1 document for the action surface: one `POST /api/v1/actions/<id>` path per
 * registered action, built from `registry.describe`.
 */
export function buildOpenApi(registry: ActionRegistry, opts: { serverUrl: string; version?: string }): JsonSchema {
  const paths: Record<string, unknown> = {};
  const ids = registry
    .list()
    .map((d) => d.id)
    .sort();
  for (const id of ids) {
    const d = registry.describe(id);
    const parameters = d.idempotent
      ? [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: false,
            schema: { type: 'string' },
            description: 'Replays return the stored output instead of running the action again.',
          },
        ]
      : [];
    paths[`/api/v1/actions/${id}`] = {
      post: {
        operationId: id,
        summary: d.title,
        description: d.description,
        tags: [d.toolId ?? id.split('.')[0]!],
        parameters,
        requestBody: {
          required: true,
          content: { 'application/json': { schema: embed(d.inputSchema) } },
        },
        responses: {
          '200': { description: 'Action output', content: { 'application/json': { schema: embed(d.outputSchema) } } },
          '202': {
            description: 'approval_required: details.approvalId names the ticket',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          default: {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
        'x-ztr-effects': d.effects,
        'x-ztr-permissions': d.permissions,
        'x-ztr-version': d.version,
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Actions API', version: opts.version ?? '1' },
    servers: [{ url: opts.serverUrl }],
    security: [{ apiKey: [] }, { bearer: [] }, { session: [] }],
    paths,
    components: {
      schemas: { Error: ERROR_BODY },
      securitySchemes: {
        apiKey: { type: 'apiKey', in: 'header', name: 'x-api-key' },
        bearer: { type: 'http', scheme: 'bearer' },
        session: { type: 'apiKey', in: 'cookie', name: 'better-auth.session_token' },
      },
    },
  };
}
