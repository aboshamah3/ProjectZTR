import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { emitEvent } from '../registry/events.js';
import { acceptSecret } from '../credentials/entry.js';
import { deleteCredential, listCredentials, putCredential } from '../credentials/broker.js';
import { toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';
import { VendorToolResult, connectVendor, disconnectVendor, vendorConnections, vendorOfCredential } from '../tools/lifecycle.js';

const KINDS = ['api_key', 'smtp_imap', 'ai'] as const;
const Name = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,99}$/, 'lowercase letters, digits, ".", "_" and "-"; at most 100 characters');

export const CredentialView = z.object({
  name: z.string(),
  kind: z.enum(KINDS),
  status: z.enum(['valid', 'invalid', 'unchecked']),
  meta: z.unknown(),
  /** Masked display hint: a string, one per string field for object values, or null (older rows). */
  hint: z.union([z.string(), z.record(z.string(), z.string())]).nullable(),
  checkedAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export const CredentialListInput = z.object({});
export const CredentialListOutput = z.object({ credentials: z.array(CredentialView) });
export const CredentialSetInput = z.object({
  name: Name,
  kind: z.enum(KINDS),
  value: z.union([z.string().min(1).max(65_536), z.record(z.string(), z.unknown())]),
  /** Non-secret metadata (host, username, provider); secret-named keys are redacted on read. */
  meta: z.record(z.string(), z.unknown()).optional(),
});
export const CredentialSetOutput = z.object({
  name: z.string(),
  kind: z.enum(KINDS),
  status: z.literal('unchecked'),
  /**
   * A vendor key (`vendor.<vendor>`) only: that vendor's provider in every installed tool, connected
   * and checked now (a tool with its own key for it keeps that key: `ownKey`).
   */
  tools: z.array(VendorToolResult).optional(),
  /** A vendor key only: the tools whose connection for this vendor is active now ("Apify now powers 6 tools"). */
  activated: z.array(z.string()).optional(),
});
export const CredentialDeleteInput = z.object({ name: Name });
export const CredentialDeleteOutput = z.object({
  deleted: z.boolean(),
  /** A vendor key only: the connections that used it, now waiting for a key (`needs_key`) unless a tool has its own key. */
  tools: z.array(VendorToolResult).optional(),
});

/**
 * `credentials.list`, `credentials.set`, `credentials.delete`. `set`/`delete` carry only the
 * `admin` effect (not `write`), so they never become an approval ticket that would store the
 * secret in `approval.input`; the admin rule already requires owner/admin, and operator via MCP.
 * A vendor key (`vendor.<vendor>`) is one key for that vendor's provider in every tool:
 * saving it connects and checks them all, removing it leaves them waiting for a key.
 */
export function credentialActions(deps: { modules?: ToolRuntime } = {}): ActionDef<any, any>[] {
  const rt = (): ToolRuntime => deps.modules ?? toolRuntimeFromEnv();
  const list = defineAction({
    id: 'credentials.list',
    version: 1,
    title: 'List credentials',
    description: 'Lists stored credentials by name, kind, status and a masked hint (e.g. "sk_l••••••••9f2c"). Values are never returned.',
    input: CredentialListInput,
    output: CredentialListOutput,
    effects: ['read'],
    permissions: ['credentials:manage'],
    idempotent: true,
    async handler(ctx) {
      return { credentials: await listCredentials(ctx.tx) };
    },
  });

  const set = defineAction({
    id: 'credentials.set',
    version: 1,
    title: 'Set credential',
    description:
      'Admin only: stores (or replaces) an encrypted credential; the value is never returned. For a tool\'s key prefer tools.connect, for the AI key ai.configure. ' +
      'A vendor key (name vendor.<vendor>, the vendor every tool lists for its provider) serves that vendor\'s provider in every installed tool: saving it connects and checks them all and returns tools[] and activated (the tools now running on it); a tool with its own key (tool.<id>.<provider>) keeps that key. ' +
      'Replacing a vendor key that works: when every check refuses the new key, nothing is saved (invalid_input with the vendor\'s reason) and the previous key stays. ' +
      'Refused over MCP when the workspace only lets a person enter keys (then use secrets.request_link).',
    input: CredentialSetInput,
    output: CredentialSetOutput,
    effects: ['admin'],
    permissions: ['credentials:manage'],
    idempotent: false,
    async handler(ctx, input) {
      await acceptSecret(ctx, input.value);
      const vendor = vendorOfCredential(input.name);
      if (vendor && input.kind !== 'api_key') throw new ZtrError('invalid_input', `a vendor key (${input.name}) is of kind "api_key"`);
      // A vendor key that works somewhere now: a new key that every check refuses does not replace it.
      const worked = vendor ? (await vendorConnections(ctx.tx, rt, vendor)).tools.some((t) => !t.ownKey && t.state === 'active') : false;
      await putCredential(ctx.tx, {
        name: input.name,
        kind: input.kind,
        value: input.value,
        ...(input.meta ? { meta: input.meta } : {}),
      });
      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'credential.set',
        actor: ctx.principal.id,
        entityType: 'credential',
        entityId: input.name,
        payload: { name: input.name, kind: input.kind, via: ctx.principal.via },
      });
      if (!vendor) return { name: input.name, kind: input.kind, status: 'unchecked' as const };
      const { tools, activated } = await connectVendor(ctx, rt, vendor);
      const shared = tools.filter((t) => !t.ownKey);
      const refused = shared.find((t) => t.state === 'failed');
      if (worked && refused && !shared.some((t) => t.state === 'active')) {
        // Throwing rolls the whole action back: the previous key and every connection stay as they were.
        throw new ZtrError(
          'invalid_input',
          `The new ${vendor} key did not work: ${refused.message ?? 'the check failed'}. Your previous key is kept, so the tools that use it keep working.`,
          { kept: true, tools },
        );
      }
      return { name: input.name, kind: input.kind, status: 'unchecked' as const, tools, activated };
    },
  });

  const del = defineAction({
    id: 'credentials.delete',
    version: 1,
    title: 'Delete credential',
    description:
      'Admin only: deletes a stored credential by name. Deleting a vendor key (vendor.<vendor>) leaves the tools that used it waiting for a key (needs_key) and lists them in tools[]; a tool with its own key keeps working.',
    input: CredentialDeleteInput,
    output: CredentialDeleteOutput,
    effects: ['admin'],
    permissions: ['credentials:manage'],
    idempotent: false,
    async handler(ctx, input) {
      const deleted = await deleteCredential(ctx.tx, input.name);
      if (deleted) {
        await emitEvent(ctx.tx, ctx.workspaceId, {
          type: 'credential.deleted',
          actor: ctx.principal.id,
          entityType: 'credential',
          entityId: input.name,
          payload: { name: input.name, via: ctx.principal.via },
        });
      }
      const vendor = vendorOfCredential(input.name);
      if (!deleted || !vendor) return { deleted };
      return { deleted, tools: (await disconnectVendor(ctx, rt, vendor)).tools };
    },
  });

  return [list, set, del];
}
