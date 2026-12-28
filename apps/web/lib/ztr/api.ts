import { createClient, errorFromBody, ZtrError } from '@ztr/client';

/** The one browser client for core's action surface (same origin: `/api/v1/actions/*`). */
export const api = createClient({ baseUrl: '' });

export interface SystemStatus {
  initialized: boolean;
  version: string;
}

export interface ClaimInput {
  setupToken: string;
  name: string;
  email: string;
  password: string;
  workspaceName: string;
}

async function requestJson(path: string, init?: RequestInit): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}) },
      credentials: 'same-origin',
    });
  } catch {
    throw new ZtrError('unavailable', 'Could not reach the server');
  }
  const text = await res.text();
  let body: unknown = undefined;
  if (text !== '') {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      throw new ZtrError('unavailable', `HTTP ${res.status}: response is not JSON`);
    }
  }
  if (!res.ok) throw errorFromBody(res.status, body);
  return body;
}

/** `GET /api/v1/system/status` (public): is the instance claimed yet? */
export async function getSystemStatus(): Promise<SystemStatus> {
  const body = (await requestJson('/api/v1/system/status')) as Partial<SystemStatus> | undefined;
  return { initialized: body?.initialized === true, version: String(body?.version ?? '') };
}

/** `POST /api/v1/system/claim`: first-run claim with the setup token. Works once. */
export async function claimInstance(input: ClaimInput): Promise<{ userId: string; workspaceId: string }> {
  return (await requestJson('/api/v1/system/claim', {
    method: 'POST',
    body: JSON.stringify(input),
  })) as { userId: string; workspaceId: string };
}

/** `POST /api/v1/system/reset-password`: a new password for the owner, with the token of a link made on the server. */
export async function resetPassword(input: { token: string; password: string }): Promise<{ email: string }> {
  return (await requestJson('/api/v1/system/reset-password', { method: 'POST', body: JSON.stringify(input) })) as { email: string };
}
