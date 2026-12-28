// `tools.options`: one page of a named provider's own list (its accounts, campaigns), for a
// settings or filter field that offers choices (`x-options: { kind: 'provider' }`). Only the
// provider named, never another one; only a resource the provider declares in
// `options.resources` (each a free read at the vendor); never a cost; never the key.
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { ChoiceSchema, OPTIONS_PAGE_MAX, ZtrError, methodMaxMicros, providerVendor, type ActionCtx, type OptionsPage, type OptionsQuery } from '@ztr/sdk';
import { schema } from '@ztr/db';
import { REDACTED, redact } from '../credentials/redact.js';
import { importToolEntry, readInstalledManifest, toolDir, type ToolRuntime } from './install.js';
import { isBuiltinTool } from './builtin.js';
import { InstallSettings, newPermissionsError, readToolConnections, toolCredentialName } from './lifecycle.js';
import { riskAckMissing } from './risk.js';
import { asZtrError, providerCtx } from './router.js';

/** What `tools.options` asks for: the tool, the provider and the provider's query. */
export interface ToolOptionsRequest {
  id: string;
  providerId: string;
  resource: string;
  search?: string | undefined;
  cursor?: string | undefined;
  dependencies?: Record<string, string | number> | undefined;
}

/** Codes a provider's own refusal keeps (with its message); every other failure is `unavailable`. */
const PASSED_THROUGH: ReadonlySet<string> = new Set(['needs_key', 'auth_expired', 'forbidden']);
/** The longest one list call may take before it counts as a vendor failure. */
const OPTIONS_TIMEOUT_MS = 20_000;
/** The pricing method a provider's list call is priced under (`pricing.methods`). */
export const OPTIONS_METHOD = 'options';
/**
 * A cursor `tools.options` made itself (`ztr:<offset>`): an offset into a provider list that did
 * not page. It is never forwarded to the provider; every other cursor goes to the provider as it is.
 */
const OFFSET_CURSOR = /^ztr:(\d{1,6})$/;

/** What a provider's `list` may return: a page, possibly longer than one page (truncated here). */
const ProviderPage = z.object({ items: z.array(ChoiceSchema), nextCursor: z.string().nullable().optional() });

/**
 * One page of `input.resource` from the provider `input.providerId` of tool `input.id`, read
 * with that connection's saved settings and key (also when the connection is not active yet, or
 * not connected at all: then with no settings and the vendor's key, if one is saved). Errors:
 * not_found (tool not installed, provider not declared), invalid_input (no such list),
 * forbidden (risk not accepted), conflict (the tool waits for new permissions), the provider's needs_key / auth_expired / forbidden as they are,
 * and unavailable for anything else, including a list that reports a cost.
 */
export async function listToolOptions(ctx: ActionCtx, rt: ToolRuntime, input: ToolOptionsRequest): Promise<OptionsPage> {
  const notFound = () => new ZtrError('not_found', `no provider "${input.providerId}" on tool "${input.id}"`, { toolId: input.id, providerId: input.providerId });
  if (isBuiltinTool(input.id)) throw notFound();
  const t = schema.toolInstall;
  const [row] = await ctx.tx.select().from(t).where(eq(t.toolId, input.id)).limit(1);
  if (!row) throw notFound();
  const dir = toolDir(rt, row.toolId, row.version);
  const manifest = await readInstalledManifest(dir);
  const decl = manifest.providers.find((p) => p.id === input.providerId);
  if (!decl) throw notFound();
  // The list would be fetched by the new version, with the saved key.
  const installed = InstallSettings.parse(row.settings ?? {});
  if (installed.reapproval) throw newPermissionsError(installed, manifest);

  const impl = decl.mode === 'sidecar' ? undefined : (await importToolEntry(dir, manifest)).providers[decl.id];
  const lists = impl?.options;
  if (!lists || typeof lists.list !== 'function' || !lists.resources.includes(input.resource)) {
    throw new ZtrError('invalid_input', `"${input.providerId}" has no list named "${input.resource}"`, {
      providerId: input.providerId,
      resource: input.resource,
      resources: lists ? [...lists.resources] : [],
    });
  }
  if (await riskAckMissing(ctx.tx, manifest, decl.id)) {
    throw new ZtrError('forbidden', `accept the account risk for ${decl.name} first`, { reason: 'risk_ack_required', toolId: row.toolId, providerId: decl.id });
  }

  // A discovery call never spends. A provider that prices its `options` method (or,
  // without that method, its default) above zero is refused before it is called. A manifest from
  // before prices (no `pricing`) is let through; the reported-cost check below still applies.
  const listPrice = decl.pricing ? methodMaxMicros(manifest, decl.id, OPTIONS_METHOD) : null;
  if (listPrice !== null && listPrice > 0) {
    throw new ZtrError('forbidden', `listing ${input.resource} from ${decl.name} would cost money; tools.options only makes free calls`, {
      reason: 'options_priced',
      toolId: row.toolId,
      providerId: decl.id,
      maxMicros: listPrice,
    });
  }

  // The connection's own saved settings and key name, whatever its state; a provider not
  // connected yet reads with no settings and its key name (the tool's own key, else the vendor's).
  const conn = (await readToolConnections(ctx.tx, row)).find((c) => c.providerId === decl.id);
  const settings = conn
    ? { values: conn.settings ?? null, credentialName: conn.credentialName }
    : { values: null, credentialName: decl.auth?.type === 'api_key' ? toolCredentialName(row.toolId, decl.id) : null };
  const attempt = providerCtx(ctx.tx, ctx.workspaceId, { toolId: row.toolId, providerId: decl.id, manifest, settings });
  let secret: string | null = null;
  const pctx = {
    ...attempt.ctx,
    secret: async () => {
      const s = await attempt.ctx.secret();
      if (typeof s === 'string' && s !== '') secret = s;
      return s;
    },
  };
  const own = input.cursor !== undefined ? OFFSET_CURSOR.exec(input.cursor) : null;
  const offset = own ? Number(own[1]) : 0;
  const query: OptionsQuery = {
    resource: input.resource,
    ...(input.search !== undefined ? { search: input.search } : {}),
    ...(input.cursor !== undefined && !own ? { cursor: input.cursor } : {}),
    ...(input.dependencies !== undefined ? { dependencies: input.dependencies } : {}),
  };

  const failed = () => new ZtrError('unavailable', `could not load ${input.resource} from ${decl.name}`, { toolId: row.toolId, providerId: decl.id, vendor: providerVendor(decl) });
  let raw: unknown;
  let thrown: unknown;
  let timer: NodeJS.Timeout | undefined;
  try {
    raw = await Promise.race([
      lists.list(pctx, query),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`listing timed out after ${OPTIONS_TIMEOUT_MS} ms`)), OPTIONS_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    thrown = err;
  } finally {
    clearTimeout(timer);
  }
  // A discovery call never spends: a list that reports a cost is refused, and nothing is recorded.
  if (attempt.reported().costMicros > 0) throw new ZtrError('unavailable', `listing ${input.resource} must be free`, { toolId: row.toolId, providerId: decl.id });

  const scrub = (s: string): string => {
    const r = String(redact(s));
    return secret !== null ? r.split(secret).join(REDACTED) : r;
  };
  const leaks = (v: unknown): boolean => secret !== null && JSON.stringify(v ?? null).includes(secret);
  if (thrown !== undefined) {
    const e = asZtrError(thrown);
    if (e && PASSED_THROUGH.has(e.code)) {
      const details = e.details === undefined || leaks(e.details) ? undefined : redact(e.details);
      throw new ZtrError(e.code, scrub(e.message), details);
    }
    throw failed();
  }

  const parsed = ProviderPage.safeParse(raw);
  if (!parsed.success || leaks(parsed.data)) throw failed();
  const all = parsed.data.items;
  const vendorNext = parsed.data.nextCursor ?? null;
  if (!own && all.length <= OPTIONS_PAGE_MAX) return { items: all, nextCursor: vendorNext };
  // A provider that returned more than one page did not page: our own cursor is an offset into it.
  const end = offset + OPTIONS_PAGE_MAX;
  return {
    items: all.slice(offset, end),
    nextCursor: end < all.length && vendorNext === null ? `ztr:${end}` : vendorNext,
  };
}
