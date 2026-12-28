import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import {
  ContactListFilter,
  MAX_FIXED_LIST,
  changeFixedList,
  previewContactList,
  previewFixedList,
  seedFixedList,
  snapshotContactList,
} from '../selling/lists.js';

const ListKind = z.enum(['live', 'fixed']);

export const ContactListView = z.object({
  id: z.string(),
  name: z.string(),
  filter: ContactListFilter,
  /** `live`: membership follows `filter`; `fixed`: membership is the latest snapshot. */
  kind: ListKind,
  snapshotVersion: z.number(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const PersonIds = z.array(z.string().min(1).max(100)).min(1).max(MAX_FIXED_LIST);
export const ContactListCreateInput = z
  .object({
    name: z.string().min(1).max(200),
    kind: ListKind.default('live'),
    /** A live list's filter; a fixed list keeps an empty one. */
    filter: ContactListFilter.optional(),
    /** A fixed list's first members (1-5000), saved as snapshot version 1. */
    personIds: PersonIds.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'live') {
      if (v.filter === undefined) ctx.addIssue({ code: 'custom', message: 'a live list needs a filter', path: ['filter'] });
      if (v.personIds !== undefined) ctx.addIssue({ code: 'custom', message: 'personIds is for fixed lists', path: ['personIds'] });
    } else {
      if (v.personIds === undefined) ctx.addIssue({ code: 'custom', message: 'a fixed list needs personIds', path: ['personIds'] });
      if (v.filter !== undefined && (v.filter.all?.length || v.filter.any?.length)) {
        ctx.addIssue({ code: 'custom', message: 'a fixed list has no filter', path: ['filter'] });
      }
    }
  });
export const ContactListCreateOutput = ContactListView.extend({
  /** For a fixed list: the given ids that are not a person of this workspace (left out). */
  skipped: z.array(z.string()).optional(),
});
export const ContactListMembersInput = z.object({ listId: z.uuid(), personIds: PersonIds });
export const ContactListMembersOutput = z.object({
  listId: z.string(),
  version: z.number(),
  count: z.number(),
  changed: z.number(),
  skipped: z.array(z.string()),
});
export const ContactListUpdateInput = z.object({
  listId: z.uuid(),
  name: z.string().min(1).max(200).optional(),
  filter: ContactListFilter.optional(),
});
export const ContactListListInput = z.object({});
export const ContactListListOutput = z.object({ lists: z.array(ContactListView) });
export const ContactListPreviewInput = z.object({
  listId: z.uuid().optional(),
  filter: ContactListFilter.optional(),
  limit: z.number().int().min(1).max(100).default(20),
});
export const ContactListPreviewOutput = z.object({
  count: z.number(),
  sample: z.array(z.object({ id: z.string(), displayName: z.string().nullable() })),
});
export const ContactListSnapshotInput = z.object({ listId: z.uuid() });
export const ContactListSnapshotOutput = z.object({ listId: z.string(), version: z.number(), count: z.number() });

const cols = {
  id: schema.contactList.id,
  name: schema.contactList.name,
  filter: schema.contactList.filter,
  kind: schema.contactList.kind,
  snapshotVersion: schema.contactList.snapshotVersion,
  createdAt: schema.contactList.createdAt,
  updatedAt: schema.contactList.updatedAt,
};

/** `lists.*` core actions (permissions: people:read for reads, people:write for changes). */
export function listActions(): ActionDef<any, any>[] {
  const load = async (tx: Tx, id: string) => {
    const [row] = await tx.select(cols).from(schema.contactList).where(eq(schema.contactList.id, id)).limit(1);
    if (!row) throw new ZtrError('not_found', `list "${id}" not found`);
    return row as z.output<typeof ContactListView>;
  };

  const create = defineAction({
    id: 'lists.create',
    version: 1,
    title: 'Create list',
    description:
      'Creates a saved list. `kind` "live" (default): membership follows `filter`: { all?: Cond[], any?: Cond[] } with Cond { field, op, value }; fields country, organization.domain, stage, source, verification_state, created_at, has_reply; ops eq, neq, in, gt, lt, exists. `kind` "fixed": `personIds` (1-5000) are saved as snapshot version 1 and stay members until lists.remove_people; ids that are not a person here come back in `skipped`.',
    input: ContactListCreateInput,
    output: ContactListCreateOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: false,
    async handler(ctx, input) {
      const [row] = await ctx.tx
        .insert(schema.contactList)
        .values({ workspaceId: ctx.workspaceId, name: input.name, kind: input.kind, filter: input.filter ?? {} })
        .returning({ id: schema.contactList.id });
      const seeded = input.kind === 'fixed' ? await seedFixedList(ctx.tx, row!.id, input.personIds!) : null;
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'contact_list.created',
        actor: ctx.principal.id,
        entityType: 'contact_list',
        entityId: row!.id,
        payload: { listId: row!.id, kind: input.kind, ...(seeded ? { count: seeded.count } : {}) },
      });
      const view = await load(ctx.tx, row!.id);
      return seeded ? { ...view, skipped: seeded.skipped } : view;
    },
  });

  const update = defineAction({
    id: 'lists.update',
    version: 1,
    title: 'Update list',
    description:
      'Renames a list or replaces its filter. Existing snapshots are not changed. A fixed list has no filter: change its members with lists.add_people / lists.remove_people.',
    input: ContactListUpdateInput,
    output: ContactListView,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      const current = await load(ctx.tx, input.listId);
      if (input.filter !== undefined && current.kind === 'fixed') {
        throw new ZtrError('invalid_input', 'a fixed list has no filter; add or remove people instead', { fields: ['filter'] });
      }
      const set: Partial<typeof schema.contactList.$inferInsert> = {};
      if (input.name !== undefined) set.name = input.name;
      if (input.filter !== undefined) set.filter = input.filter;
      if (Object.keys(set).length > 0) {
        await ctx.tx.update(schema.contactList).set(set).where(eq(schema.contactList.id, input.listId));
        await emitEvent(ctx.tx, ctx.workspaceId, {
          type: 'contact_list.updated',
          actor: ctx.principal.id,
          entityType: 'contact_list',
          entityId: input.listId,
          payload: { listId: input.listId, fields: Object.keys(set) },
        });
      }
      return load(ctx.tx, input.listId);
    },
  });

  const list = defineAction({
    id: 'lists.list',
    version: 1,
    title: 'List lists',
    description: 'Lists saved lists, newest first.',
    input: ContactListListInput,
    output: ContactListListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx) {
      const rows = await ctx.tx.select(cols).from(schema.contactList).orderBy(desc(schema.contactList.createdAt), desc(schema.contactList.id));
      return { lists: rows as z.output<typeof ContactListView>[] };
    },
  });

  const preview = defineAction({
    id: 'lists.preview',
    version: 1,
    title: 'Preview list',
    description:
      'Counts the people matching a saved list (`listId`) or an ad-hoc `filter`, with a sample. A live list is read live, not from the snapshot; a fixed list shows its members.',
    input: ContactListPreviewInput,
    output: ContactListPreviewOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      if (!input.listId === !input.filter) throw new ZtrError('invalid_input', 'provide exactly one of listId or filter');
      if (input.filter) return previewContactList(ctx.tx, input.filter, input.limit);
      const saved = await load(ctx.tx, input.listId!);
      return saved.kind === 'fixed'
        ? previewFixedList(ctx.tx, saved.id, input.limit)
        : previewContactList(ctx.tx, saved.filter, input.limit);
    },
  });

  const snapshot = defineAction({
    id: 'lists.snapshot',
    version: 1,
    title: 'Snapshot list',
    description: 'Freezes the current membership of a list as the next snapshot version. Campaigns and auto-send limits use the snapshot, not the live filter.',
    input: ContactListSnapshotInput,
    output: ContactListSnapshotOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: false,
    async handler(ctx, input) {
      const r = await snapshotContactList(ctx.tx, input.listId);
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'contact_list.snapshotted',
        actor: ctx.principal.id,
        entityType: 'contact_list',
        entityId: input.listId,
        payload: { listId: input.listId, version: r.version, count: r.count },
      });
      return { listId: input.listId, ...r };
    },
  });

  const members = (op: 'add' | 'remove') =>
    defineAction({
      id: op === 'add' ? 'lists.add_people' : 'lists.remove_people',
      version: 1,
      title: op === 'add' ? 'Add people to list' : 'Remove people from list',
      description:
        op === 'add'
          ? 'Adds people (1-5000 ids) to a fixed list and saves the result as its next snapshot version. Ids already in it are kept once; ids that are not a person here come back in `skipped`. A live list follows its filter and refuses this.'
          : 'Removes people (1-5000 ids) from a fixed list and saves the result as its next snapshot version. Ids not in it come back in `skipped`. A live list follows its filter and refuses this.',
      input: ContactListMembersInput,
      output: ContactListMembersOutput,
      effects: ['write'],
      permissions: ['people:write'],
      idempotent: true,
      async handler(ctx, input) {
        const r = await changeFixedList(ctx.tx, input.listId, input.personIds, op);
        await emitEvent(ctx.tx, ctx.workspaceId, {
          type: 'contact_list.snapshotted',
          actor: ctx.principal.id,
          entityType: 'contact_list',
          entityId: input.listId,
          payload: { listId: input.listId, version: r.version, count: r.count, [op === 'add' ? 'added' : 'removed']: r.changed },
        });
        return { listId: input.listId, ...r };
      },
    });

  return [create, update, list, preview, snapshot, members('add'), members('remove')];
}
