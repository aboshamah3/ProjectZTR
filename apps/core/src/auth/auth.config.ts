// Better Auth: users, workspaces (organizations), roles, workspace API keys and the
// OAuth 2.1 authorization server for MCP clients.
//
// Regenerate the Drizzle auth schema after changing plugins:
//   npx auth@1.7.28 generate --config apps/core/src/auth/auth.config.ts \
//     --output packages/db/src/schema/auth.ts -y
// The CLI reads the `auth` export below, built from placeholder dependencies (it never connects).
import { asc, eq } from 'drizzle-orm';
import { betterAuth, type Auth as BetterAuth, type BetterAuthOptions } from 'better-auth';
import { jwt, organization, type DefaultOrganizationPlugin } from 'better-auth/plugins';
import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { apiKey } from '@better-auth/api-key';
import { mcp } from '@better-auth/mcp';
import { schema as authSchema, type Db } from '@ztr/db';
import type { Env } from '../env.js';
import { ac, roles } from './roles.js';
import { apiKeyGuard } from './api-key-guard.js';
import { endOutdatedSignIn } from './password-reset.js';

export interface AuthDeps {
  env: Pick<Env, 'ZTR_BASE_URL' | 'ZTR_WEB_ORIGIN' | 'BETTER_AUTH_SECRET'>;
  db: Db;
}

/** Scopes the authorization server knows; `operator` is the owner's operator scope. */
export const OAUTH_SCOPES = ['openid', 'profile', 'email', 'offline_access', 'mcp:tools', 'operator'];
/**
 * Scopes a dynamically registered client gets: every scope the discovery documents advertise,
 * never `operator`. Remote connectors register without `scope` and then authorize with the
 * advertised scopes, so anything advertised but not granted here ends in `invalid_scope`.
 */
export const CLIENT_REGISTRATION_DEFAULT_SCOPES = ['openid', 'profile', 'email', 'offline_access', 'mcp:tools'];
/**
 * Scopes the discovery documents advertise (authorization server and protected resource).
 * `operator` is left out: no registered client is granted it, and an OAuth sign-in's operator
 * power comes from the owner role, not from a scope (mcp/auth.ts).
 */
export const ADVERTISED_SCOPES = OAUTH_SCOPES.filter((s) => s !== 'operator');

// The inferred instance type is too large for declaration emit (TS7056). Each plugin is
// built by a small factory whose type fits, and the instance type is written as an alias
// over them, so `Auth` keeps the fully typed `api`.
// Workspaces are created only by the instance claim (bootstrap.ts), never by a signed-in user.
type OrganizationPluginOptions = { ac: typeof ac; roles: typeof roles; allowUserToCreateOrganization: false };
const organizationPlugin = (): DefaultOrganizationPlugin<OrganizationPluginOptions> =>
  organization<OrganizationPluginOptions>({ ac, roles, allowUserToCreateOrganization: false });
const apiKeyPlugin = (): ReturnType<typeof apiKey> =>
  apiKey([
    {
      configId: 'workspace',
      defaultPrefix: 'ztr_',
      references: 'organization',
      enableMetadata: true,
      rateLimit: { enabled: false },
    },
  ]);
type JwtPluginOptions = { disableSettingJwtHeader: true };
const jwtPlugin = (): ReturnType<typeof jwt<JwtPluginOptions>> =>
  jwt<JwtPluginOptions>({ disableSettingJwtHeader: true });
const mcpPlugin = (baseURL: string): ReturnType<typeof mcp> =>
  mcp({
    // Pages are served by the web server; core implements no HTML for them.
    loginPage: '/sign-in',
    consentPage: '/consent',
    resource: `${baseURL}/mcp`,
    scopes: OAUTH_SCOPES,
    advertisedMetadata: { scopes_supported: ADVERTISED_SCOPES },
    allowDynamicClientRegistration: true,
    allowUnauthenticatedClientRegistration: true,
    clientRegistrationDefaultScopes: CLIENT_REGISTRATION_DEFAULT_SCOPES,
    // Desktop assistants (Cursor, Gemini CLI, …) register a `cursor://` or `http://localhost`
    // return address without saying they are native apps; the default `web` would refuse them.
    // `refreshTokenReuseInterval` stays at the plugin's 30 seconds: an assistant that sends the
    // same refresh token twice gets the same answer instead of being signed out.
    clientRegistrationDefaultApplicationType: 'infer',
  });

type ZtrAuthOptions = Omit<BetterAuthOptions, 'plugins'> & {
  plugins: [
    ReturnType<typeof organizationPlugin>,
    ReturnType<typeof apiKeyPlugin>,
    ReturnType<typeof jwtPlugin>,
    ReturnType<typeof mcpPlugin>,
  ];
};
export type Auth = BetterAuth<ZtrAuthOptions>;

/** Better Auth options for ztr. */
export function authOptions({ env, db }: AuthDeps): ZtrAuthOptions {
  // The public origin is fixed by configuration, never derived from the request
  // Host or forwarded headers; cookie security follows its scheme.
  const baseURL = env.ZTR_BASE_URL;
  const secure = new URL(baseURL).protocol === 'https:';
  return {
    baseURL,
    secret: env.BETTER_AUTH_SECRET,
    database: drizzleAdapter(db, { provider: 'pg', schema: authSchema }),
    emailAndPassword: { enabled: true },
    trustedOrigins: [env.ZTR_WEB_ORIGIN],
    disabledPaths: ['/token'],
    advanced: {
      useSecureCookies: secure,
      trustedProxyHeaders: false,
      // SR-1: core resolves the client through ZTR_TRUSTED_PROXIES and always overwrites this
      // header (auth/routes.ts), so Better Auth's limiter keys per client, IPv6 per /64.
      ipAddress: { ipAddressHeaders: ['x-ztr-client-ip'], ipv6Subnet: 64 },
    },
    // Sign-up needs a pending invitation (signup-guard.ts); workspace key metadata (`role`,
    // `operator`, `createdBy`) is set by the server from the caller's membership, never taken
    // from the request (api-key-guard.ts).
    hooks: { before: apiKeyGuard(db) },
    // A new session starts in the user's (oldest) workspace, so a fresh sign-in is usable
    // without a separate organization/set-active call. Switching later is unchanged.
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            if ((session as { activeOrganizationId?: string | null }).activeOrganizationId) return;
            const [m] = await db
              .select({ organizationId: authSchema.member.organizationId })
              .from(authSchema.member)
              .where(eq(authSchema.member.userId, session.userId))
              .orderBy(asc(authSchema.member.createdAt))
              .limit(1);
            if (!m) return;
            return { data: { ...session, activeOrganizationId: m.organizationId } };
          },
          after: async (session, ctx) => await endOutdatedSignIn(db, session, ctx),
        },
      },
    },
    plugins: [organizationPlugin(), apiKeyPlugin(), jwtPlugin(), mcpPlugin(baseURL)],
  };
}

export function createAuth(deps: AuthDeps): Auth {
  return betterAuth<ZtrAuthOptions>(authOptions(deps));
}

/**
 * For `npx auth generate` only, which reads `auth.options`. Built from placeholder
 * dependencies and never initialised, so importing this tool opens no connection.
 */
export const auth: { options: ZtrAuthOptions } = {
  options: authOptions({
    env: {
      ZTR_BASE_URL: 'http://localhost:8787',
      ZTR_WEB_ORIGIN: 'http://localhost:8787',
      BETTER_AUTH_SECRET: 'schema-generation-only-not-a-secret',
    },
    db: {} as Db,
  }),
};
