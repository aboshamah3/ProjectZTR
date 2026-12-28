// Person merge with undo. Rows move to the survivor and an `entity_redirect` is written.
// Permission events are append-only and are NOT rewritten: readers follow the redirect.
// What moved is recorded in the `person.merged` event so `undoMerge` can put it back.
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { isUuid, resolveEntityId, setRelationship, syncPersonColumns, type Relationship } from './people.js';
import { finishLaunchIfDone } from '../campaigns/enrollment.js';

const MERGED = 'person.merged';
const UNDONE = 'person.merge_undone';

interface EndedEnrollment {
  id: string;
  state: string;
  pausedReason: string | null;
  nextRunAt: string | null;
}
interface Snapshot {
  fromId: string;
  toId: string;
  contactPoints: string[];
  assertions: string[];
  affiliations: { id: string; isPrimary: boolean }[];
  conversations: string[];
  enrollments: string[];
  endedEnrollments: EndedEnrollment[];
  deals: string[];
  /** Set when the merge changed the survivor's relationship (and with it the motion). */
  relationship?: { before: Relationship | null; motionBefore: 'b2b_prospecting' | 'opt_in'; after: Relationship };
}

export interface MergeResult {
  redirectId: string;
  fromId: string;
  toId: string;
  moved: Record<'contactPoints' | 'assertions' | 'affiliations' | 'conversations' | 'enrollments' | 'deals', number>;
  enrollmentsEnded: number;
}

const wsId = async (tx: Tx): Promise<string> =>
  (await tx.execute<{ w: string }>(sql`select current_setting('app.workspace_id') as w`)).rows[0]!.w;

async function lockPeople(tx: Tx, ids: string[]) {
  const rows = await tx
    .select({ id: schema.person.id, erasedAt: schema.person.erasedAt, relationship: schema.person.relationship, motion: schema.person.motion })
    .from(schema.person)
    .where(inArray(schema.person.id, ids))
    .orderBy(schema.person.id)
    .for('update');
  return new Map(rows.map((r) => [r.id, r]));
}

export async function mergePeople(
  tx: Tx,
  input: { fromId: string; toId: string; mergedBy: string },
): Promise<MergeResult> {
  const notFound = (id: string) => new ZtrError('not_found', `person "${id}" not found`);
  if (!isUuid(input.fromId)) throw notFound(input.fromId);
  if (!isUuid(input.toId)) throw notFound(input.toId);
  const fromId = await resolveEntityId(tx, 'person', input.fromId);
  const toId = await resolveEntityId(tx, 'person', input.toId);
  if (fromId === toId) throw new ZtrError('invalid_input', 'cannot merge a person into itself');

  const locked = await lockPeople(tx, [fromId, toId]);
  if (!locked.has(fromId)) throw notFound(input.fromId);
  if (!locked.has(toId)) throw notFound(input.toId);
  if (locked.get(fromId)!.erasedAt || locked.get(toId)!.erasedAt) {
    throw new ZtrError('conflict', 'an erased person cannot be merged');
  }

  const ws = await wsId(tx);
  const idOf = <T extends { id: string }>(rows: T[]) => rows.map((r) => r.id);

  // Enrollments: both active in the same campaign -> the `from` one ends first, so the move below
  // cannot collide with the one-live-enrollment-per-campaign index.
  const toLive = await tx
    .select({ campaignId: schema.enrollment.campaignId })
    .from(schema.enrollment)
    .where(and(eq(schema.enrollment.personId, toId), inArray(schema.enrollment.state, ['active', 'paused'])));
  const liveCampaigns = new Set(toLive.map((r) => r.campaignId));
  const fromLive = await tx
    .select()
    .from(schema.enrollment)
    .where(and(eq(schema.enrollment.personId, fromId), inArray(schema.enrollment.state, ['active', 'paused'])));
  const endedEnrollments: EndedEnrollment[] = [];
  for (const e of fromLive) {
    if (!liveCampaigns.has(e.campaignId)) continue;
    endedEnrollments.push({
      id: e.id,
      state: e.state,
      pausedReason: e.pausedReason,
      nextRunAt: e.nextRunAt ? e.nextRunAt.toISOString() : null,
    });
    await tx
      .update(schema.enrollment)
      .set({ state: 'exited_goal', pausedReason: 'merged', nextRunAt: null, version: sql`${schema.enrollment.version} + 1` })
      .where(eq(schema.enrollment.id, e.id));
  }
  // Ending the `from` person's enrollment can end a launch's last one.
  for (const launchId of new Set(fromLive.filter((e) => liveCampaigns.has(e.campaignId) && e.launchId).map((e) => e.launchId!))) {
    await finishLaunchIfDone(tx, ws, launchId);
  }

  const enrollments = idOf(
    await tx.update(schema.enrollment).set({ personId: toId }).where(eq(schema.enrollment.personId, fromId)).returning({ id: schema.enrollment.id }),
  );
  const contactPoints = idOf(
    await tx.update(schema.contactPoint).set({ personId: toId }).where(eq(schema.contactPoint.personId, fromId)).returning({ id: schema.contactPoint.id }),
  );
  const fa = schema.fieldAssertion;
  const assertions = idOf(
    await tx
      .update(fa)
      .set({ entityId: toId })
      .where(and(eq(fa.entityType, 'person'), eq(fa.entityId, fromId)))
      .returning({ id: fa.id }),
  );

  // Affiliations: only one primary per person, so a moved primary yields when the survivor has one.
  const a = schema.affiliation;
  const [survivorPrimary] = await tx
    .select({ id: a.id })
    .from(a)
    .where(and(eq(a.personId, toId), eq(a.isPrimary, true), isNull(a.endedAt)))
    .limit(1);
  const movedAff = await tx.update(a).set({ personId: toId }).where(eq(a.personId, fromId)).returning({ id: a.id, isPrimary: a.isPrimary });
  if (survivorPrimary) {
    const primaries = movedAff.filter((r) => r.isPrimary).map((r) => r.id);
    if (primaries.length > 0) await tx.update(a).set({ isPrimary: false }).where(inArray(a.id, primaries));
  }
  const conversations = idOf(
    await tx.update(schema.conversation).set({ personId: toId }).where(eq(schema.conversation.personId, fromId)).returning({ id: schema.conversation.id }),
  );
  const deals = idOf(
    await tx.update(schema.deal).set({ personId: toId }).where(eq(schema.deal.personId, fromId)).returning({ id: schema.deal.id }),
  );

  const [redirect] = await tx
    .insert(schema.entityRedirect)
    .values({ workspaceId: ws, entityType: 'person', fromId, toId, mergedBy: input.mergedBy })
    .returning({ id: schema.entityRedirect.id });
  await syncPersonColumns(tx, toId);

  // The more careful answer wins: `knows_me` on either side, else `business_contact` on either.
  const sides = [locked.get(fromId)!, locked.get(toId)!];
  const after = sides.some((s) => s.relationship === 'knows_me')
    ? 'knows_me'
    : sides.some((s) => s.relationship === 'business_contact')
      ? 'business_contact'
      : null;
  const survivor = locked.get(toId)!;
  const relationship =
    after !== null && after !== survivor.relationship
      ? { before: survivor.relationship, motionBefore: survivor.motion, after: after as Relationship }
      : undefined;
  if (relationship) await setRelationship(tx, toId, relationship.after);

  const snapshot: Snapshot = {
    fromId,
    toId,
    contactPoints,
    assertions,
    affiliations: movedAff.map((r) => ({ id: r.id, isPrimary: r.isPrimary })),
    conversations,
    enrollments,
    endedEnrollments,
    deals,
    ...(relationship ? { relationship } : {}),
  };
  // Ids only, never contact values.
  await emitEvent(tx, ws, {
    type: MERGED,
    actor: input.mergedBy,
    entityType: 'entity_redirect',
    entityId: redirect!.id,
    payload: snapshot,
  });

  return {
    redirectId: redirect!.id,
    fromId,
    toId,
    moved: {
      contactPoints: contactPoints.length,
      assertions: assertions.length,
      affiliations: movedAff.length,
      conversations: conversations.length,
      enrollments: enrollments.length,
      deals: deals.length,
    },
    enrollmentsEnded: endedEnrollments.length,
  };
}

export async function undoMerge(
  tx: Tx,
  redirectId: string,
  undoneBy = 'system',
): Promise<{ redirectId: string; fromId: string; toId: string }> {
  const notFound = () => new ZtrError('not_found', `merge "${redirectId}" not found`);
  if (!isUuid(redirectId)) throw notFound();
  const r = schema.entityRedirect;
  const [row] = await tx
    .select()
    .from(r)
    .where(and(eq(r.id, redirectId), eq(r.entityType, 'person')))
    .for('update')
    .limit(1);
  if (!row) throw notFound();
  if (row.undoneAt) throw new ZtrError('conflict', 'this merge was already undone');

  // The survivor must still be a live person, otherwise the moved rows no longer sit on it.
  if ((await resolveEntityId(tx, 'person', row.toId)) !== row.toId) {
    throw new ZtrError('conflict', 'the survivor was merged into another person; undo that merge first');
  }

  const ev = schema.event;
  const [event] = await tx
    .select({ payload: ev.payload })
    .from(ev)
    .where(and(eq(ev.type, MERGED), eq(ev.entityType, 'entity_redirect'), eq(ev.entityId, redirectId)))
    .limit(1);
  if (!event?.payload) throw new ZtrError('conflict', 'the record of what this merge moved is missing');
  const s = event.payload as Snapshot;
  const { fromId, toId } = row;

  const back = async (table: any, idCol: any, personCol: any, ids: string[]) => {
    if (ids.length > 0) await tx.update(table).set({ [personCol.name === 'entity_id' ? 'entityId' : 'personId']: fromId }).where(and(inArray(idCol, ids), eq(personCol, toId)));
  };
  await back(schema.enrollment, schema.enrollment.id, schema.enrollment.personId, s.enrollments);
  // Enrollments that were ended by the merge go back to their prior state while still ended by it.
  for (const e of s.endedEnrollments) {
    await tx
      .update(schema.enrollment)
      .set({
        state: e.state as 'active' | 'paused',
        pausedReason: e.pausedReason,
        nextRunAt: e.nextRunAt ? new Date(e.nextRunAt) : null,
        version: sql`${schema.enrollment.version} + 1`,
      })
      .where(and(eq(schema.enrollment.id, e.id), eq(schema.enrollment.state, 'exited_goal'), eq(schema.enrollment.pausedReason, 'merged')));
  }
  await back(schema.contactPoint, schema.contactPoint.id, schema.contactPoint.personId, s.contactPoints);
  await back(schema.fieldAssertion, schema.fieldAssertion.id, schema.fieldAssertion.entityId, s.assertions);
  await back(schema.affiliation, schema.affiliation.id, schema.affiliation.personId, s.affiliations.map((x) => x.id));
  const primaries = s.affiliations.filter((x) => x.isPrimary).map((x) => x.id);
  if (primaries.length > 0) await tx.update(schema.affiliation).set({ isPrimary: true }).where(inArray(schema.affiliation.id, primaries));
  await back(schema.conversation, schema.conversation.id, schema.conversation.personId, s.conversations);
  await back(schema.deal, schema.deal.id, schema.deal.personId, s.deals);
  // A change made after the merge stays, and so does `knows_me`, however the survivor got it: undo never
  // puts back a value that allows campaigns (the user may have said it again, or another merged person
  // may have brought it).
  if (s.relationship && s.relationship.after !== 'knows_me') {
    await tx
      .update(schema.person)
      .set({ relationship: s.relationship.before, motion: s.relationship.motionBefore })
      .where(and(eq(schema.person.id, toId), eq(schema.person.relationship, s.relationship.after)));
  }

  await tx.update(r).set({ undoneAt: sql`now()` }).where(eq(r.id, redirectId));
  await syncPersonColumns(tx, fromId);
  await syncPersonColumns(tx, toId);
  await emitEvent(tx, await wsId(tx), {
    type: UNDONE,
    actor: undoneBy,
    entityType: 'entity_redirect',
    entityId: redirectId,
    payload: { redirectId, fromId, toId },
  });
  return { redirectId, fromId, toId };
}
