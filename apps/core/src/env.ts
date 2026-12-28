import { pathToFileURL } from 'node:url';
import { z } from 'zod';

const repoRoot = new URL('../../../', import.meta.url);

const flag = (v: string | undefined): boolean => v === '1';

/**
 * The registry that ships with core: `registry/index.json` under the app root (`/app` in the core
 * image). It is the default ZTR_REGISTRY_URL and the only location trusted without a signature
 * (docs/security.md): whoever can change it can change core's own code. Fixed at build time from the
 * tool's own location, never from configuration or a request.
 */
export const BUNDLED_REGISTRY_URL = new URL('registry/index.json', pathToFileURL(repoRoot.pathname)).href;

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  DATABASE_URL_MIGRATE: z.string().min(1),
  ZTR_SECRET_KEY: z.string().min(1).refine((v) => Buffer.from(v, 'base64').length === 32, {
    message: 'must be base64 for exactly 32 bytes',
  }),
  BETTER_AUTH_SECRET: z.string().min(1),
  ZTR_BASE_URL: z.string().min(1),
  ZTR_WEB_ORIGIN: z.string().min(1).optional(),
  ZTR_DATA_DIR: z.string().min(1).default('./data'),
  ZTR_REGISTRY_URL: z.string().min(1).optional(),
  ZTR_REGISTRY_PUBKEYS: z.string().default(''),
  ZTR_DEV_TRUST_LOCAL_REGISTRY: z.string().optional(),
  ZTR_AI_MOCK: z.string().optional(),
  ZTR_TEST_ALLOW_LOCAL_ADDRESS: z.string().optional(),
  ZTR_TRUSTED_PROXIES: z.string().default(''),
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  NODE_ENV: z.string().optional(),
});

export interface Env {
  DATABASE_URL: string;
  DATABASE_URL_MIGRATE: string;
  ZTR_SECRET_KEY: string;
  BETTER_AUTH_SECRET: string;
  ZTR_BASE_URL: string;
  ZTR_WEB_ORIGIN: string;
  ZTR_DATA_DIR: string;
  ZTR_REGISTRY_URL: string;
  ZTR_REGISTRY_PUBKEYS: string;
  /** True only when the variable is '1' and NODE_ENV is not production. */
  ZTR_DEV_TRUST_LOCAL_REGISTRY: boolean;
  /** True when ZTR_AI_MOCK is '1' (never in production: loadEnv refuses that); core then uses the scripted AI model. */
  ZTR_AI_MOCK: boolean;
  /**
   * For tests and e2e only: lets a campaign launch go out while ZTR_BASE_URL is localhost, private, an IP
   * address or an sslip.io name (`publicAddress`). Off unless the variable is '1'; loadEnv refuses it in
   * production.
   */
  ZTR_TEST_ALLOW_LOCAL_ADDRESS?: boolean;
  /**
   * Proxies whose X-Forwarded-For entries core skips when deriving the client IP for rate limits
   * (CIDRs, IPs or `private_ranges`; empty = trust none). Must match the value Caddy gets.
   */
  ZTR_TRUSTED_PROXIES?: string;
  PORT: number;
  NODE_ENV: string | undefined;
}

/** Zod-validated environment. Throws one error naming every missing or invalid variable (never values). */
export function loadEnv(src: NodeJS.ProcessEnv = process.env): Env {
  const input: Record<string, string> = {};
  for (const key of Object.keys(schema.shape)) {
    const v = src[key];
    if (v !== undefined && v !== '') input[key] = v;
  }
  const parsed = schema.safeParse(input);
  const missing: string[] = [];
  const invalid: string[] = [];
  // The scripted AI model (ZTR_AI_MOCK=1) is for tests and e2e only: production refuses to start.
  if (flag(input.ZTR_AI_MOCK) && input.NODE_ENV === 'production') {
    invalid.push('ZTR_AI_MOCK (refused when NODE_ENV is production)');
  }
  // The same for the switch that lets test stacks on localhost launch campaigns.
  if (flag(input.ZTR_TEST_ALLOW_LOCAL_ADDRESS) && input.NODE_ENV === 'production') {
    invalid.push('ZTR_TEST_ALLOW_LOCAL_ADDRESS (refused when NODE_ENV is production)');
  }
  if (!parsed.success || invalid.length) {
    for (const issue of parsed.success ? [] : parsed.error.issues) {
      const name = String(issue.path[0] ?? '?');
      if (input[name] === undefined) missing.push(name);
      else invalid.push(`${name} (${issue.message})`);
    }
    const parts: string[] = [];
    if (missing.length) parts.push(`missing: ${[...new Set(missing)].join(', ')}`);
    if (invalid.length) parts.push(`invalid: ${[...new Set(invalid)].join(', ')}`);
    throw new Error(`Invalid environment: ${parts.join('; ')}`);
  }
  const e = parsed.data!;
  const production = e.NODE_ENV === 'production';
  return {
    DATABASE_URL: e.DATABASE_URL,
    DATABASE_URL_MIGRATE: e.DATABASE_URL_MIGRATE,
    ZTR_SECRET_KEY: e.ZTR_SECRET_KEY,
    BETTER_AUTH_SECRET: e.BETTER_AUTH_SECRET,
    ZTR_BASE_URL: e.ZTR_BASE_URL,
    ZTR_WEB_ORIGIN: e.ZTR_WEB_ORIGIN ?? e.ZTR_BASE_URL,
    ZTR_DATA_DIR: e.ZTR_DATA_DIR,
    ZTR_REGISTRY_URL: e.ZTR_REGISTRY_URL ?? BUNDLED_REGISTRY_URL,
    ZTR_REGISTRY_PUBKEYS: e.ZTR_REGISTRY_PUBKEYS,
    ZTR_DEV_TRUST_LOCAL_REGISTRY: flag(e.ZTR_DEV_TRUST_LOCAL_REGISTRY) && !production,
    ZTR_AI_MOCK: flag(e.ZTR_AI_MOCK),
    ZTR_TEST_ALLOW_LOCAL_ADDRESS: flag(e.ZTR_TEST_ALLOW_LOCAL_ADDRESS),
    ZTR_TRUSTED_PROXIES: e.ZTR_TRUSTED_PROXIES,
    PORT: e.PORT,
    NODE_ENV: e.NODE_ENV,
  };
}

/**
 * The address campaign mail carries in its unsubscribe link (`ZTR_BASE_URL`), and whether the test-only
 * switch ZTR_TEST_ALLOW_LOCAL_ADDRESS lets an address nobody outside can open pass. Read at the time of the
 * call; the switch never counts in production, also where loadEnv did not run.
 */
export function publicAddress(src: NodeJS.ProcessEnv = process.env): { baseUrl: string | undefined; allowLocal: boolean } {
  return { baseUrl: src.ZTR_BASE_URL || undefined, allowLocal: flag(src.ZTR_TEST_ALLOW_LOCAL_ADDRESS) && src.NODE_ENV !== 'production' };
}

/**
 * Where core keeps its files and whose releases it looks for. The account comes from the one setting that
 * names it, ZTR_IMAGE_ADDRESS (`ghcr.io/<account>`, deploy/.env.template). Only on ghcr.io is that part a
 * GitHub account: with any other registry it could be a stranger's name on GitHub, so there is none.
 */
export function releaseSettings(src: NodeJS.ProcessEnv = process.env): { dataDir: string; account: string | null } {
  const account = /^ghcr\.io\/([a-z0-9](?:-?[a-z0-9]){0,38})\/?$/.exec((src.ZTR_IMAGE_ADDRESS ?? '').trim())?.[1];
  return { dataDir: src.ZTR_DATA_DIR || './data', account: account ?? null };
}
