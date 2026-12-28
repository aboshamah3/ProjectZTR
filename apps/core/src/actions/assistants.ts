// `assistants.revoke`: a person disconnects an AI assistant they allowed over OAuth.
// The consent goes and every access and refresh token of that client for this person is revoked.
// The MCP access tokens are JWTs checked against the signing keys, so a revoked row alone would not
// stop one: `mcp/auth.ts` also refuses a registered client that has no consent for the person.
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { defineAction, ZtrError, type ActionDef } from '@ztr/sdk';
import { schema } from '@ztr/db';
import { emitEvent } from '../registry/events.js';

export const AssistantRevokeInput = z.object({ clientId: z.string().min(1).max(255) }).strict();
export const AssistantRevokeOutput = z.object({ clientId: z.string(), revoked: z.boolean() });

export function assistantActions(): ActionDef<any, any>[] {
  const revoke = defineAction({
    id: 'assistants.revoke',
    version: 1,
    title: 'Disconnect an assistant',
    description:
      'Disconnects an AI assistant the signed-in person allowed (an OAuth client): removes the consent and revokes its access and refresh tokens, so its next call is refused until the person allows it again. Only the person, in the web app.',
    input: AssistantRevokeInput,
    output: AssistantRevokeOutput,
    effects: ['write'],
    permissions: [],
    idempotent: true,
    mcp: 'hidden',
    async handler(ctx, input) {
      const p = ctx.principal;
      if (p.kind !== 'user' || p.via !== 'web' || !p.userId) {
        throw new ZtrError('forbidden', 'only the person who allowed an assistant disconnects it, in the web app');
      }
      const userId = p.userId;
      const now = ctx.now();
      const c = schema.oauthConsent;
      const gone = await ctx.tx
        .delete(c)
        .where(and(eq(c.clientId, input.clientId), eq(c.userId, userId)))
        .returning({ id: c.id });
      const a = schema.oauthAccessToken;
      await ctx.tx
        .update(a)
        .set({ revoked: now })
        .where(and(eq(a.clientId, input.clientId), eq(a.userId, userId), isNull(a.revoked)));
      const r = schema.oauthRefreshToken;
      await ctx.tx
        .update(r)
        .set({ revoked: now })
        .where(and(eq(r.clientId, input.clientId), eq(r.userId, userId), isNull(r.revoked)));
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'assistant.revoked',
        actor: p.id,
        entityType: 'oauth_client',
        entityId: input.clientId,
        payload: { clientId: input.clientId, consents: gone.length },
      });
      return { clientId: input.clientId, revoked: gone.length > 0 };
    },
  });
  return [revoke];
}
