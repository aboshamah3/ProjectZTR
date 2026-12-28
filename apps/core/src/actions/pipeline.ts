import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { isUuid, resolveEntityId } from '../people/people.js';
import { emitDealWon, ensureDefaultPipeline, moveDeal } from '../selling/pipeline.js';

const MAX_LIMIT = 200;
const StageKind = z.enum(['open', 'won', 'lost']);

const StageView = z.object({ id: z.string(), name: z.string(), position: z.number(), kind: StageKind });
export const PipelineGetInput = z.object({});
export const PipelineGetOutput = z.object({ pipelineId: z.string(), name: z.string(), stages: z.array(StageView) });

export const StagesUpdateInput = z.object({
  stages: z
    .array(z.object({ id: z.uuid().optional(), name: z.string().min(1).max(100), kind: StageKind }))
    .min(1)
    .max(30),
});

export const DealView = z.object({
  id: z.string(),
  personId: z.string().nullable(),
  organizationId: z.string().nullable(),
  stageId: z.string(),
  title: z.string(),
  valueCents: z.number().nullable(),
  currency: z.string().nullable(),
  closedAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const Money = {
  valueCents: z.number().int().min(0).optional(),
  currency: z.string().length(3).optional(),
};
export const DealCreateInput = z.object({
  title: z.string().min(1).max(500),
  personId: z.string().optional(),
  organizationId: z.uuid().optional(),
  stageId: z.uuid().optional(),
  ...Money,
});
export const DealUpdateInput = z.object({
  dealId: z.uuid(),
  title: z.string().min(1).max(500).optional(),
  personId: z.string().nullable().optional(),
  organizationId: z.uuid().nullable().optional(),
  ...Money,
});
export const DealMoveInput = z.object({ dealId: z.uuid(), stageId: z.uuid() });
export const DealDeleteInput = z.object({ dealId: z.uuid() });
export const DealDeleteOutput = z.object({ dealId: z.string(), deleted: z.literal(true) });
/** Free-text deal search: the deal's title, its person's name or email, or its company's name. */
const DealSearch = z.string().trim().min(1).max(200);
export const DealListInput = z.object({
  stageId: z.uuid().optional(),
  personId: z.uuid().optional(),
  status: z.enum(['open', 'won', 'lost']).optional(),
  q: DealSearch.optional(),
  cursor: z.string().max(500).optional(),
  limit: z.number().int().min(1).max(MAX_LIMIT).default(50),
});
/** A listed deal also carries its person's and company's display names (null when there is none). */
export const DealListItem = DealView.extend({ personName: z.string().nullable(), organizationName: z.string().nullable() });
export const DealListOutput = z.object({ deals: z.array(DealListItem), nextCursor: z.string().nullable() });
export const DealGetInput = z.object({ dealId: z.string().max(100) });
/** One timeline item (the shape `people.timeline` returns). */
const DealTimelineItem = z.object({
  id: z.string(),
  at: z.string(),
  type: z.string(),
  title: z.string(),
  toolId: z.string().nullable(),
  link: z.object({ href: z.string() }).nullable(),
});
export const DealGetOutput = DealView.extend({
  /** The stage's name and kind, for the drawer's stage picker. */
  stage: z.object({ id: z.string(), name: z.string(), kind: StageKind }),
  /** `phone`: the first phone number, so a person with only a phone still has something to show (as `deals.list` `personName`). */
  person: z.object({ id: z.string(), displayName: z.string().nullable(), email: z.string().nullable(), phone: z.string().nullable() }).nullable(),
  organization: z.object({ id: z.string(), name: z.string() }).nullable(),
  /** The person's latest email message (core inbox), with where to open it. */
  lastMessage: z
    .object({
      at: z.date(),
      direction: z.enum(['in', 'out']),
      summary: z.string(),
      href: z.string(),
      /** The conversation it belongs to (a reply there, e.g. `payments.send_link`, needs it). */
      conversationId: z.string(),
    })
    .nullable(),
  /** The person's last 10 timeline items (`people.timeline`); empty without a person. */
  timeline: z.array(DealTimelineItem),
});
export const StageSummaryInput = z.object({
  /** Count only deals matching this search (same matching as `deals.list` `q`). */
  q: DealSearch.optional(),
  /** Count only this person's deals. */
  personId: z.uuid().optional(),
  /** Also count the won and lost stages (every deal in them, open or closed). Default: open stages only. */
  includeClosed: z.boolean().optional(),
});
export const StageSummaryOutput = z.object({
  stages: z.array(z.object({ stageId: z.string(), count: z.number().int(), totals: z.record(z.string(), z.number()) })),
});

const cols = {
  id: schema.deal.id,
  personId: schema.deal.personId,
  organizationId: schema.deal.organizationId,
  stageId: schema.deal.stageId,
  title: schema.deal.title,
  valueCents: schema.deal.valueCents,
  currency: schema.deal.currency,
  closedAt: schema.deal.closedAt,
  createdAt: schema.deal.createdAt,
  updatedAt: schema.deal.updatedAt,
};

async function loadDeal(tx: Tx, id: string): Promise<z.output<typeof DealView>> {
  const [row] = await tx.select(cols).from(schema.deal).where(eq(schema.deal.id, id)).limit(1);
  if (!row) throw new ZtrError('not_found', `deal "${id}" not found`);
  return row;
}

async function livePerson(tx: Tx, id: string): Promise<string> {
  const notFound = () => new ZtrError('not_found', `person "${id}" not found`);
  if (!isUuid(id)) throw notFound();
  const resolved = await resolveEntityId(tx, 'person', id);
  const [row] = await tx.select({ id: schema.person.id }).from(schema.person).where(eq(schema.person.id, resolved)).limit(1);
  if (!row) throw notFound();
  return row.id;
}

async function checkOrganization(tx: Tx, id: string): Promise<void> {
  const [row] = await tx
    .select({ id: schema.organizationRecord.id })
    .from(schema.organizationRecord)
    .where(eq(schema.organizationRecord.id, id))
    .limit(1);
  if (!row) throw new ZtrError('not_found', `organization "${id}" not found`);
}

const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** The `q` filter on deal `o`: title, person name or email, or company name contains the text. */
function dealSearchSql(q: string): SQL {
  const like = likePattern(q.toLowerCase());
  return sql`(o.title ilike ${like}
    or exists (select 1 from person pn where pn.id = o.person_id and pn.erased_at is null and pn.display_name ilike ${like})
    or exists (select 1 from contact_point c where c.person_id = o.person_id and c.kind = 'email' and c.value_canonical like ${like})
    or exists (select 1 from organization_record org where org.id = o.organization_id and org.name ilike ${like}))`;
}

const encodeCursor = (ts: string, id: string) => Buffer.from(JSON.stringify([ts, id])).toString('base64url');
function decodeCursor(cursor: string): { ts: string; id: string } {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string' && isUuid(v[1]) && !Number.isNaN(Date.parse(v[0]))) {
      return { ts: v[0], id: v[1] };
    }
  } catch {
    // fall through
  }
  throw new ZtrError('invalid_input', 'invalid cursor');
}

/** `pipeline.*` and `deals.*` core actions. */
export function pipelineActions(): ActionDef<any, any>[] {
  async function pipelineView(tx: Tx): Promise<z.output<typeof PipelineGetOutput>> {
    const { pipelineId } = await ensureDefaultPipeline(tx);
    const [p] = await tx.select({ name: schema.pipeline.name }).from(schema.pipeline).where(eq(schema.pipeline.id, pipelineId));
    const stages = await tx
      .select({ id: schema.pipelineStage.id, name: schema.pipelineStage.name, position: schema.pipelineStage.position, kind: schema.pipelineStage.kind })
      .from(schema.pipelineStage)
      .where(eq(schema.pipelineStage.pipelineId, pipelineId))
      .orderBy(asc(schema.pipelineStage.position));
    return { pipelineId, name: p!.name, stages };
  }

  const get = defineAction({
    id: 'pipeline.get',
    version: 1,
    title: 'Get pipeline',
    description: 'Returns the pipeline and its ordered stages. The default pipeline (New, Contacted, Replied, Meeting booked, Won, Lost) is created on first use.',
    input: PipelineGetInput,
    output: PipelineGetOutput,
    effects: ['read'],
    permissions: ['pipeline:read'],
    idempotent: true,
    handler: (ctx) => pipelineView(ctx.tx),
  });

  const stagesUpdate = defineAction({
    id: 'pipeline.stages.update',
    version: 1,
    title: 'Update pipeline stages',
    description:
      'Replaces the ordered stage list: entries with an id are renamed or re-kinded, entries without are added, unlisted stages are removed (refused while they hold deals). At least one stage must be open.',
    input: StagesUpdateInput,
    output: PipelineGetOutput,
    effects: ['write'],
    permissions: ['pipeline:write'],
    idempotent: true,
    async handler(ctx, input) {
      const { pipelineId } = await ensureDefaultPipeline(ctx.tx);
      if (!input.stages.some((s) => s.kind === 'open')) throw new ZtrError('invalid_input', 'at least one stage must be open');
      const existing = await ctx.tx
        .select({ id: schema.pipelineStage.id })
        .from(schema.pipelineStage)
        .where(eq(schema.pipelineStage.pipelineId, pipelineId));
      const known = new Set(existing.map((e) => e.id));
      const keep = new Set<string>();
      for (const s of input.stages) {
        if (s.id) {
          if (!known.has(s.id)) throw new ZtrError('not_found', `stage "${s.id}" not found`);
          if (keep.has(s.id)) throw new ZtrError('invalid_input', `stage "${s.id}" listed twice`);
          keep.add(s.id);
        }
      }
      const removed = existing.map((e) => e.id).filter((id) => !keep.has(id));
      if (removed.length > 0) {
        const used = await ctx.tx
          .select({ id: schema.deal.id })
          .from(schema.deal)
          .where(inArray(schema.deal.stageId, removed))
          .limit(1);
        if (used.length > 0) throw new ZtrError('conflict', 'cannot remove stages that hold deals', { stageIds: removed });
      }
      // Park positions out of the way so the unique (pipeline, position) index never collides.
      await ctx.tx.execute(sql`update pipeline_stage set position = position + 100000 where pipeline_id = ${pipelineId}::uuid`);
      if (removed.length > 0) await ctx.tx.delete(schema.pipelineStage).where(inArray(schema.pipelineStage.id, removed));
      for (const [position, s] of input.stages.entries()) {
        if (s.id) {
          await ctx.tx
            .update(schema.pipelineStage)
            .set({ name: s.name, kind: s.kind, position })
            .where(eq(schema.pipelineStage.id, s.id));
        } else {
          await ctx.tx
            .insert(schema.pipelineStage)
            .values({ workspaceId: ctx.workspaceId, pipelineId, name: s.name, kind: s.kind, position });
        }
      }
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'pipeline.stages_updated',
        actor: ctx.principal.id,
        entityType: 'pipeline',
        entityId: pipelineId,
        payload: { pipelineId, stageCount: input.stages.length },
      });
      return pipelineView(ctx.tx);
    },
  });

  const create = defineAction({
    id: 'deals.create',
    version: 1,
    title: 'Create deal',
    description: 'Creates a deal for a person and/or organization, in the first stage unless `stageId` is given.',
    input: DealCreateInput,
    output: DealView,
    effects: ['write'],
    permissions: ['pipeline:write'],
    idempotent: true,
    async handler(ctx, input) {
      const { pipelineId } = await ensureDefaultPipeline(ctx.tx);
      const personId = input.personId ? await livePerson(ctx.tx, input.personId) : null;
      if (input.organizationId) await checkOrganization(ctx.tx, input.organizationId);
      const st = schema.pipelineStage;
      const [stage] = input.stageId
        ? await ctx.tx.select({ id: st.id, kind: st.kind }).from(st).where(and(eq(st.id, input.stageId), eq(st.pipelineId, pipelineId))).limit(1)
        : await ctx.tx.select({ id: st.id, kind: st.kind }).from(st).where(eq(st.pipelineId, pipelineId)).orderBy(asc(st.position)).limit(1);
      if (!stage) throw new ZtrError('not_found', `stage "${input.stageId ?? ''}" not found`);
      const [row] = await ctx.tx
        .insert(schema.deal)
        .values({
          workspaceId: ctx.workspaceId,
          personId,
          organizationId: input.organizationId ?? null,
          stageId: stage.id,
          title: input.title,
          valueCents: input.valueCents ?? null,
          currency: input.currency?.toUpperCase() ?? null,
          closedAt: stage.kind === 'open' ? null : ctx.now(),
        })
        .returning({ id: schema.deal.id });
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'deal.created',
        actor: ctx.principal.id,
        entityType: 'deal',
        entityId: row!.id,
        payload: { dealId: row!.id, personId, stageId: stage.id },
      });
      if (stage.kind === 'won') {
        await emitDealWon(ctx.tx, ctx.workspaceId, ctx.principal.id, { dealId: row!.id, personId, stageId: stage.id });
      }
      return loadDeal(ctx.tx, row!.id);
    },
  });

  const update = defineAction({
    id: 'deals.update',
    version: 1,
    title: 'Update deal',
    description: 'Edits a deal\'s title, value, currency or linked person/organization. Use deals.move to change stage.',
    input: DealUpdateInput,
    output: DealView,
    effects: ['write'],
    permissions: ['pipeline:write'],
    idempotent: true,
    async handler(ctx, input) {
      await loadDeal(ctx.tx, input.dealId);
      const set: Partial<typeof schema.deal.$inferInsert> = {};
      if (input.title !== undefined) set.title = input.title;
      if (input.valueCents !== undefined) set.valueCents = input.valueCents;
      if (input.currency !== undefined) set.currency = input.currency.toUpperCase();
      if (input.personId !== undefined) set.personId = input.personId === null ? null : await livePerson(ctx.tx, input.personId);
      if (input.organizationId !== undefined) {
        if (input.organizationId !== null) await checkOrganization(ctx.tx, input.organizationId);
        set.organizationId = input.organizationId;
      }
      if (Object.keys(set).length > 0) {
        await ctx.tx.update(schema.deal).set(set).where(eq(schema.deal.id, input.dealId));
        await emitEvent(ctx.tx, ctx.workspaceId, {
          type: 'deal.updated',
          actor: ctx.principal.id,
          entityType: 'deal',
          entityId: input.dealId,
          payload: { dealId: input.dealId, fields: Object.keys(set) },
        });
      }
      return loadDeal(ctx.tx, input.dealId);
    },
  });

  const move = defineAction({
    id: 'deals.move',
    version: 1,
    title: 'Move deal',
    description: 'Moves a deal to another stage. Entering a won or lost stage sets closed_at; leaving one clears it.',
    input: DealMoveInput,
    output: DealView,
    effects: ['write'],
    permissions: ['pipeline:write'],
    idempotent: true,
    async handler(ctx, input) {
      const r = await moveDeal(ctx.tx, input.dealId, input.stageId, ctx.now());
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'deal.moved',
        actor: ctx.principal.id,
        entityType: 'deal',
        entityId: input.dealId,
        // personId puts the move on the person's timeline (core event.person_id comes from the payload).
        payload: { dealId: input.dealId, personId: r.personId, from: r.from, to: r.to },
      });
      if (r.kind === 'won' && !r.wasWon) {
        await emitDealWon(ctx.tx, ctx.workspaceId, ctx.principal.id, {
          dealId: input.dealId,
          personId: r.personId,
          stageId: r.to,
        });
      }
      return loadDeal(ctx.tx, input.dealId);
    },
  });

  const remove = defineAction({
    id: 'deals.delete',
    version: 1,
    title: 'Delete deal',
    description:
      "Deletes a deal. It leaves the board, the list, the counts and the totals at once. The audit event `deal.deleted` keeps what it was (title, stage, value, person, company); the person, their messages, meetings and payment links stay. Unknown id: not_found.",
    input: DealDeleteInput,
    output: DealDeleteOutput,
    effects: ['write'],
    permissions: ['pipeline:write'],
    idempotent: true,
    async handler(ctx, input) {
      // A hard delete: no table holds a foreign key to deal (bookings and payment links keep a plain
      // id), and a deleted_at would have to be filtered in every one of the many reads of deal.
      const deal = await loadDeal(ctx.tx, input.dealId);
      await ctx.tx.delete(schema.deal).where(eq(schema.deal.id, input.dealId));
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'deal.deleted',
        actor: ctx.principal.id,
        entityType: 'deal',
        entityId: input.dealId,
        payload: {
          dealId: input.dealId,
          personId: deal.personId,
          organizationId: deal.organizationId,
          stageId: deal.stageId,
          title: deal.title,
          valueCents: deal.valueCents,
          currency: deal.currency,
        },
      });
      return { dealId: input.dealId, deleted: true as const };
    },
  });

  const list = defineAction({
    id: 'deals.list',
    version: 1,
    title: 'List deals',
    description: 'Lists deals newest first, filtered by stage, person or status (open, won, lost). Cursor-paginated, at most 200 per page.',
    input: DealListInput,
    output: DealListOutput,
    effects: ['read'],
    permissions: ['pipeline:read'],
    idempotent: true,
    async handler(ctx, input) {
      const where: SQL[] = [sql`true`];
      if (input.stageId) where.push(sql`o.stage_id = ${input.stageId}::uuid`);
      if (input.personId) where.push(sql`o.person_id = ${input.personId}::uuid`);
      if (input.status) where.push(sql`st.kind = ${input.status}`);
      if (input.q) where.push(dealSearchSql(input.q));
      if (input.cursor) {
        const c = decodeCursor(input.cursor);
        where.push(sql`(o.created_at, o.id) < (${c.ts}::timestamptz, ${c.id}::uuid)`);
      }
      const res = await ctx.tx.execute<{ id: string; ts: string; person_name: string | null; organization_name: string | null }>(sql`
        select o.id, to_char(o.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as ts,
          -- The name, else the first email, else the first phone (as people.list's primaryPhone).
          (select coalesce(pn.display_name,
              (select c.value_canonical from contact_point c where c.person_id = pn.id and c.kind = 'email' order by c.created_at, c.id limit 1),
              (select c.value_canonical from contact_point c where c.person_id = pn.id and c.kind = 'phone' order by c.created_at, c.id limit 1))
             from person pn where pn.id = o.person_id and pn.erased_at is null) as person_name,
          (select org.name from organization_record org where org.id = o.organization_id) as organization_name
        from deal o join pipeline_stage st on st.id = o.stage_id
        where ${sql.join(where, sql` and `)}
        order by o.created_at desc, o.id desc
        limit ${input.limit + 1}
      `);
      const page = res.rows.slice(0, input.limit);
      const rows = page.length > 0 ? await ctx.tx.select(cols).from(schema.deal).where(inArray(schema.deal.id, page.map((r) => r.id))) : [];
      const byId = new Map(rows.map((d) => [d.id, d]));
      const deals = page.flatMap((r): z.output<typeof DealListItem>[] => {
        const deal = byId.get(r.id);
        return deal ? [{ ...deal, personName: r.person_name, organizationName: r.organization_name }] : [];
      });
      const last = page.at(-1);
      return { deals, nextCursor: res.rows.length > input.limit && last ? encodeCursor(last.ts, last.id) : null };
    },
  });

  const dealGet = defineAction({
    id: 'deals.get',
    version: 1,
    title: 'Get deal',
    description:
      "One deal with its stage, person (name, email), company, the person's latest email message (with a link to the contact) and the person's last 10 timeline items. Unknown id: not_found.",
    input: DealGetInput,
    output: DealGetOutput,
    effects: ['read'],
    permissions: ['pipeline:read'],
    idempotent: true,
    async handler(ctx, input) {
      if (!isUuid(input.dealId)) throw new ZtrError('not_found', `deal "${input.dealId}" not found`);
      // RLS scopes the read: another workspace's deal is not found.
      const deal = await loadDeal(ctx.tx, input.dealId);
      const st = schema.pipelineStage;
      const [stage] = await ctx.tx.select({ id: st.id, name: st.name, kind: st.kind }).from(st).where(eq(st.id, deal.stageId)).limit(1);
      let person: z.output<typeof DealGetOutput>['person'] = null;
      let lastMessage: z.output<typeof DealGetOutput>['lastMessage'] = null;
      let timeline: z.output<typeof DealGetOutput>['timeline'] = [];
      if (deal.personId) {
        const pr = await ctx.tx.execute<{ id: string; display_name: string | null; email: string | null; phone: string | null }>(sql`
          select p.id, p.display_name,
            (select c.value_canonical from contact_point c where c.person_id = p.id and c.kind = 'email' order by c.created_at, c.id limit 1) as email,
            (select c.value_canonical from contact_point c where c.person_id = p.id and c.kind = 'phone' order by c.created_at, c.id limit 1) as phone
          from person p where p.id = ${deal.personId}::uuid and p.erased_at is null limit 1
        `);
        const row = pr.rows[0];
        if (row) {
          person = { id: row.id, displayName: row.display_name, email: row.email, phone: row.phone };
          const mr = await ctx.tx.execute<{ conversation_id: string; direction: 'in' | 'out'; at: string; subject: string | null; body_text: string | null }>(sql`
            select m.conversation_id, m.direction, coalesce(m.received_at, m.created_at) as at, coalesce(m.subject, cv.subject) as subject, m.body_text
            from message m join conversation cv on cv.id = m.conversation_id
            where cv.person_id = ${row.id}::uuid
            order by coalesce(m.received_at, m.created_at) desc, m.id desc limit 1
          `);
          const m = mr.rows[0];
          if (m) {
            const text = (m.body_text ?? '').replace(/\s+/g, ' ').trim();
            const summary = (m.subject && m.subject.trim() !== '' ? m.subject.trim() : text).slice(0, 200) || '(no text)';
            lastMessage = {
              at: new Date(m.at),
              direction: m.direction,
              summary,
              // No conversation page in the web app: the link opens the person's row on Contacts.
              href: `/contacts?person=${encodeURIComponent(row.id)}`,
              conversationId: m.conversation_id,
            };
          }
          try {
            const t = await ctx.run<unknown, { items: z.output<typeof DealTimelineItem>[] }>('people.timeline', { personId: row.id, limit: 10 });
            timeline = t.items;
          } catch (err) {
            // A caller without people:read still gets the deal; its timeline stays empty.
            if ((err as { code?: unknown } | null)?.code !== 'forbidden') throw err;
          }
        }
      }
      let organization: z.output<typeof DealGetOutput>['organization'] = null;
      if (deal.organizationId) {
        const o = schema.organizationRecord;
        const [org] = await ctx.tx.select({ id: o.id, name: o.name }).from(o).where(eq(o.id, deal.organizationId)).limit(1);
        if (org) organization = { id: org.id, name: org.name };
      }
      return { ...deal, stage: stage!, person, organization, lastMessage, timeline };
    },
  });

  const stageSummary = defineAction({
    id: 'deals.stage_summary',
    version: 1,
    title: 'Pipeline stage summary',
    description:
      'Per open stage: how many open deals it holds and their value totals by currency (in cents), computed in the database over every deal, not one page. `includeClosed` adds the won and lost stages; `q` and `personId` count only matching deals.',
    input: StageSummaryInput,
    output: StageSummaryOutput,
    effects: ['read'],
    permissions: ['pipeline:read'],
    idempotent: true,
    async handler(ctx, input) {
      const where: SQL[] = input.includeClosed ? [sql`true`] : [sql`st.kind = 'open'`, sql`o.closed_at is null`];
      if (input.personId) where.push(sql`o.person_id = ${input.personId}::uuid`);
      if (input.q) where.push(dealSearchSql(input.q));
      const res = await ctx.tx.execute<{ stage_id: string; currency: string | null; n: string; total: string | null }>(sql`
        select o.stage_id, o.currency, count(*)::text as n, sum(o.value_cents)::text as total
        from deal o join pipeline_stage st on st.id = o.stage_id
        where ${sql.join(where, sql` and `)}
        group by o.stage_id, o.currency
      `);
      const by = new Map<string, { stageId: string; count: number; totals: Record<string, number> }>();
      for (const r of res.rows) {
        const s = by.get(r.stage_id) ?? { stageId: r.stage_id, count: 0, totals: {} };
        s.count += Number(r.n);
        if (r.total !== null) {
          const c = r.currency ?? 'USD';
          s.totals[c] = (s.totals[c] ?? 0) + Number(r.total);
        }
        by.set(r.stage_id, s);
      }
      return { stages: [...by.values()] };
    },
  });

  return [get, stagesUpdate, create, update, move, remove, list, dealGet, stageSummary];
}
