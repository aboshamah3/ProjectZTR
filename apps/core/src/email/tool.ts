// The core mail transports register through the `email` tool.
//
// The SMTP, Gmail API and Microsoft Graph transports stay core code,
// and only `dispatch/send.ts` sends, after the policy gate (unchanged). What the tool decides is
// whether a workspace may use them: a mailbox's transport is looked up by the `email` tool's
// provider id for its kind (`smtp_imap` -> `smtp`, `gmail` -> `gmail`, `microsoft` ->
// `microsoft-graph`), and only while the tool is installed in that workspace and not paused.
// Without it the dispatch fails at once with `not_configured` (no retry, nothing else is tried).
//
// The tool's own `message.send@1` implementation is never called for email (it refuses).
import { eq, sql } from 'drizzle-orm';
import { schema, withWorkspace, type Db, type Tx } from '@ztr/db';
import { ZtrError } from '@ztr/sdk';
import { MESSAGE_SEND_CAPABILITY, notConfigured, type ChannelAccount, type Transport, type TransportResolver } from '../dispatch/transport.js';

export const EMAIL_TOOL_ID = 'email' as const;

/** Mailbox kind -> the `email` tool provider that carries it (tools/email/tool.json). */
export const EMAIL_PROVIDER_FOR_KIND = {
  smtp_imap: 'smtp',
  gmail: 'gmail',
  microsoft: 'microsoft-graph',
} as const satisfies Record<ChannelAccount['kind'], string>;
export type EmailProviderId = (typeof EMAIL_PROVIDER_FOR_KIND)[ChannelAccount['kind']];

export type EmailToolAvailability =
  | { ok: true }
  | { ok: false; reason: 'not_installed' | 'paused'; message: string };

/**
 * Whether the `email` tool lets this workspace send: installed, and not paused (by the user,
 * for re-approval, or because the installed files cannot load). A missing key for an OAuth
 * provider does not stop the other mailboxes: each mailbox carries its own credentials.
 */
export async function emailToolAvailability(tx: Tx): Promise<EmailToolAvailability> {
  const t = schema.toolInstall;
  const [row] = await tx.select({ settings: t.settings }).from(t).where(eq(t.toolId, EMAIL_TOOL_ID)).limit(1);
  if (!row) {
    return { ok: false, reason: 'not_installed', message: `the "${EMAIL_TOOL_ID}" tool is not installed, so no mailbox can send` };
  }
  const s = (row.settings ?? {}) as { pausedByUser?: unknown; reapproval?: unknown; incompatible?: unknown };
  if (s.pausedByUser === true || s.reapproval === true || s.incompatible === true) {
    return { ok: false, reason: 'paused', message: `the "${EMAIL_TOOL_ID}" tool is paused, so no mailbox can send` };
  }
  return { ok: true };
}

/**
 * Transport resolver over the core transports registered under the `email` tool's provider ids.
 * Every lookup reads the tool install of the mailbox's workspace (RLS-scoped).
 */
export function emailToolTransports(
  deps: { db: Db },
  byProvider: Partial<Record<EmailProviderId, Transport>>,
): TransportResolver {
  return async (account) => {
    const avail = await withWorkspace(deps.db, account.workspaceId, (tx) => emailToolAvailability(tx));
    if (!avail.ok) throw notConfigured(avail.message);
    const providerId = EMAIL_PROVIDER_FOR_KIND[account.kind];
    const t = providerId ? byProvider[providerId] : undefined;
    if (!t) {
      throw notConfigured(`no ${MESSAGE_SEND_CAPABILITY} transport is registered for the "${EMAIL_TOOL_ID}" provider ${providerId ?? account.kind}`);
    }
    return t;
  };
}

/** `details.reason` of the uninstall refusal. */
export const MAILBOX_CONNECTED = 'mailbox_connected' as const;

/**
 * Refuses to uninstall the `email` tool while a mailbox of the workspace is connected
 * (status `active`): pause it first (`mailboxes.pause`). Paused and disconnected mailboxes do not
 * block, since there is no way to delete a mailbox record.
 */
export async function assertEmailUninstallable(tx: Tx, toolId: string): Promise<void> {
  if (toolId !== EMAIL_TOOL_ID) return;
  const c = schema.channelAccount;
  const [r] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(c)
    .where(eq(c.status, 'active'));
  const n = r?.n ?? 0;
  if (n > 0) {
    throw new ZtrError(
      'conflict',
      `the "${EMAIL_TOOL_ID}" tool cannot be uninstalled while ${n} mailbox(es) are connected; pause them first (mailboxes.pause)`,
      { reason: MAILBOX_CONNECTED, mailboxes: n },
    );
  }
}
