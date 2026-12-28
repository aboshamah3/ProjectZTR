import { createAuth, createResetToken, loadEnv, RESET_TOKEN_HOURS } from '@ztr/core';
import { createDb, createPools } from '@ztr/db';

/**
 * `ztr reset-password`: makes a one-time link where the owner chooses a new password, and prints it once. Local
 * only (database and ZTR_DATA_DIR), like `ztr setup-link`: whoever runs it has a shell on the server. The token is
 * in the fragment of the link, which a browser never sends. stdout carries the link alone.
 */
export async function resetPasswordCommand(
  env: Record<string, string | undefined>,
  io: { out(s: string): void; err(s: string): void },
): Promise<number> {
  const coreEnv = loadEnv(env as NodeJS.ProcessEnv);
  const pools = createPools(coreEnv);
  try {
    const db = createDb(pools.app);
    const reset = await createResetToken({ env: coreEnv, db, auth: createAuth({ env: coreEnv, db }) });
    if (reset === null) {
      io.err('This ZTR has no owner yet, so there is no password to reset. Make a setup link instead: ./ztr setup-link\n');
      return 1;
    }
    io.err(
      `Open this link in your browser to choose a new password for ${reset.email}. It works once, for ${RESET_TOKEN_HOURS} hour; any earlier link has stopped working. Whoever has the link can become the owner, so do not share it.\n`,
    );
    io.out(`${coreEnv.ZTR_BASE_URL.replace(/\/+$/, '')}/reset-password#token=${reset.token}\n`);
    return 0;
  } finally {
    await Promise.allSettled([pools.app.end(), pools.owner?.end()]);
  }
}
