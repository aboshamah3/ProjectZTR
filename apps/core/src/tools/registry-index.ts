import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ListPrice, TOOL_CATEGORY_IDS, ZtrError, lenient, providerVendor, recommendedProviderId, type ManifestV1 } from '@ztr/sdk';
import { z } from 'zod';
import { BUNDLED_REGISTRY_URL, type Env } from '../env.js';
import { coreApiSatisfied } from './core-api.js';
import { MAX_INDEX_BYTES, MAX_SIGNATURE_BYTES, fetchBytes, type FetchOptions } from './fetch.js';
import { readPackageWithLogos } from './package.js';
import { parsePublicKeys, verifyIndexSignature } from './signature.js';

/**
 * A logo carried inline by the index: a base64 `data:` URL of an SVG or PNG (at most 64 KB of
 * file). Shown only through `<img>`, where an SVG runs no script.
 */
export const IndexLogo = z
  .string()
  .max(90_000)
  .regex(/^data:image\/(svg\+xml|png);base64,[A-Za-z0-9+/]+=*$/, 'a base64 data: URL of an SVG or PNG');

/** A package logo file as an inline `data:` URL (IndexLogo). */
export function logoDataUrl(path: string, bytes: Buffer): string {
  const type = path.endsWith('.png') ? 'image/png' : 'image/svg+xml';
  return `data:${type};base64,${bytes.toString('base64')}`;
}

/**
 * One provider of an index entry: what the assistant needs before install. `needsKey`
 * is true for an `api_key` provider; `risk` is the provider's own risk, else the tool's.
 */
export const IndexProvider = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    vendor: z.string().min(1),
    needsKey: z.boolean(),
    risk: z.enum(['low', 'medium', 'high']),
    recommended: z.boolean(),
    signupUrl: z.string().min(1).optional(),
    /** The vendor's API-key or sign-in page (manifest `keyUrl`). Absent when it declares none. */
    keyUrl: z.string().min(1).optional(),
    /** The provider's logo (manifest `logo`, inline). Absent when it declares none. */
    logo: IndexLogo.optional(),
    /** Settings → Tools card copy and entry price (manifest `shortName`, `tagline`, `listPrice`). */
    shortName: z.string().min(1).optional(),
    tagline: z.string().min(1).optional(),
    listPrice: ListPrice.optional(),
    /** Our pick's reason (manifest `recommendedReason`). Absent: not a pick. */
    recommendedReason: z.string().min(1).max(120).optional(),
  })
  .strict();
export type IndexProvider = z.infer<typeof IndexProvider>;

/**
 * What a list says about one version of a tool: its own name, summary, providers and so on. Without
 * logos, which are most of a list and stay on the tool. See `IndexVersion.meta`.
 */
export const IndexMeta = z
  .object({
    name: z.string().min(1),
    summary: z.string(),
    provides: z.array(z.string()),
    capabilities: z.array(z.string().min(1)),
    providers: z.array(IndexProvider.omit({ logo: true }).strict()),
    recommendedProviderId: z.string().min(1).optional(),
    category: z.enum(TOOL_CATEGORY_IDS).optional(),
  })
  .strict();
export type IndexMeta = z.infer<typeof IndexMeta>;

export const IndexVersion = z
  .object({
    version: z.string().min(1),
    coreApi: z.string().min(1),
    url: z.string().min(1),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    size: z.number().int().nonnegative(),
    /**
     * Set when this version is for another core than the newest one. The tool's own fields describe
     * the newest version; a core that installs this one instead shows these (`describedForCore`).
     */
    meta: IndexMeta.optional(),
  })
  .strict();
export type IndexVersion = z.infer<typeof IndexVersion>;

export const IndexTool = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    summary: z.string(),
    kind: z.enum(['embedded', 'connector', 'hybrid']),
    provides: z.array(z.string()),
    wizard: z.unknown().optional(),
    /** The provider the setup offers first (manifest `recommended`, or the only provider). Absent on older indexes and on planned entries without one. */
    recommendedProviderId: z.string().min(1).optional(),
    status: z.enum(['published', 'planned']),
    versions: z.array(IndexVersion),
    /**
     * What the tool does, before install: its `provides` plus the derived `prospecting`,
     * `email_sender`, `inbox_channel:<id>` and `outreach_step:<kind>` (`toolCapabilities`).
     * Absent on older indexes: empty.
     */
    capabilities: z.array(z.string().min(1)).default([]),
    /** Its providers (`indexProviders`). Absent on older indexes and planned entries: empty. */
    providers: z.array(IndexProvider).default([]),
    /** The Settings → Tools group (manifest `category`). Absent: `automate`. */
    category: z.enum(TOOL_CATEGORY_IDS).optional(),
    /** The tool's icon (manifest `logo`, inline). Absent when it declares none. */
    logo: IndexLogo.optional(),
  })
  .strict();
export type IndexTool = z.infer<typeof IndexTool>;

/** A list of tools. Strict, for our own release scripts. */
export const RegistryIndex = z
  .object({
    registryVersion: z.literal(1),
    /** Counts the releases of the tools from 1, so a newer list can be told from an older one. A list built with its packages beside it has none. */
    serial: z.number().int().min(1).optional(),
    generatedAt: z.string().min(1),
    tools: z.array(IndexTool),
  })
  .strict();
export type RegistryIndex = z.infer<typeof RegistryIndex>;

/** What `loadRegistryIndex` accepts: a list made for a newer core loads too (`lenient` drops fields it does not know). */
const LoadedIndex = lenient(RegistryIndex);

export type RegistryEnv = Pick<Env, 'ZTR_REGISTRY_URL' | 'ZTR_REGISTRY_PUBKEYS' | 'ZTR_DEV_TRUST_LOCAL_REGISTRY'>;

export type RegistryUntrustedReason = 'registry_unsigned' | 'registry_signature_invalid';

export interface LoadedRegistry {
  index: RegistryIndex;
  trusted: boolean;
  /** Why an untrusted index cannot be installed from; absent when trusted. */
  untrustedReason?: RegistryUntrustedReason;
}

/** True when `url` is the file:// registry baked into core (BUNDLED_REGISTRY_URL), after normalising both. */
export function isBundledRegistry(url: string, bundledUrl: string = BUNDLED_REGISTRY_URL): boolean {
  try {
    const u = new URL(url);
    const b = new URL(bundledUrl);
    return u.protocol === 'file:' && b.protocol === 'file:' && u.host === b.host && u.pathname === b.pathname && !u.search && !u.hash;
  } catch {
    return false;
  }
}

/**
 * The trust decision for index bytes and their optional signature:
 * 1. A signature is present and ZTR_REGISTRY_PUBKEYS is set: trusted only if it verifies, for every
 *    location (a wrong signature is an error even on the bundled index).
 * 2. The bundled registry (BUNDLED_REGISTRY_URL, the operator's default location) is trusted
 *    without a signature, in production too (owner decision, docs/security.md).
 * 3. Any other location needs a verifying signature. Local dev trust (another file:// URL with
 *    ZTR_DEV_TRUST_LOCAL_REGISTRY, never in production) applies only while no keys are configured.
 */
export function registryTrust(
  env: RegistryEnv,
  bytes: Buffer,
  sig: string | null,
  bundledUrl: string = BUNDLED_REGISTRY_URL,
): { trusted: boolean; untrustedReason?: RegistryUntrustedReason } {
  const url = env.ZTR_REGISTRY_URL;
  const keys = parsePublicKeys(env.ZTR_REGISTRY_PUBKEYS);
  const signed = sig !== null && sig.trim() !== '';
  if (keys.length > 0 && signed) {
    if (verifyIndexSignature(bytes, sig, keys)) return { trusted: true };
    // Present but not verifying: wrong key, tampered bytes or malformed base64.
    return { trusted: false, untrustedReason: 'registry_signature_invalid' };
  }
  if (isBundledRegistry(url, bundledUrl)) return { trusted: true };
  if (keys.length > 0) return { trusted: false, untrustedReason: 'registry_unsigned' };
  let fileUrl = false;
  try {
    fileUrl = new URL(url).protocol === 'file:';
  } catch {
    fileUrl = false;
  }
  if (fileUrl && env.ZTR_DEV_TRUST_LOCAL_REGISTRY) return { trusted: true };
  return { trusted: false, untrustedReason: 'registry_unsigned' };
}

/**
 * Loads the registry index from file:// or https:// and decides trust with `registryTrust`.
 * Version URLs are resolved against the index URL. `bundledRegistryUrl` exists for tests only;
 * production callers leave it unset (BUNDLED_REGISTRY_URL).
 */
export async function loadRegistryIndex(
  env: RegistryEnv,
  opts: Pick<FetchOptions, 'lookup' | 'timeoutMs' | 'agent'> & { bundledRegistryUrl?: string } = {},
): Promise<LoadedRegistry> {
  const { bundledRegistryUrl, ...fetchOpts } = opts;
  const url = env.ZTR_REGISTRY_URL;
  const bytes = await fetchBytes(url, { ...fetchOpts, maxBytes: MAX_INDEX_BYTES });
  let sig: string | null = null;
  try {
    sig = (await fetchBytes(`${url}.sig`, { ...fetchOpts, maxBytes: MAX_SIGNATURE_BYTES })).toString('utf8');
  } catch {
    sig = null; // unsigned
  }
  return { index: readRegistryIndex(bytes, url), ...registryTrust(env, bytes, sig, bundledRegistryUrl ?? BUNDLED_REGISTRY_URL) };
}

/**
 * The list in `bytes` as this core uses it: unknown fields dropped, version URLs resolved against `url`,
 * and every tool described as the version this core would install (`describedForCore`). Every list goes
 * through here, wherever it came from. It decides nothing about trust.
 */
export function readRegistryIndex(bytes: Buffer, url: string): RegistryIndex {
  const known = lately.find((l) => l.url === url && l.bytes.equals(bytes));
  if (known) return known.index;
  const index = parseRegistryIndex(bytes, url);
  lately = [{ url, bytes, index }, ...lately].slice(0, 2);
  return index;
}

/**
 * The last two lists read (the image's and a newer one): almost every call reads the same half a megabyte.
 * Only the exact same bytes from the same address answer from here. Callers share the result: nobody changes it.
 */
let lately: { url: string; bytes: Buffer; index: RegistryIndex }[] = [];

function parseRegistryIndex(bytes: Buffer, url: string): RegistryIndex {
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new ZtrError('invalid_input', 'registry index is not valid JSON');
  }
  const parsed = LoadedIndex.safeParse(json);
  if (!parsed.success) {
    throw new ZtrError('invalid_input', 'registry index does not match registryVersion 1', {
      issues: parsed.error.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  const index: RegistryIndex = parsed.data;
  for (const m of index.tools) {
    for (const v of m.versions) v.url = new URL(v.url, url).href;
  }
  return { ...index, tools: index.tools.map(describedForCore) };
}

/** The tool with the description of the version this core would install, when that is not the newest one's. */
function describedForCore(t: IndexTool): IndexTool {
  const meta = newestForCore(t.versions)?.meta;
  if (meta === undefined) return t;
  // What the version leaves out it does not have, whatever a later one says.
  const { recommendedProviderId: _provider, category: _category, ...rest } = t;
  const logos = new Map(t.providers.map((p) => [p.id, p.logo]));
  return {
    ...rest,
    ...meta,
    providers: meta.providers.map((p) => {
      const logo = logos.get(p.id);
      return logo !== undefined ? { ...p, logo } : p;
    }),
  };
}

/** The description in a list entry, as `IndexVersion.meta` carries it. */
export function indexMetaOf(t: IndexTool): IndexMeta {
  return {
    name: t.name,
    summary: t.summary,
    provides: t.provides,
    capabilities: t.capabilities,
    providers: t.providers.map(({ logo: _logo, ...p }) => p),
    ...(t.recommendedProviderId !== undefined ? { recommendedProviderId: t.recommendedProviderId } : {}),
    ...(t.category !== undefined ? { category: t.category } : {}),
  };
}

/**
 * One entry out of several of the same tool, the oldest first. Every version stays, as the first entry
 * that has it gives it. The entry with the newest version describes the tool, and a version for another
 * core than that one carries its own description.
 */
export function joinEntries(entries: readonly [IndexTool, ...IndexTool[]]): IndexTool {
  const versions = new Map<string, IndexVersion>();
  for (const t of entries) {
    // Without `meta` a version is described by its entry: it is for the same core as the newest there.
    for (const v of t.versions) if (!versions.has(v.version)) versions.set(v.version, { ...v, meta: v.meta ?? indexMetaOf(t) });
  }
  const sorted = [...versions.values()].sort((a, b) => compareVersions(b.version, a.version));
  const newest = sorted[0];
  const latest = [...entries].reverse();
  return {
    ...(latest.find((t) => t.versions.some((v) => v.version === newest?.version)) ?? latest[0]!),
    versions: sorted.map(({ meta, ...v }) => (v.coreApi === newest?.coreApi ? v : { ...v, meta })),
  };
}

/** Installing from an untrusted index is refused; browsing it is fine. */
export function assertInstallable(loaded: { trusted: boolean; untrustedReason?: RegistryUntrustedReason }): void {
  if (loaded.trusted) return;
  const reason = loaded.untrustedReason ?? 'registry_unsigned';
  const message =
    reason === 'registry_signature_invalid'
      ? 'the registry index signature does not verify against any key in ZTR_REGISTRY_PUBKEYS; refusing to install'
      : 'the registry index at ZTR_REGISTRY_URL is not the bundled registry and is unsigned (or no key is configured); a remote registry needs a signed index.json.sig and its publisher key in ZTR_REGISTRY_PUBKEYS';
  throw new ZtrError('forbidden', message, { reason });
}

/** The capability a sequencing tool provides: it sends a campaign's email (`email_sender`). */
const EMAIL_SENDER_CAPABILITY = 'sequence.run@1';

/**
 * A tool's capabilities, from its manifest alone: every `provides` entry, then `prospecting` (it
 * declares prospecting sources), `email_sender` (it runs email sequences, `sequence.run@1`),
 * `inbox_channel:<id>` per inbox channel and `outreach_step:<kind>` per campaign step kind.
 */
export function toolCapabilities(m: Pick<ManifestV1, 'provides' | 'prospecting' | 'inbox' | 'outreach'>): string[] {
  const out = [...m.provides];
  if ((m.prospecting?.sources.length ?? 0) > 0) out.push('prospecting');
  if (m.provides.includes(EMAIL_SENDER_CAPABILITY)) out.push('email_sender');
  for (const c of m.inbox?.channels ?? []) out.push(`inbox_channel:${c.id}`);
  for (const s of m.outreach?.steps ?? []) out.push(`outreach_step:${s.kind}`);
  return [...new Set(out)];
}

/** A tool's providers as the index lists them, the recommended one marked. Never a key value. */
export function indexProviders(m: Pick<ManifestV1, 'providers' | 'risk'>): IndexProvider[] {
  const rec = recommendedProviderId(m);
  return m.providers.map((p) => ({
    id: p.id,
    name: p.name,
    vendor: providerVendor(p),
    needsKey: p.auth?.type === 'api_key',
    risk: p.risk ?? m.risk,
    recommended: p.id === rec,
    ...(p.signupUrl ? { signupUrl: p.signupUrl } : {}),
    ...(p.keyUrl ? { keyUrl: p.keyUrl } : {}),
    ...(p.shortName ? { shortName: p.shortName } : {}),
    ...(p.tagline ? { tagline: p.tagline } : {}),
    ...(p.listPrice ? { listPrice: p.listPrice } : {}),
    ...(p.recommendedReason ? { recommendedReason: p.recommendedReason } : {}),
  }));
}

/** The index fields derived from a manifest: `capabilities` and `providers`. */
export function indexToolMeta(m: Pick<ManifestV1, 'provides' | 'prospecting' | 'inbox' | 'outreach' | 'providers' | 'risk'>): {
  capabilities: string[];
  providers: IndexProvider[];
} {
  return { capabilities: toolCapabilities(m), providers: indexProviders(m) };
}

/** Orders two versions; a preview (`1.0.0-rc.1`) comes before its finished version. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => /^(\d+)\.(\d+)\.(\d+)(?:-([^+]*))?/.exec(v);
  const pa = parts(a);
  const pb = parts(b);
  if (!pa || !pb) return a.localeCompare(b);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d;
  }
  const [ra, rb] = [pa[4], pb[4]];
  if (ra === undefined || rb === undefined) return (ra === undefined ? 1 : 0) - (rb === undefined ? 1 : 0);
  return ra.localeCompare(rb, 'en', { numeric: true });
}

/** The newest version whose `coreApi` accepts this core; null when none does. Every offer to install or upgrade uses it. */
export function newestForCore(versions: readonly IndexVersion[]): IndexVersion | null {
  return versions.filter((v) => coreApiSatisfied(v.coreApi)).sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;
}

/**
 * Where the package of `id`@`version` lies when it ships beside the index (`packages/<id>-<version>.tgz`,
 * as `registry/build.mjs` writes it); null for an index that is not a local file.
 */
export function packageBesideIndex(indexUrl: string, id: string, version: string): string | null {
  const file = `${id}-${version}.tgz`;
  if (!URL.canParse(indexUrl) || new URL(indexUrl).protocol !== 'file:' || /[/\\]/.test(file)) return null;
  return new URL(`packages/${encodeURIComponent(file)}`, indexUrl).href;
}

/**
 * Builds an index from every `*.tgz` in `packagesDir`. Version URLs are relative to `outFile`'s
 * directory (or joined onto `baseUrl` when given; absolute file:// otherwise).
 */
export async function buildRegistryIndex(
  packagesDir: string,
  opts: { outFile?: string; baseUrl?: string; now?: Date } = {},
): Promise<RegistryIndex> {
  const files = (await readdir(packagesDir)).filter((f) => f.endsWith('.tgz')).sort();
  const byId = new Map<string, [IndexTool, ...IndexTool[]]>();
  for (const f of files) {
    const path = join(packagesDir, f);
    const buf = await readFile(path);
    const { manifest: m, logos } = await readPackageWithLogos(buf);
    const logoOf = (path: string | undefined): string | undefined => {
      const bytes = path === undefined ? undefined : logos.get(path);
      return path !== undefined && bytes !== undefined ? logoDataUrl(path, bytes) : undefined;
    };
    if (f !== `${m.id}-${m.version}.tgz`) {
      throw new ZtrError('invalid_input', `${f} must be named ${m.id}-${m.version}.tgz`);
    }
    let url: string;
    if (opts.baseUrl) url = new URL(f, opts.baseUrl.endsWith('/') ? opts.baseUrl : `${opts.baseUrl}/`).href;
    else if (opts.outFile) url = relative(dirname(opts.outFile), path).split(sep).join('/');
    else url = pathToFileURL(path).href;
    const version: IndexVersion = {
      version: m.version,
      coreApi: m.coreApi,
      url,
      sha256: createHash('sha256').update(buf).digest('hex'),
      size: buf.length,
    };
    const meta = {
      id: m.id,
      name: m.name,
      summary: m.summary,
      kind: m.kind,
      provides: m.provides,
      ...(m.wizard !== undefined ? { wizard: m.wizard } : {}),
      recommendedProviderId: recommendedProviderId(m),
      status: 'published' as const,
      ...indexToolMeta(m),
      ...(m.category !== undefined ? { category: m.category } : {}),
    };
    const toolLogo = logoOf(m.logo);
    const withLogos = {
      ...meta,
      ...(toolLogo !== undefined ? { logo: toolLogo } : {}),
      providers: meta.providers.map((p) => {
        const logo = logoOf(m.providers.find((x) => x.id === p.id)?.logo);
        return logo !== undefined ? { ...p, logo } : p;
      }),
    };
    const entry: IndexTool = { ...withLogos, versions: [version] };
    const others = byId.get(m.id);
    if (others) others.push(entry);
    else byId.set(m.id, [entry]);
  }
  const tools = [...byId.values()]
    .map(joinEntries)
    .sort((a, b) => a.id.localeCompare(b.id));
  return { registryVersion: 1, generatedAt: (opts.now ?? new Date()).toISOString(), tools };
}
