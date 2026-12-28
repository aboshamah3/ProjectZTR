import { createAuth, createSetupToken, loadEnv, SETUP_TOKEN_HOURS } from '@ztr/core';
import { createDb, createPools } from '@ztr/db';

type Env = Record<string, string | undefined>;

/** Exit code when the instance already has an owner, so a script can tell it from a failure. */
export const EXIT_CLAIMED = 3;

/** A new one-time link and its expiry, or null when the instance has an owner. Any earlier link stops working. */
export async function makeSetupLink(env: Env): Promise<{ url: string; expiresAt: Date } | null> {
  const coreEnv = loadEnv(env as NodeJS.ProcessEnv);
  const pools = createPools(coreEnv);
  try {
    const db = createDb(pools.app);
    const setup = await createSetupToken({ env: coreEnv, db, auth: createAuth({ env: coreEnv, db }) });
    return setup && { url: `${coreEnv.ZTR_BASE_URL.replace(/\/+$/, '')}/first-run#token=${setup.token}`, expiresAt: setup.expiresAt };
  } finally {
    await Promise.allSettled([pools.app.end(), pools.owner?.end()]);
  }
}

/**
 * `ztr setup-link`: makes a new one-time link for claiming this instance and prints it once. Local only
 * (database and ZTR_DATA_DIR), so it runs in the core container. The token is in the fragment of the
 * link, which a browser never sends: no proxy or server log sees it. stdout carries the link alone, or
 * one JSON object with `--json`; the explanation goes to stderr.
 */
export async function setupLinkCommand(
  args: { json: boolean },
  env: Env,
  io: { out(s: string): void; err(s: string): void },
): Promise<number> {
  const setup = await makeSetupLink(env);
  if (setup === null) {
    const signInUrl = `${loadEnv(env as NodeJS.ProcessEnv).ZTR_BASE_URL.replace(/\/+$/, '')}/sign-in`;
    if (args.json) io.out(`${JSON.stringify({ status: 'claimed', signInUrl })}\n`);
    else io.err(`This ZTR already has an owner, so there is no setup link to make. Sign in at ${signInUrl}\n`);
    return EXIT_CLAIMED;
  }
  if (args.json) {
    io.out(`${JSON.stringify({ status: 'ready', setupUrl: setup.url, expiresAt: setup.expiresAt.toISOString() })}\n`);
    return 0;
  }
  io.err(
    `Open this link in your browser to set up ZTR. It works once, for ${SETUP_TOKEN_HOURS} hours; any earlier link has stopped working. Whoever uses it first becomes the owner, so do not share it.\n`,
  );
  io.out(`${setup.url}\n`);
  return 0;
}
