// A post engagement saved with a person (`people.create` with `engagement`): what someone did on a
// post a prospecting source found them through (a comment or a reaction). Kept as person fields,
// so the person page and personalization (`people.get` values) read it, plus one timeline event
// per person, kind and post.
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { PeopleSearchEngagement } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';

/** Person field keys an engagement is written to. */
export const ENGAGEMENT_FIELDS = {
  /** `comment` or `reaction`. */
  kind: 'post_engagement',
  /** The comment text. */
  comment: 'post_comment',
  /** The reaction as the provider names it (`LIKE`, `PRAISE`, ...). */
  reaction: 'post_reaction',
  /** The post's URL. */
  postUrl: 'post_url',
} as const;

/** The timeline event a saved engagement adds (once per person, kind and post). */
export const ENGAGEMENT_EVENT = 'person.post_engaged';

export const COMMENT_MAX = 5000;

export const EngagementInput = z
  .object({
    kind: z.enum(['comment', 'reaction']),
    text: z.string().trim().min(1).max(COMMENT_MAX).optional(),
    reactionType: z.string().trim().min(1).max(50).optional(),
    postUrl: z
      .string()
      .trim()
      .max(2000)
      .refine((u) => /^https?:\/\/[^\s]+$/i.test(u), { message: 'an http(s) URL' }),
  })
  .strict()
  .refine((e) => e.kind !== 'comment' || e.text !== undefined, { message: 'a comment needs its text', path: ['text'] })
  .refine((e) => e.kind !== 'reaction' || e.reactionType !== undefined, {
    message: 'a reaction needs its reactionType',
    path: ['reactionType'],
  });
export type EngagementInput = z.infer<typeof EngagementInput>;

// The SDK's result type and this input stay in step.
const _sameShape: PeopleSearchEngagement = {} as EngagementInput;
void _sameShape;

/** The person fields an engagement sets. A reaction leaves an earlier comment in place and the other way round. */
export function engagementFields(e: EngagementInput): Record<string, string> {
  return {
    [ENGAGEMENT_FIELDS.kind]: e.kind,
    [ENGAGEMENT_FIELDS.postUrl]: e.postUrl,
    ...(e.kind === 'comment' && e.text ? { [ENGAGEMENT_FIELDS.comment]: e.text } : {}),
    ...(e.kind === 'reaction' && e.reactionType ? { [ENGAGEMENT_FIELDS.reaction]: e.reactionType } : {}),
  };
}

/**
 * The timeline event's payload (ids, kind, reaction and post: never the comment text), or null
 * when this person already has the same engagement on that post.
 */
export async function engagementEventPayload(
  tx: Tx,
  personId: string,
  e: EngagementInput,
): Promise<Record<string, unknown> | null> {
  const t = schema.event;
  const [seen] = await tx
    .select({ id: t.id })
    .from(t)
    .where(
      and(
        eq(t.type, ENGAGEMENT_EVENT),
        eq(t.personId, personId),
        sql`${t.payload}->>'kind' = ${e.kind}`,
        sql`${t.payload}->>'postUrl' = ${e.postUrl}`,
      ),
    )
    .limit(1);
  if (seen) return null;
  return { kind: e.kind, postUrl: e.postUrl, ...(e.reactionType ? { reactionType: e.reactionType } : {}) };
}
