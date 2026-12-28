// OAuth callbacks for mailbox providers: `GET /api/v1/mailboxes/oauth/google/callback`
// and `GET /api/v1/mailboxes/oauth/microsoft/callback`. The provider redirects the
// browser here after consent. The route is unauthenticated: the signed,
// expiring `state` names the workspace and the principal that started the flow. It always
// answers with a redirect back to the mailbox setup page; the code and tokens never appear in
// a log line, an error message or the redirect.
import type { Hono } from 'hono';
import { ZtrError } from '@ztr/sdk';
import type { AppEnv } from '../http/context.js';
import { completeGmailConnect, type GoogleEndpoints } from './gmail.js';
import { completeMicrosoftConnect, type MicrosoftEndpoints } from './graph.js';
import { oauthCallbackPath, type OAuthProviderId } from './oauth.js';

export const MAILBOX_SETUP_PATH = '/settings/tools/mailboxes';

export interface MailboxOAuthRouteOpts {
  /** Google endpoints; tests point them at a stub server. */
  google?: GoogleEndpoints;
  /** Microsoft endpoints; tests point them at a stub server. */
  microsoft?: MicrosoftEndpoints;
  fetch?: typeof fetch;
}

export function mountMailboxOAuth(app: Hono<AppEnv>, opts: MailboxOAuthRouteOpts = {}): void {
  for (const provider of ['google', 'microsoft'] as const satisfies readonly OAuthProviderId[]) mountCallback(app, provider, opts);
}

function mountCallback(app: Hono<AppEnv>, provider: OAuthProviderId, opts: MailboxOAuthRouteOpts): void {
  app.get(oauthCallbackPath(provider), async (c) => {
    const deps = c.get('deps');
    const base = deps.env.ZTR_BASE_URL.replace(/\/+$/, '');
    const back = (q: Record<string, string>) => {
      const r = c.redirect(`${base}${MAILBOX_SETUP_PATH}?${new URLSearchParams(q)}`, 302);
      r.headers.set('cache-control', 'no-store');
      r.headers.set('referrer-policy', 'no-referrer');
      return r;
    };
    const code = c.req.query('code');
    const state = c.req.query('state');
    const denied = c.req.query('error');
    if (denied) return back({ oauth_error: denied.replace(/[^\w.-]/g, '').slice(0, 60) || 'denied' });
    if (!code || !state) return back({ oauth_error: 'invalid_request' });
    try {
      const common = { db: deps.db, baseUrl: base, clock: deps.clock, ...(opts.fetch ? { fetch: opts.fetch } : {}) };
      const r =
        provider === 'microsoft'
          ? await completeMicrosoftConnect({ ...common, ...(opts.microsoft ? { microsoft: opts.microsoft } : {}) }, { code, state })
          : await completeGmailConnect({ ...common, ...(opts.google ? { google: opts.google } : {}) }, { code, state });
      return back({ connected: r.address });
    } catch (err) {
      const code = err instanceof ZtrError ? err.code : 'unavailable';
      if (!(err instanceof ZtrError)) console.error(`[oauth] ${provider} callback failed`);
      return back({ oauth_error: code });
    }
  });
}
