import { ZtrError, type KeyValue } from '@ztr/sdk';

export type PieceAuth =
  | { type: 'SECRET_TEXT'; secret_text: string }
  | { type: 'CUSTOM_AUTH'; props: Record<string, unknown> }
  | { type: 'OAUTH2'; access_token: string; data: Record<string, unknown> };

export interface PieceDeps {
  store: KeyValue;
  tenantId: string;
  runId: string;
  publicUrl: string;
}

export function unsupported(name: string): never {
  throw new ZtrError('unavailable', `piece context '${name}' is not supported`);
}

/** The auth value as the piece's own code expects it. */
export function authValue(auth: PieceAuth | undefined): unknown {
  if (!auth) return undefined;
  switch (auth.type) {
    case 'SECRET_TEXT':
      return auth.secret_text;
    case 'CUSTOM_AUTH':
      return { ...auth.props };
    case 'OAUTH2':
      return { access_token: auth.access_token, data: auth.data };
  }
}

function scopedKey(deps: PieceDeps, scope: unknown, key: string): string {
  const s = scope === 'FLOW' ? `flow/${deps.runId}` : 'project';
  return `piece/${deps.tenantId}/${s}/${key}`;
}

/** Build the action context the piece sees. The Activepieces engine is not involved. */
export function buildContext(
  auth: PieceAuth | undefined,
  propsValue: Record<string, unknown>,
  deps: PieceDeps,
): Record<string, unknown> {
  const base = deps.publicUrl.replace(/\/+$/, '');
  return {
    auth: authValue(auth),
    propsValue,
    executionType: 'BEGIN',
    store: {
      get: async (key: string, scope?: unknown) => deps.store.get(scopedKey(deps, scope, key)),
      put: async (key: string, value: unknown, scope?: unknown) => {
        await deps.store.set(scopedKey(deps, scope, key), value);
        return value;
      },
      delete: async (key: string, scope?: unknown) => deps.store.delete(scopedKey(deps, scope, key)),
    },
    files: {
      write: async ({ fileName, data }: { fileName: string; data: Uint8Array | string }) => {
        const bytes = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data);
        const safe = encodeURIComponent(fileName);
        await deps.store.set(`piece/${deps.tenantId}/files/${deps.runId}/${safe}`, bytes.toString('base64'));
        return `${base}/files/${deps.runId}/${safe}`;
      },
    },
    project: { id: deps.tenantId, externalId: async () => deps.tenantId },
    server: { apiUrl: `${base}/`, publicUrl: `${base}/`, token: '' },
    run: {
      id: deps.runId,
      isTestRun: false,
      stop: () => unsupported('run.stop'),
      pause: () => unsupported('run.pause'),
      respond: () => unsupported('run.respond'),
      createWaitpoint: () => unsupported('run.createWaitpoint'),
      waitForWaitpoint: () => unsupported('run.waitForWaitpoint'),
    },
    flows: { list: () => unsupported('flows.list'), current: () => unsupported('flows.current') },
    agent: { tools: () => unsupported('agent.tools') },
  };
}
