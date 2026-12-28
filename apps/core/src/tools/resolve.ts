// `tools.resolve`: from a capability, a goal or a free-text query to what is already
// active, or to the tools that would provide it, each with its recommended provider, the calls that
// set it up (`manage_tools` install, then connect) and what a person must supply. Everything comes
// from the registry index (capabilities and providers, `indexToolMeta`), the static tables below
// and stored state (installs, saved credential names, risk acknowledgements); never from a
// provider's answer, and never a key value.
import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import { toolGroupId, type ActionCtx } from '@ztr/sdk';
import { schema } from '@ztr/db';
import { BUILTIN_MANIFESTS, isBuiltinTool } from './builtin.js';
import { loadIndex, type ToolRuntime } from './install.js';
import { toolCredentialName, vendorCredentialName } from './lifecycle.js';
import { indexToolMeta, newestForCore, type IndexProvider, type IndexTool } from './registry-index.js';
import { riskAcknowledged } from './risk.js';

/** The goals `tools.resolve` answers, and the capability each one needs (`*`: any suffix). */
export const GOAL_CAPABILITY = {
  find_prospects: 'prospecting',
  launch_campaign: 'email_sender',
  handle_replies: 'inbox_channel:*',
} as const;
export type ResolveGoal = keyof typeof GOAL_CAPABILITY;

/**
 * The tools offered first for a capability, in order (static, like the recommended providers);
 * every other match follows by id.
 */
export const PREFERRED_TOOLS: Readonly<Record<string, readonly string[]>> = {
  prospecting: ['b2b-databases'],
  email_sender: ['voyciv', 'sequencers'],
  'inbox_channel:*': ['whatsapp', 'telegram'],
};

/** What the person reads when a candidate's provider has `risk: "high"` and nobody accepted it. */
export const RISK_HUMAN = 'a person accepts the account risk in the web app';

export const ToolResolveInput = z
  .object({
    capability: z.string().trim().min(1).max(100).optional(),
    goal: z.enum(Object.keys(GOAL_CAPABILITY) as [ResolveGoal, ...ResolveGoal[]]).optional(),
    query: z.string().trim().min(1).max(200).optional(),
  })
  .refine((v) => [v.capability, v.goal, v.query].filter((x) => x !== undefined).length === 1, {
    message: 'give exactly one of capability, goal and query',
  });
export type ToolResolveInput = z.infer<typeof ToolResolveInput>;

/** A call the assistant makes next: a workflow tool and its flat arguments (`{ operation, ...input }`). */
export const ResolveCall = z.object({ tool: z.string(), arguments: z.record(z.string(), z.unknown()) });
export type ResolveCall = z.infer<typeof ResolveCall>;

export const ResolveCandidate = z.object({
  toolId: z.string(),
  name: z.string(),
  summary: z.string(),
  installed: z.boolean(),
  provider: z.object({
    id: z.string(),
    vendor: z.string(),
    needsKey: z.boolean(),
    /** The provider's key (`vendor.<vendor>` or `tool.<id>.<provider>`) is saved; never the value. */
    keySaved: z.boolean(),
    risk: z.enum(['low', 'medium', 'high']),
    signupUrl: z.string().optional(),
    /** Where a person signs in to get the key, when the vendor has such a page (manifest `keyUrl`). */
    keyUrl: z.string().optional(),
    /** Set only when this provider is our pick: why. */
    recommendedReason: z.string().optional(),
  }),
  /** In order: install (when not installed and the registry is trusted), then connect. */
  steps: z.array(ResolveCall),
  /** What a person must supply or do first, in plain words; null when nothing. */
  human: z.string().nullable(),
});
export type ResolveCandidate = z.infer<typeof ResolveCandidate>;

export const ToolResolveOutput = z.object({
  /** Installed tools that are active and provide it, with their default provider. */
  active: z.array(z.object({ toolId: z.string(), providerId: z.string() })),
  /** Tools to set up, the preferred first; active tools are not repeated here. */
  candidates: z.array(ResolveCandidate),
});
export type ToolResolveOutput = z.infer<typeof ToolResolveOutput>;

type Entry = Pick<IndexTool, 'id' | 'name' | 'summary' | 'capabilities' | 'providers' | 'status' | 'versions'>;

/** Whether a capability list holds `want` (`x:*` matches any `x:<id>`; `a.b` matches `a.b@<n>`). */
export function hasCapability(capabilities: readonly string[], want: string): boolean {
  if (want.endsWith(':*')) {
    const prefix = want.slice(0, -1);
    return capabilities.some((c) => c.startsWith(prefix));
  }
  return capabilities.some((c) => c === want || (!want.includes('@') && c.startsWith(`${want}@`)));
}

const searchText = (e: Entry, groupName: string): string => [e.id, e.name, e.summary, groupName, ...e.capabilities].join(' ').toLowerCase();

/** Every word of `query` appears in the entry's id, name, summary, capabilities or group name (case ignored). */
function matchesQuery(e: Entry, query: string, groupName: string): boolean {
  const text = searchText(e, groupName);
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== '')
    .every((w) => text.includes(w));
}

/** Words of a sentence that say nothing about the job. */
const FILLER = new Set(
  'about and any are can could does for from get have how into let like make near need our please should some something that the their them they this tool use want what when where which who will with would you your'.split(' '),
);
const wordsOf = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u);
/** "meeting", "meetings" and "meet" all start with "meet". */
const stem = (word: string): string => (word.length > 4 ? word.replace(/(?:ings?|ies|ed|es|s)$/, '') : word);
/** At most this many tools for a sentence that no tool matches word for word. */
const NEAREST = 5;

/**
 * For a whole sentence ("let people book a meeting with me"), which hardly any tool holds word for word: the tools
 * that share its telling words, with their score. A word counts for more the fewer tools have it, and in a name.
 */
function nearest(entries: readonly Entry[], query: string, groupName: (id: string) => string): Map<string, number> {
  const texts = entries.map((e) => ({ id: e.id, name: wordsOf(e.name), all: wordsOf(searchText(e, groupName(e.id))) }));
  const scores = new Map<string, number>();
  for (const word of new Set(wordsOf(query).filter((w) => w.length > 2 && !FILLER.has(w)).map(stem))) {
    const has = (words: string[]): boolean => words.some((w) => w.startsWith(word));
    const hits = texts.filter((t) => has(t.all));
    for (const t of hits) scores.set(t.id, (scores.get(t.id) ?? 0) + (has(t.name) ? 3 : 1) / hits.length);
  }
  const best = Math.max(0, ...scores.values());
  return new Map([...scores].filter(([, score]) => score >= best / 2).sort((a, b) => b[1] - a[1]).slice(0, NEAREST));
}

function untrustedHuman(name: string, reason: string | undefined): string {
  const why = reason === 'registry_signature_invalid' ? 'its signature does not verify' : 'it is not the bundled registry and is unsigned';
  return `the tool registry is not trusted (${why}): a person must fix ZTR_REGISTRY_URL or ZTR_REGISTRY_PUBKEYS before ${name} can be installed`;
}

const connectCall = (toolId: string, providerId: string): ResolveCall => ({
  tool: 'manage_tools',
  arguments: { operation: 'connect', id: toolId, providerId },
});
const installCall = (toolId: string): ResolveCall => ({ tool: 'manage_tools', arguments: { operation: 'install', id: toolId } });

export async function resolveTools(ctx: ActionCtx, rt: ToolRuntime, input: ToolResolveInput): Promise<ToolResolveOutput> {
  const want = input.capability ?? (input.goal !== undefined ? GOAL_CAPABILITY[input.goal] : undefined);
  const loaded = await loadIndex(rt);
  // A tool shown in another tool's group (VoyCiv in Cold Email) is also found by that group's name.
  const groupName = (id: string): string => {
    const group = toolGroupId(id);
    return group === id ? '' : (loaded.index.tools.find((t) => t.id === group)?.name ?? '');
  };
  const builtins = BUILTIN_MANIFESTS.map((m): Entry => ({ id: m.id, name: m.name, summary: m.summary, status: 'published', versions: [], ...indexToolMeta(m) }));
  const query = input.query ?? '';
  const known = [...builtins, ...loaded.index.tools.filter((t) => !isBuiltinTool(t.id))];
  const near = want === undefined && !known.some((e) => matchesQuery(e, query, groupName(e.id))) ? nearest(known, query, groupName) : null;
  const matches = (e: Entry): boolean =>
    want !== undefined ? hasCapability(e.capabilities, want) : near ? near.has(e.id) : matchesQuery(e, query, groupName(e.id));
  const rows = await ctx.tx
    .select({ toolId: schema.toolInstall.toolId, state: schema.toolInstall.state, providerId: schema.toolInstall.providerId })
    .from(schema.toolInstall);
  const installs = new Map(rows.map((r) => [r.toolId, r]));

  const active: ToolResolveOutput['active'] = [];
  for (const e of builtins) {
    if (matches(e)) active.push({ toolId: e.id, providerId: (e.providers.find((p) => p.recommended) ?? e.providers[0]!).id });
  }

  const picked: { e: Entry; provider: IndexProvider; installed: boolean }[] = [];
  for (const e of loaded.index.tools) {
    if (isBuiltinTool(e.id) || !matches(e)) continue;
    const row = installs.get(e.id);
    const recommended = e.providers.find((p) => p.recommended) ?? e.providers[0];
    const chosen = (row?.providerId ? e.providers.find((p) => p.id === row.providerId) : undefined) ?? recommended;
    if (row?.state === 'active') {
      active.push({ toolId: e.id, providerId: row.providerId ?? chosen?.id ?? '' });
      continue;
    }
    // A planned tool has nothing to install; an entry from an older index names no providers.
    if (e.status !== 'published' || e.versions.length === 0 || !chosen) continue;
    // Nor does one whose every version is made for another core.
    if (row === undefined && newestForCore(e.versions) === null) continue;
    picked.push({ e, provider: chosen, installed: row !== undefined });
  }

  const names = picked.flatMap(({ e, provider }) => [toolCredentialName(e.id, provider.id), vendorCredentialName(provider.vendor)]);
  const saved = new Set(
    names.length === 0
      ? []
      : (await ctx.tx.select({ name: schema.credential.name }).from(schema.credential).where(inArray(schema.credential.name, names))).map(
          (r) => r.name,
        ),
  );

  const preferred = (want !== undefined ? PREFERRED_TOOLS[want] : undefined) ?? [];
  const rank = (id: string): number => {
    const i = preferred.indexOf(id);
    return i === -1 ? preferred.length : i;
  };
  // A free-text query keeps a group together, the tool shown in it before the group's own.
  // The nearest tools for a sentence come in the order of their score.
  const byGroup = (a: string, b: string): number =>
    near ? near.get(b)! - near.get(a)! : input.query === undefined ? 0 : toolGroupId(a).localeCompare(toolGroupId(b)) || Number(toolGroupId(a) === a) - Number(toolGroupId(b) === b);
  picked.sort((a, b) => rank(a.e.id) - rank(b.e.id) || byGroup(a.e.id, b.e.id) || a.e.id.localeCompare(b.e.id));
  active.sort((a, b) => byGroup(a.toolId, b.toolId));

  const candidates: ResolveCandidate[] = [];
  for (const { e, provider, installed } of picked) {
    const keySaved = provider.needsKey && (saved.has(toolCredentialName(e.id, provider.id)) || saved.has(vendorCredentialName(provider.vendor)));
    const riskOpen = provider.risk === 'high' && !(await riskAcknowledged(ctx.tx, e.id, provider.id));
    const canInstall = installed || loaded.trusted;
    const steps: ResolveCall[] = [];
    if (!installed && loaded.trusted) steps.push(installCall(e.id));
    if (canInstall && !riskOpen && (provider.needsKey || installed)) steps.push(connectCall(e.id, provider.id));
    let human: string | null = null;
    if (!canInstall) human = untrustedHuman(e.name, loaded.untrustedReason);
    else if (riskOpen) human = RISK_HUMAN;
    else if (provider.needsKey && !keySaved) human = `a ${provider.name} key`;
    candidates.push({
      toolId: e.id,
      name: e.name,
      summary: e.summary,
      installed,
      provider: {
        id: provider.id,
        vendor: provider.vendor,
        needsKey: provider.needsKey,
        keySaved,
        risk: provider.risk,
        ...(provider.signupUrl ? { signupUrl: provider.signupUrl } : {}),
        ...(provider.keyUrl ? { keyUrl: provider.keyUrl } : {}),
        ...(provider.recommendedReason ? { recommendedReason: provider.recommendedReason } : {}),
      },
      steps,
      human,
    });
  }
  return { active, candidates };
}
