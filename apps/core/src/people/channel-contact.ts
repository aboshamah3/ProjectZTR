// Which contact point of a person a channel sends to. The gate, the permission
// ledger and the non-email dispatcher resolve contact points through here, so tools and core
// always agree on the recipient of a channel.
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { schema, type Tx } from '@ztr/db';
import { CHANNEL_CONTACT, type Channel } from '../gate/channels.js';
import { personAliases } from '../permission/ledger.js';
import { isUuid } from './people.js';

export type ContactPoint = typeof schema.contactPoint.$inferSelect;

/** SQL filter for the contact points (kind, and platform for `platform_id`) that `channel` sends to. */
export function channelContactFilter(channel: Channel) {
  const t = schema.contactPoint;
  const want = CHANNEL_CONTACT[channel];
  return want.kind === 'platform_id'
    ? and(eq(t.kind, 'platform_id'), eq(t.platform, want.platform!))
    : and(eq(t.kind, want.kind), isNull(t.platform));
}

/** Every contact point of the person (and the people merged into them) that `channel` sends to, oldest first. */
export async function contactPointsForChannel(tx: Tx, personId: string, channel: Channel): Promise<ContactPoint[]> {
  if (!isUuid(personId)) return [];
  const ids = await personAliases(tx, personId);
  const t = schema.contactPoint;
  return tx
    .select()
    .from(t)
    .where(and(inArray(t.personId, ids), channelContactFilter(channel)))
    .orderBy(asc(t.createdAt), asc(t.id));
}

/** The person's contact point for `channel` (the oldest one), or null when they have none. */
export async function contactPointForChannel(tx: Tx, personId: string, channel: Channel): Promise<ContactPoint | null> {
  return (await contactPointsForChannel(tx, personId, channel))[0] ?? null;
}
