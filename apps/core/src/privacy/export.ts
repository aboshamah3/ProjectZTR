// Person export: every core row about a person (and everyone merged into them) as
// JSON, plus each tool's rows through its `exportPerson` privacy hook.
import { and, eq, inArray, or } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { personAliases } from '../permission/ledger.js';
import { isUuid, resolveEntityId } from '../people/people.js';
import { privacyHooks, type PrivacyHookList } from './hooks.js';

type Row = Record<string, unknown>;

export interface PersonExport {
  personId: string;
  personIds: string[];
  exportedAt: string;
  person: Row;
  affiliations: Row[];
  organizations: Row[];
  contactPoints: Row[];
  assertions: Row[];
  sources: Row[];
  permissionEvents: Row[];
  conversations: Row[];
  participants: Row[];
  messages: Row[];
  enrollments: Row[];
  deals: Row[];
  dispatches: Row[];
  deliveryEvents: Row[];
  launchRecipients: Row[];
  launchMessages: Row[];
  redirects: Row[];
  erasureJobs: Row[];
  modules: Record<string, unknown>;
}

/** Dates become ISO strings and the result is plain JSON. */
const json = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export async function exportPerson(
  tx: Tx,
  workspaceId: string,
  rawPersonId: string,
  opts: { hooks?: PrivacyHookList; now?: Date } = {},
): Promise<PersonExport> {
  const notFound = () => new ZtrError('not_found', `person "${rawPersonId}" not found`);
  if (!isUuid(rawPersonId)) throw notFound();
  const personId = await resolveEntityId(tx, 'person', rawPersonId);
  const [person] = await tx.select().from(schema.person).where(eq(schema.person.id, personId));
  if (!person) throw notFound();
  const ids = await personAliases(tx, personId);

  const affiliations = await tx.select().from(schema.affiliation).where(inArray(schema.affiliation.personId, ids));
  const orgIds = [...new Set(affiliations.map((a) => a.organizationId).filter((x): x is string => !!x))];
  const organizations = orgIds.length
    ? await tx.select().from(schema.organizationRecord).where(inArray(schema.organizationRecord.id, orgIds))
    : [];
  const contactPoints = await tx.select().from(schema.contactPoint).where(inArray(schema.contactPoint.personId, ids));
  const cpIds = contactPoints.map((c) => c.id);

  const fa = schema.fieldAssertion;
  const assertions = await tx
    .select()
    .from(fa)
    .where(
      or(
        and(eq(fa.entityType, 'person'), inArray(fa.entityId, ids)),
        cpIds.length ? and(eq(fa.entityType, 'contact_point'), inArray(fa.entityId, cpIds)) : undefined,
      ),
    );
  const sourceIds = [...new Set(assertions.map((a) => a.sourceRecordId).filter((x): x is string => !!x))];
  // Source metadata only: `raw` of a CSV import holds every row of the file, not just this person's.
  const sources = sourceIds.length
    ? await tx
        .select({
          id: schema.sourceRecord.id,
          source: schema.sourceRecord.source,
          toolId: schema.sourceRecord.toolId,
          rights: schema.sourceRecord.rights,
          attestedBy: schema.sourceRecord.attestedBy,
          retainUntil: schema.sourceRecord.retainUntil,
          createdAt: schema.sourceRecord.createdAt,
        })
        .from(schema.sourceRecord)
        .where(inArray(schema.sourceRecord.id, sourceIds))
    : [];

  const pe = schema.permissionEvent;
  const permissionEvents = await tx
    .select()
    .from(pe)
    .where(or(inArray(pe.personId, ids), cpIds.length ? inArray(pe.contactPointId, cpIds) : undefined))
    .orderBy(pe.occurredAt, pe.createdAt);

  const conv = schema.conversation;
  const part = schema.participant;
  const viaParticipant = cpIds.length
    ? await tx.select({ id: part.conversationId }).from(part).where(inArray(part.contactPointId, cpIds))
    : [];
  const conversations = await tx
    .select()
    .from(conv)
    .where(
      or(
        inArray(conv.personId, ids),
        viaParticipant.length ? inArray(conv.id, viaParticipant.map((r) => r.id)) : undefined,
      ),
    );
  const convIds = conversations.map((c) => c.id);
  const participants = convIds.length ? await tx.select().from(part).where(inArray(part.conversationId, convIds)) : [];
  const messages = convIds.length
    ? await tx.select().from(schema.message).where(inArray(schema.message.conversationId, convIds)).orderBy(schema.message.createdAt)
    : [];

  const enrollments = await tx.select().from(schema.enrollment).where(inArray(schema.enrollment.personId, ids));
  const deals = await tx.select().from(schema.deal).where(inArray(schema.deal.personId, ids));
  const dispatches = await tx.select().from(schema.dispatch).where(inArray(schema.dispatch.personId, ids));
  const dispatchIds = dispatches.map((d) => d.id);
  const deliveryEvents = dispatchIds.length
    ? await tx.select().from(schema.deliveryEvent).where(inArray(schema.deliveryEvent.dispatchId, dispatchIds))
    : [];
  const launchRecipients = await tx.select().from(schema.campaignLaunchRecipient).where(inArray(schema.campaignLaunchRecipient.personId, ids));
  const launchMessages = await tx.select().from(schema.campaignLaunchMessage).where(inArray(schema.campaignLaunchMessage.personId, ids));
  const er = schema.entityRedirect;
  const redirects = await tx
    .select()
    .from(er)
    .where(and(eq(er.entityType, 'person'), or(inArray(er.fromId, ids), inArray(er.toId, ids))));
  const erasureJobs = await tx.select().from(schema.erasureJob).where(inArray(schema.erasureJob.personId, ids));

  const modules: Record<string, unknown> = {};
  for (const hook of (opts.hooks ?? privacyHooks).list()) {
    if (!hook.exportPerson) continue;
    modules[hook.toolId] = await hook.exportPerson(tx, { workspaceId, personId, personIds: ids });
  }

  return json({
    personId,
    personIds: ids,
    exportedAt: (opts.now ?? new Date()).toISOString(),
    person,
    affiliations,
    organizations,
    contactPoints,
    assertions,
    sources,
    permissionEvents,
    conversations,
    participants,
    messages,
    enrollments,
    deals,
    dispatches,
    deliveryEvents,
    launchRecipients,
    launchMessages,
    redirects,
    erasureJobs,
    modules,
  });
}
