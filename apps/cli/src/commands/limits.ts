import { eq } from 'drizzle-orm';
import { APPROVAL_MODES, limitsColumns, limitsOf, loadEnv, loosens, type LimitsPatch, type LooserField } from '@ztr/core';
import { createDb, createPools, schema, withWorkspace } from '@ztr/db';
import { ZtrError } from '@ztr/sdk';

type Env = Record<string, string | undefined>;

export interface LimitsArgs {
  mode?: string;
  spendingLimit?: string;
  day?: string;
  month?: string;
  maxRecipients?: string;
  chatApprovals?: string;
  workspace?: string;
}

/** The flag that names each field core may call looser. */
const FLAG: Record<LooserField, string> = {
  approvalMode: '--mode',
  chatApprovals: '--chat-approvals',
  'spendingLimit.enabled': '--spending-limit',
  'spendingLimit.perDayMicros': '--day',
  'spendingLimit.perMonthMicros': '--month',
  maxRecipients: '--max-recipients',
};

function usd(flag: string, v: string): number {
  const n = Number(v);
  if (v.trim() === '' || !Number.isFinite(n) || n < 0 || n > 1_000_000) {
    throw new ZtrError('invalid_input', `${flag} must be an amount in US dollars (0 to 1000000)`);
  }
  return Math.round(n * 1_000_000);
}

function onOff(flag: string, v: string): boolean {
  if (v !== 'on' && v !== 'off') throw new ZtrError('invalid_input', `${flag} must be on or off`);
  return v === 'on';
}

function parsePatch(a: LimitsArgs): LimitsPatch {
  const p: LimitsPatch = {};
  if (a.mode !== undefined) {
    const mode = APPROVAL_MODES.find((m) => m === a.mode);
    if (!mode) throw new ZtrError('invalid_input', `--mode must be one of: ${APPROVAL_MODES.join(', ')}`);
    p.approvalMode = mode;
  }
  const spending = {
    ...(a.spendingLimit !== undefined ? { enabled: onOff('--spending-limit', a.spendingLimit) } : {}),
    ...(a.day !== undefined ? { perDayMicros: usd('--day', a.day) } : {}),
    ...(a.month !== undefined ? { perMonthMicros: usd('--month', a.month) } : {}),
  };
  if (Object.keys(spending).length > 0) p.spendingLimit = spending;
  if (a.maxRecipients !== undefined) {
    const n = Number(a.maxRecipients);
    if (!Number.isInteger(n) || n < 0 || n > 100_000) throw new ZtrError('invalid_input', '--max-recipients must be a whole number from 0 to 100000');
    p.maxRecipients = n;
  }
  if (a.chatApprovals !== undefined) p.chatApprovals = onOff('--chat-approvals', a.chatApprovals);
  return p;
}

/**
 * `ztr limits get|set`: a local command in the core container. It writes the database directly with
 * DATABASE_URL, like `ztr token create`. An assistant with a shell can run it too, so `set` only keeps
 * or tightens, by core's own rule (`loosens`): one looser value refuses the whole call and names the Settings
 * page, where a signed-in person raises limits. Switching the spending limit on is tighter, whatever its amounts.
 */
export async function limitsCommand(
  sub: string | undefined,
  args: LimitsArgs,
  env: Env,
  io: { out(s: string): void; err(s: string): void },
): Promise<number> {
  if (sub !== 'get' && sub !== 'set') {
    io.err('usage: ztr limits get | ztr limits set [--mode ask_every|ask_launches|within_limits] [--spending-limit on|off] [--day <usd>] [--month <usd>] [--max-recipients <n>] [--chat-approvals on|off]\n');
    return 1;
  }
  const patch = sub === 'set' ? parsePatch(args) : {};
  if (sub === 'set' && Object.keys(patch).length === 0) {
    io.err('limits set needs at least one of --mode, --spending-limit, --day, --month, --max-recipients, --chat-approvals\n');
    return 1;
  }
  const coreEnv = loadEnv(env as NodeJS.ProcessEnv);
  const pools = createPools(coreEnv);
  try {
    const db = createDb(pools.app);
    const owners = await db
      .select({ workspaceId: schema.member.organizationId })
      .from(schema.member)
      .where(eq(schema.member.role, 'owner'))
      .limit(50);
    const ids = [...new Set(owners.map((o) => o.workspaceId))].filter((id) => args.workspace === undefined || id === args.workspace);
    if (ids.length === 0) throw new ZtrError('not_found', 'No workspace found; run `ztr init` first');
    if (ids.length > 1) throw new ZtrError('invalid_input', 'Several workspaces exist; pass --workspace <id>');
    const workspaceId = ids[0]!;
    const limits = await withWorkspace(db, workspaceId, async (tx) => {
      const t = schema.workspaceSettings;
      if (sub === 'set') {
        await tx.insert(t).values({ workspaceId }).onConflictDoNothing({ target: t.workspaceId });
        const [row] = await tx.select().from(t).limit(1).for('update');
        const looser = loosens(limitsOf(row), patch);
        if (looser) {
          // Throwing rolls back the row inserted above.
          throw new ZtrError(
            'forbidden',
            `${FLAG[looser]} would loosen the current limits. This command only makes them tighter; nothing was changed. To raise a limit, sign in and open ${new URL('/settings/sending', coreEnv.ZTR_BASE_URL).href}`,
          );
        }
        await tx.update(t).set({ ...limitsColumns(row, patch), updatedAt: new Date() });
      }
      const [row] = await tx.select().from(t).limit(1);
      return limitsOf(row);
    });
    io.out(`${JSON.stringify({ workspaceId, ...limits })}\n`);
    return 0;
  } finally {
    await Promise.allSettled([pools.app.end(), pools.owner?.end()]);
  }
}
