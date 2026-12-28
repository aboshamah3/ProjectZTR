// Send counting for a tool's messages per person and the per-account daily cap.
//
// A dispatch counts once it is reserved (`sending`: capacity taken under the channel_account row
// lock by sendDispatch) or accepted by the provider (`accepted`, `delivered`, `bounced`: the bytes
// left). Its time is the provider acceptance (`delivery_event` kind `accepted`), falling back to the
// dispatch's last update. Dispatches waiting to send (`pending_approval`, `approved`, including
// those deferred to the tool's hours) and ones that never left (`cancelled`, `failed`, `held_review`,
// `voided`) do not count. Nor do messages a sequencing tool has in hand (`delegated`), unless the caller asks for them.
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import { senderToolSql } from './sending-rules.js';

const SENT_STATES = sql`('accepted', 'delivered', 'bounced')`;

async function countSends(tx: Tx, scope: SQL, since: Date, planned = false): Promise<number> {
  const res = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n
    from dispatch d
    where ${scope}
      and (
        d.state = 'sending'${planned ? sql` or d.state = 'delegated'` : sql``}
        or (
          d.state in ${SENT_STATES}
          and coalesce(
            (select min(e.occurred_at) from delivery_event e
              where e.dispatch_id = d.id and e.kind = 'accepted'),
            d.updated_at
          ) >= ${since.toISOString()}::timestamptz
        )
      )`);
  return Number(res.rows[0]?.n ?? 0);
}

/**
 * Messages sent or reserved to any of `personIds` since `since` (all campaigns). With `tool`, only the ones that tool
 * sent (`senderToolOf`). `planned` adds the messages handed over to a sequencing tool and not sent yet.
 */
export function countPersonSends(tx: Tx, personIds: string[], since: Date, tool?: string, opts: { planned?: true } = {}): Promise<number> {
  if (personIds.length === 0) return Promise.resolve(0);
  const ids = sql.join(
    personIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const scope = sql`d.person_id in (${ids})`;
  return countSends(tx, tool === undefined ? scope : sql`${scope} and ${senderToolSql} = ${tool}`, since, opts.planned);
}

/**
 * Messages sent or reserved from one channel account since `since` (normally the local day start): dispatches, plus
 * the owner's email notifications reserved on it (`sendOwnerMail`; a definite failure releases its reservation).
 */
export async function countAccountSends(tx: Tx, channelAccountId: string, since: Date): Promise<number> {
  const dispatches = await countSends(tx, sql`d.channel_account_id = ${channelAccountId}::uuid`, since);
  const res = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n
    from notification_delivery n
    where n.channel_account_id = ${channelAccountId}::uuid
      and n.reserved_at >= ${since.toISOString()}::timestamptz`);
  return dispatches + Number(res.rows[0]?.n ?? 0);
}
