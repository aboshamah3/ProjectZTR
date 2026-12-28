// Permission ledger: append-only grant/withdraw events per person, contact point,
// channel and purpose. A withdraw always also suppresses the address.
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { isUuid, resolveEntityId } from '../people/people.js';
import { suppress } from './suppression.js';
import { assertChannel, contactMatchesChannel, wrongContactPoint, type Channel } from '../gate/channels.js';
import { channelContactFilter } from '../people/channel-contact.js';

export type PermissionEvent = typeof schema.permissionEvent.$inferSelect;
export type NewPermissionEvent = Omit<
  typeof schema.permissionEvent.$inferInsert,
  'id' | 'workspaceId' | 'createdAt' | 'updatedAt' | 'personId'
> & { personId: string };
export type Purpose = PermissionEvent['purpose'];

const wsId = () => sql<string>`current_setting('app.workspace_id')`;

/** The surviving person plus every id merged into it (active redirects, transitively). */
export async function personAliases(tx: Tx, personId: string): Promise<string[]> {
  const root = await resolveEntityId(tx, 'person', personId);
  const all = new Set<string>([root]);
  let frontier = [root];
  for (let i = 0; i < 16 && frontier.length > 0; i++) {
    const t = schema.entityRedirect;
    const rows = await tx
      .select({ fromId: t.fromId })
      .from(t)
      .where(and(eq(t.entityType, 'person'), inArray(t.toId, frontier), isNull(t.undoneAt)));
    frontier = rows.map((r) => r.fromId).filter((id) => !all.has(id));
    for (const id of frontier) all.add(id);
  }
  return [...all];
}

/**
 * What a recorded event did: the contact points of the event's channel that a withdraw suppressed
 * on that channel (empty for a grant). For email these are the email contact points, as before.
 */
export type RecordPermissionResult = { withdrawnContactPointIds: string[] };

export async function recordPermission(tx: Tx, e: NewPermissionEvent): Promise<RecordPermissionResult> {
  const notFound = () => new ZtrError('not_found', `person "${e.personId}" not found`);
  if (!isUuid(e.personId)) throw notFound();
  const channel: Channel = assertChannel(e.channel ?? 'email');
  const personId = await resolveEntityId(tx, 'person', e.personId);
  const [person] = await tx.select({ id: schema.person.id }).from(schema.person).where(eq(schema.person.id, personId));
  if (!person) throw notFound();

  const cpT = schema.contactPoint;
  let withdrawPoints: { id: string; kind: string; valueCanonical: string }[] = [];
  if (e.contactPointId) {
    if (!isUuid(e.contactPointId)) throw new ZtrError('not_found', `contact point "${e.contactPointId}" not found`);
    const [cp] = await tx
      .select({ id: cpT.id, personId: cpT.personId, kind: cpT.kind, platform: cpT.platform, valueCanonical: cpT.valueCanonical })
      .from(cpT)
      .where(eq(cpT.id, e.contactPointId));
    if (!cp) throw new ZtrError('not_found', `contact point "${e.contactPointId}" not found`);
    if (cp.personId !== personId) {
      throw new ZtrError('invalid_input', 'contact point does not belong to this person', { fields: ['contactPointId'] });
    }
    if (!contactMatchesChannel(cp, channel)) throw wrongContactPoint(channel);
    withdrawPoints = [cp];
  } else if (e.kind === 'withdraw') {
    withdrawPoints = await tx
      .select({ id: cpT.id, kind: cpT.kind, valueCanonical: cpT.valueCanonical })
      .from(cpT)
      .where(and(eq(cpT.personId, personId), channelContactFilter(channel)));
  }

  await tx.insert(schema.permissionEvent).values({ ...e, channel, personId, workspaceId: wsId() });

  if (e.kind === 'withdraw') {
    // A withdrawal suppresses only its own channel: withdrawing WhatsApp leaves email reachable.
    for (const cp of withdrawPoints) {
      await suppress(tx, { channel, canonical: cp.valueCanonical, reason: 'unsubscribe' });
    }
    return { withdrawnContactPointIds: withdrawPoints.map((cp) => cp.id) };
  }
  return { withdrawnContactPointIds: [] };
}

/**
 * The latest grant at `at` that has not expired and is not followed by a withdraw. Events are
 * read for the person and everyone merged into them; person-level events (no contact point)
 * apply to every contact point.
 */
export async function livePermission(
  tx: Tx,
  q: { personId: string; contactPointId: string | null; channel: Channel; purpose: Purpose; at: Date },
): Promise<PermissionEvent | null> {
  if (!isUuid(q.personId)) return null;
  assertChannel(q.channel);
  const ids = await personAliases(tx, q.personId);
  const t = schema.permissionEvent;
  const events = await tx
    .select()
    .from(t)
    .where(
      and(
        inArray(t.personId, ids),
        eq(t.channel, q.channel),
        eq(t.purpose, q.purpose),
        sql`${t.occurredAt} <= ${q.at.toISOString()}`,
        q.contactPointId ? or(isNull(t.contactPointId), eq(t.contactPointId, q.contactPointId)) : isNull(t.contactPointId),
      ),
    )
    .orderBy(desc(t.occurredAt), desc(t.createdAt));

  for (const ev of events) {
    // Newest first: the first withdraw met ends the search; anything older is overridden by it.
    if (ev.kind === 'withdraw') return null;
    if (!ev.expiresAt || ev.expiresAt.getTime() > q.at.getTime()) return ev;
  }
  return null;
}

/** Every event for the person (and merged-away ids), newest first. */
export async function permissionHistory(tx: Tx, personId: string, limit = 200): Promise<PermissionEvent[]> {
  if (!isUuid(personId)) return [];
  const ids = await personAliases(tx, personId);
  const t = schema.permissionEvent;
  return tx
    .select()
    .from(t)
    .where(inArray(t.personId, ids))
    .orderBy(desc(t.occurredAt), desc(t.createdAt))
    .limit(limit);
}
