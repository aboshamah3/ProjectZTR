import { z } from 'zod';
import { BRAND, ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import type { ExecuteDeps } from '../registry/execute.js';
import { createSecretLink, secretLinkStatus, secretLinkUrl } from '../credentials/secret-link.js';
import { CredentialSetInput } from './credentials.js';
import { toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';
import { VendorToolResult, vendorConnections, vendorOfCredential } from '../tools/lifecycle.js';

const FieldName = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'lowercase letters, digits and "_"; at most 40 characters');

export const SecretRequestLinkInput = z.object({
  credentialName: CredentialSetInput.shape.name,
  kind: CredentialSetInput.shape.kind,
  label: z.string().min(1).max(200),
  fields: z
    .array(z.object({ name: FieldName, label: z.string().min(1).max(200), secret: z.boolean() }))
    .min(1)
    .max(10)
    .refine((fs) => new Set(fs.map((f) => f.name)).size === fs.length, 'field names must be unique')
    .refine((fs) => fs.some((f) => f.secret), 'at least one field must be secret'),
});
export const SecretRequestLinkOutput = z.object({ url: z.string(), expiresAt: z.date() });
export const SecretLinkStatusInput = z.object({ credentialName: CredentialSetInput.shape.name });
export const SecretLinkStatusOutput = z.object({
  status: z.enum(['pending', 'saved', 'expired']),
  /** A saved vendor key (`vendor.<vendor>`) only: that vendor's connection in every installed tool now. */
  tools: z.array(VendorToolResult).optional(),
  /** A saved vendor key only: the tools running on it now. */
  activated: z.array(z.string()).optional(),
});

/**
 * `secrets.request_link` (admin) and `secrets.link_status` (read). The link URL is built from
 * `deps.baseUrl`, else the `<prefix>BASE_URL` environment variable.
 */
export function secretActions(deps: ExecuteDeps & { baseUrl?: string; modules?: ToolRuntime }): ActionDef<any, any>[] {
  const baseUrl = () => deps.baseUrl ?? process.env[`${BRAND.envPrefix}BASE_URL`];
  const rt = (): ToolRuntime => deps.modules ?? toolRuntimeFromEnv();
  return [
    defineAction({
      id: 'secrets.request_link',
      version: 1,
      title: 'Request a secret link',
      description:
        'Admin only: creates a one-time link (valid 15 minutes) where a human types a credential into a form. The value is stored encrypted and never returned. Poll secrets.link_status. ' +
        'For a tool provider\'s key ask for the vendor key, credentialName vendor.<vendor> (the vendor tools.list shows for the provider): once saved it connects and checks that vendor\'s provider in every installed tool. ' +
        'A name tool.<id>.<provider> still works and saves a key for that one tool only (it wins over the vendor key there).',
      input: SecretRequestLinkInput,
      output: SecretRequestLinkOutput,
      effects: ['admin'],
      permissions: ['credentials:manage'],
      idempotent: false,
      async handler(ctx, input) {
        if (vendorOfCredential(input.credentialName) && input.kind !== 'api_key') {
          throw new ZtrError('invalid_input', `a vendor key (${input.credentialName}) is of kind "api_key"`);
        }
        const base = baseUrl();
        const link = await createSecretLink(ctx.tx, ctx.workspaceId, {
          credentialName: input.credentialName,
          kind: input.kind,
          label: input.label,
          fields: input.fields,
          createdBy: ctx.principal.id,
          now: ctx.now(),
        });
        return { url: secretLinkUrl(base, link.token), expiresAt: link.expiresAt };
      },
    }),
    defineAction({
      id: 'secrets.link_status',
      version: 1,
      title: 'Secret link status',
      description:
        'Whether the newest secret link for a credential is pending, saved or expired. For a saved vendor key (vendor.<vendor>) also tools[] (that vendor\'s connection in every installed tool) and activated (the tools running on it).',
      input: SecretLinkStatusInput,
      output: SecretLinkStatusOutput,
      effects: ['read'],
      permissions: ['credentials:manage'],
      idempotent: true,
      async handler(ctx, input) {
        const status = await secretLinkStatus(ctx.tx, input.credentialName, ctx.now());
        if (!status) throw new ZtrError('not_found', `no secret link for "${input.credentialName}"`);
        const vendor = vendorOfCredential(input.credentialName);
        if (status !== 'saved' || !vendor) return { status };
        const { tools, activated } = await vendorConnections(ctx.tx, rt, vendor);
        return { status, tools, activated };
      },
    }),
  ];
}
