/**
 * An assistant's sign-in request, kept while the person sets the instance up.
 *
 * Core's authorization server sends the browser to `/sign-in?<request>&sig=…`. Its signature is good for
 * ten minutes, which is short for somebody who first has to get a setup link. So the request is taken up
 * by asking the authorize address again with the assistant's own values: core checks them anew, and the
 * person still answers the consent page. The kept value holds no secret.
 */
const KEY = 'ztr.waiting-assistant';
const KEEP_MS = 60 * 60_000;

/** Parameters core adds when it signs a request (`@better-auth/oauth-provider`, signed-query). */
const ADDED_BY_CORE = new Set(['sig', 'exp', 'ba_iat', 'ba_pl', 'ba_param']);

/** Where to take the request in `search` up again; null when `search` is not an assistant's request. */
export function assistantRequestUrl(search: string): string | null {
  const query = new URLSearchParams(search);
  const signed = new Set(query.getAll('ba_param'));
  if (!query.has('sig') || !query.has('client_id') || !signed.has('client_id')) return null;
  const request = new URLSearchParams();
  query.forEach((value, name) => {
    if (!signed.has(name) || ADDED_BY_CORE.has(name)) return;
    // The person has just signed in: asking for it again would show the form twice.
    const kept = name === 'prompt' ? value.split(' ').filter((p) => p !== 'login').join(' ') : value;
    if (kept !== '' || name !== 'prompt') request.append(name, kept);
  });
  return `/api/auth/oauth2/authorize?${request.toString()}`;
}

/** Keeps the request for the first-run page, which may open in another tab. */
export function keepAssistantRequest(search: string): void {
  if (assistantRequestUrl(search) === null) return;
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ search, at: Date.now() }));
  } catch {
    // Storage is blocked: the sign-in tab still has the request in its address.
  }
}

/** The kept request's address, once; null when there is none or it is older than an hour. */
export function takeAssistantRequest(): string | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    window.localStorage.removeItem(KEY);
    const kept = JSON.parse(raw ?? 'null') as { search?: unknown; at?: unknown } | null;
    if (typeof kept?.search !== 'string' || typeof kept.at !== 'number') return null;
    return Date.now() - kept.at < KEEP_MS ? assistantRequestUrl(kept.search) : null;
  } catch {
    return null;
  }
}
