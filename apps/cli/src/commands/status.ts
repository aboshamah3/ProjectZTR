import { createClient } from '@ztr/client';
import { ZtrError } from '@ztr/sdk';

/**
 * `ztr status`: the public `system.status` (`GET /api/v1/system/status`) and, when a key is
 * configured, `system.describe` (core version, capabilities, every tool with state and
 * reason) under `system`. Never prints the key. With `plain` (what `./ztr status` shows) it prints
 * sentences for a person instead, about the address people use, and needs no key.
 */
export async function statusCommand(
  url: string,
  fetchImpl: typeof fetch,
  io: { out(s: string): void; err(s: string): void },
  key?: string,
  plain?: { publicUrl: string },
): Promise<number> {
  const base = url.replace(/\/+$/, '');
  let res: Response;
  try {
    res = await fetchImpl(`${base}/api/v1/system/status`, { headers: { accept: 'application/json' } });
  } catch {
    io.err(`could not reach ${base}\n`);
    return 1;
  }
  if (!res.ok) {
    io.err(`status failed: HTTP ${res.status}\n`);
    return 1;
  }
  const body = (await res.json()) as Record<string, unknown>;
  if (plain) {
    const address = plain.publicUrl.replace(/\/+$/, '');
    io.out(
      `ZTR is running, version ${String(body.version)}.\n` +
        `Web app:             ${address}\n` +
        `For your assistant:  ${address}/mcp\n` +
        (body.initialized === true ? '' : 'Nobody has set it up yet. Start with: ./ztr setup\n'),
    );
    return 0;
  }
  const out: Record<string, unknown> = { url: base, ...body };
  if (key) {
    try {
      out.system = await createClient({ baseUrl: base, apiKey: key, fetch: fetchImpl }).runDynamic('system.describe', {});
    } catch (err) {
      // Only the error code and message: the client never puts the key in either.
      out.systemError = err instanceof ZtrError ? { code: err.code, message: err.message } : { code: 'unavailable' };
    }
  }
  io.out(`${JSON.stringify(out)}\n`);
  return 0;
}
