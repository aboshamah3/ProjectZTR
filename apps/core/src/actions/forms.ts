import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { FORM_FIELDS, SLUG_RE, type Form } from '../ingress/forms.js';

const Fields = z
  .array(z.enum(FORM_FIELDS))
  .min(1)
  .max(FORM_FIELDS.length)
  .refine((f) => new Set(f).size === f.length, 'fields must not repeat')
  .refine((f) => f.includes('email'), 'fields must include "email" (the reply goes there)');

export const FormView = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  fields: z.array(z.enum(FORM_FIELDS)),
  consentText: z.string(),
  noticeVersion: z.string(),
  successMessage: z.string(),
  /** Public path of the form: `/f/<workspaceId>/<slug>`. */
  publicPath: z.string(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export const FormCreateInput = z.object({
  slug: z.string().regex(SLUG_RE, 'lowercase letters, digits and dashes'),
  title: z.string().min(1).max(200),
  fields: Fields.default(['name', 'email', 'message']),
  consentText: z.string().min(1).max(2000),
  noticeVersion: z.string().min(1).max(100),
  successMessage: z.string().min(1).max(2000).default('Thanks, we will get back to you soon.'),
});
export const FormUpdateInput = z.object({
  formId: z.uuid(),
  slug: z.string().regex(SLUG_RE).optional(),
  title: z.string().min(1).max(200).optional(),
  fields: Fields.optional(),
  consentText: z.string().min(1).max(2000).optional(),
  noticeVersion: z.string().min(1).max(100).optional(),
  successMessage: z.string().min(1).max(2000).optional(),
});
export const FormListInput = z.object({});
export const FormListOutput = z.object({ forms: z.array(FormView) });
export const FormGetInput = z.object({ formId: z.uuid().optional(), slug: z.string().optional() }).refine(
  (i) => (i.formId ? 1 : 0) + (i.slug ? 1 : 0) === 1,
  'give exactly one of formId or slug',
);

const view = (workspaceId: string, f: Form): z.output<typeof FormView> => ({
  id: f.id,
  slug: f.slug,
  title: f.title,
  fields: f.fields,
  consentText: f.consentText,
  noticeVersion: f.noticeVersion,
  successMessage: f.successMessage,
  publicPath: `/f/${workspaceId}/${f.slug}`,
  createdAt: f.createdAt,
  updatedAt: f.updatedAt,
});

const isUniqueViolation = (e: unknown): boolean => {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.code === '23505' || err?.cause?.code === '23505';
};

async function slugTaken(tx: Tx, slug: string, exceptId?: string): Promise<boolean> {
  const [row] = await tx.select({ id: schema.form.id }).from(schema.form).where(eq(schema.form.slug, slug)).limit(1);
  return row !== undefined && row.id !== exceptId;
}

/** `forms.*` core actions (people:read for reads, people:write for changes). */
export function formActions(): ActionDef<any, any>[] {
  const load = async (tx: Tx, id: string): Promise<Form> => {
    const [row] = await tx.select().from(schema.form).where(eq(schema.form.id, id)).limit(1);
    if (!row) throw new ZtrError('not_found', `form "${id}" not found`);
    return row;
  };

  const create = defineAction({
    id: 'forms.create',
    version: 1,
    title: 'Create enquiry form',
    description:
      'Creates a public enquiry form served at /f/<workspaceId>/<slug> (plain HTML, no JavaScript). A submission creates or matches the person, records a requested_reply consent with the notice version, and opens a conversation.',
    input: FormCreateInput,
    output: FormView,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: false,
    async handler(ctx, input) {
      if (await slugTaken(ctx.tx, input.slug)) throw new ZtrError('conflict', `form slug "${input.slug}" is taken`);
      let row: Form;
      try {
        [row] = (await ctx.tx
          .insert(schema.form)
          .values({ workspaceId: ctx.workspaceId, ...input })
          .returning()) as [Form];
      } catch (e) {
        if (isUniqueViolation(e)) throw new ZtrError('conflict', `form slug "${input.slug}" is taken`);
        throw e;
      }
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'form.created',
        actor: ctx.principal.id,
        entityType: 'form',
        entityId: row.id,
        payload: { formId: row.id, slug: row.slug },
      });
      return view(ctx.workspaceId, row);
    },
  });

  const update = defineAction({
    id: 'forms.update',
    version: 1,
    title: 'Update enquiry form',
    description: 'Changes a form. Bump noticeVersion whenever the consent text changes.',
    input: FormUpdateInput,
    output: FormView,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      await load(ctx.tx, input.formId);
      const { formId, ...rest } = input;
      const set = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as Partial<
        typeof schema.form.$inferInsert
      >;
      if (set.slug && (await slugTaken(ctx.tx, set.slug, formId))) {
        throw new ZtrError('conflict', `form slug "${set.slug}" is taken`);
      }
      if (Object.keys(set).length > 0) {
        await ctx.tx.update(schema.form).set(set).where(eq(schema.form.id, formId));
        await emitEvent(ctx.tx, ctx.workspaceId, {
          type: 'form.updated',
          actor: ctx.principal.id,
          entityType: 'form',
          entityId: formId,
          payload: { formId, fields: Object.keys(set) },
        });
      }
      return view(ctx.workspaceId, await load(ctx.tx, formId));
    },
  });

  const list = defineAction({
    id: 'forms.list',
    version: 1,
    title: 'List enquiry forms',
    description: 'Lists enquiry forms with their public paths, newest first.',
    input: FormListInput,
    output: FormListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx) {
      const rows = await ctx.tx.select().from(schema.form).orderBy(desc(schema.form.createdAt), desc(schema.form.id));
      return { forms: rows.map((r) => view(ctx.workspaceId, r)) };
    },
  });

  const get = defineAction({
    id: 'forms.get',
    version: 1,
    title: 'Get enquiry form',
    description: 'One enquiry form by id or slug.',
    input: FormGetInput,
    output: FormView,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      if (input.formId) return view(ctx.workspaceId, await load(ctx.tx, input.formId));
      const [row] = await ctx.tx.select().from(schema.form).where(eq(schema.form.slug, input.slug!)).limit(1);
      if (!row) throw new ZtrError('not_found', `form "${input.slug}" not found`);
      return view(ctx.workspaceId, row);
    },
  });

  return [create, update, list, get];
}
