'use client';

import { useEffect, useState } from 'react';

/** The one generic instruction (no assistant names, no prompts). */
export const ASSISTANT_INSTRUCTION =
  'Add this address to your AI assistant’s connectors, then sign in to ProjectZTR and allow access.';

/** RFC 9728 metadata core serves for its MCP resource; its `resource` is the configured MCP address. */
const METADATA_PATHS = ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'] as const;

/** The MCP address: core's configured resource (`ZTR_BASE_URL`/mcp), else this page's origin + `/mcp`. */
export async function loadMcpAddress(fetcher: typeof fetch = fetch, origin = window.location.origin): Promise<string> {
  for (const path of METADATA_PATHS) {
    try {
      const r = await fetcher(path, { headers: { accept: 'application/json' }, credentials: 'omit' });
      if (!r.ok) continue;
      const body = (await r.json()) as { resource?: unknown };
      if (typeof body.resource === 'string' && /^https?:\/\//.test(body.resource)) return body.resource;
    } catch {
      // try the next one, then the origin
    }
  }
  return `${origin}/mcp`;
}

/** The shared MCP address, or null while it loads. */
export function useMcpAddress(): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void loadMcpAddress().then((u) => live && setUrl(u));
    return () => {
      live = false;
    };
  }, []);
  return url;
}
