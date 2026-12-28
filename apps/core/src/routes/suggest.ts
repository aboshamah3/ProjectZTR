// Route suggestions: the rule candidates (`candidates.ts`), optionally reordered
// and reworded by the workspace's model, minus what the user dismissed. The model may only reorder
// the candidates and rewrite `title` and `why`: it is not asked for the steps, which are always the
// rules' own. A reply that names an id that is not a candidate is thrown away and the rule order is
// used. A suggestion never runs an action.
import { createHash, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { PAUSED_BY_USER, isIncompatible, remedyFor, type ActionCtx, type RemedyStatus } from '@ztr/sdk';
import { schema, type Db, type Tx } from '@ztr/db';
import { latestOffer, type OfferSummary } from '../ai/offer.js';
import { aiCredentialRow, runAi } from '../ai/service.js';
import { readInstalledManifest, toolDir, type ToolRuntime } from '../tools/install.js';
import { listToolsDetailed, type ToolListItem } from '../tools/lifecycle.js';
import { showsInUi } from '../tools/ui-manifest.js';
import { loadWizardState } from '../wizard/engine.js';
import { DEFAULT_PROFILE } from '../wizard/starter-sets.js';
import { candidateRoutes, routeId, toSuggestion, type Candidate, type HubId, type RouteCounts, type RouteState, type RouteSuggestion, type RouteTool } from './candidates.js';

/** Dismissed suggestions stay away this long. */
export const DISMISS_MS = 14 * 24 * 60 * 60 * 1000;
/** A ranked result is reused this long, unless the state (counts, tools, offer) changes first. */
export const RANK_TTL_MS = 60 * 60 * 1000;

/** Inbound classifications that are not a person waiting for an answer (as on Today). */
const NOT_A_REPLY = ['bounce_hard', 'bounce_soft', 'out_of_office', 'unsubscribe', 'not_related', 'negative'];

// ---- State --------------------------------------------------------------------------------------

/** The counts the rules read, in one statement (RLS keeps it to the workspace). */
export async function routeCounts(tx: Tx): Promise<RouteCounts> {
  const notReply = sql.join(NOT_A_REPLY.map((c) => sql`${c}`), sql`, `);
  // Not erased and not merged into another person.
  const isPerson = sql`p.erased_at is null
         and not exists (select 1 from entity_redirect r where r.entity_type = 'person' and r.from_id = p.id and r.undone_at is null)`;
  const res = await tx.execute<Record<string, number>>(sql`
    select
      (select count(*)::int from person p where ${isPerson}) as contacts,
      (select count(*)::int from person p where ${isPerson}
         and not exists (select 1 from contact_point cp where cp.person_id = p.id and cp.kind = 'email')) as without_email,
      (select count(*)::int from person p where ${isPerson}
         and exists (select 1 from contact_point cp where cp.person_id = p.id and cp.kind = 'email' and cp.verification_state <> 'invalid')
         and not exists (select 1 from enrollment e where e.person_id = p.id)) as ready,
      (select count(*)::int from conversation c where c.status = 'open' and c.needs_review = false
         and exists (select 1 from (select m.direction, m.classification from message m where m.conversation_id = c.id
                                    order by m.created_at desc, coalesce(m.received_at, m.created_at) desc limit 1) l
                     where l.direction = 'in' and coalesce(l.classification, '') not in (${notReply}))) as unanswered,
      (select count(distinct c.person_id)::int from conversation c join message m on m.conversation_id = c.id
         where c.person_id is not null and m.direction = 'in' and coalesce(m.classification, '') not in (${notReply})
         and not exists (select 1 from event ev where ev.type = 'booking.booked' and ev.person_id = c.person_id)) as replied_no_booking,
      (select count(*)::int from deal d join pipeline_stage s on s.id = d.stage_id where s.kind = 'open'
         and not exists (select 1 from event ev where ev.type = 'payments.link_created' and ev.payload->>'dealId' = d.id::text)) as deals_no_link
  `);
  const r = res.rows[0] ?? {};
  const n = (v: unknown) => Number(v ?? 0) || 0;
  return {
    contacts: n(r.contacts),
    contactsWithoutEmail: n(r.without_email),
    readyNotInOutreach: n(r.ready),
    unansweredReplies: n(r.unanswered),
    repliedWithoutBooking: n(r.replied_no_booking),
    dealsWithoutPaymentLink: n(r.deals_no_link),
  };
}

/** The person who most recently replied (by our ingest order) and has no meeting booked, if any. */
export async function bookingPerson(tx: Tx): Promise<string | null> {
  const notReply = sql.join(NOT_A_REPLY.map((c) => sql`${c}`), sql`, `);
  const res = await tx.execute<{ person_id: string }>(sql`
    select c.person_id from conversation c join message m on m.conversation_id = c.id
     where c.person_id is not null and m.direction = 'in' and coalesce(m.classification, '') not in (${notReply})
       and not exists (select 1 from event ev where ev.type = 'booking.booked' and ev.person_id = c.person_id)
     order by m.created_at desc limit 1
  `);
  return res.rows[0]?.person_id ?? null;
}

/** A short hash of the offer brief: a changed offer re-ranks (the comment on `RANK_TTL_MS`). */
const offerHashOf = (summary: unknown): string => createHash('sha256').update(JSON.stringify(summary ?? null)).digest('hex').slice(0, 16);

/**
 * A working tool with a connection that does not work (failed, or waiting for its key): a soft
 * note on Today, never a reason to call the tool not working.
 */
export interface ConnectionNote {
  toolId: string;
  toolName: string;
  providerId: string;
  providerName: string;
  /** The provider the tool uses meanwhile. */
  workingName: string;
}

/** `RouteState` plus the soft notes of the tools' connections. */
export type SuggestState = RouteState & { connectionNotes?: ConnectionNote[] };

type ToolRow = Pick<ToolListItem, 'id' | 'name' | 'state' | 'reason'> & Partial<Pick<ToolListItem, 'connections' | 'providers' | 'recommendedProviderId'>>;

/**
 * A tool as the rules see it, read from its `connections[]` (not the single provider): `active`
 * while any connection works (unless it is paused as a whole); otherwise the remedy names the
 * default connection's provider, else the recommended one.
 */
export function routeToolOf(t: ToolRow): { tool: RouteTool; notes: ConnectionNote[] } {
  const conns = t.connections ?? [];
  const pausedAsWhole = t.state === 'paused' && (t.reason === PAUSED_BY_USER || isIncompatible(t.reason));
  const working = conns.find((c) => c.state === 'active' && c.default) ?? conns.find((c) => c.state === 'active');
  const state = working && !pausedAsWhole && t.state !== 'available' ? 'active' : t.state;
  const status: RemedyStatus = {
    providerId: conns.find((c) => c.default)?.providerId ?? conns[0]?.providerId ?? null,
    recommendedProviderId: t.recommendedProviderId ?? null,
    providers: t.providers ?? [],
  };
  const tool: RouteTool = { id: t.id, name: t.name, state, remedy: remedyFor({ id: t.id, state, reason: t.reason }, status) };
  if (state !== 'active' || !working) return { tool, notes: [] };
  const nameOf = (id: string) => t.providers?.find((p) => p.id === id)?.name ?? id;
  const notes = conns
    .filter((c) => c.state === 'failed' || c.state === 'needs_key')
    .map((c) => ({ toolId: t.id, toolName: t.name, providerId: c.providerId, providerName: nameOf(c.providerId), workingName: nameOf(working.providerId) }));
  return { tool, notes };
}

/** One soft suggestion per note, after every rule: the tool works, one of its providers does not. */
export function noteRoutes(state: SuggestState): Candidate[] {
  return (state.connectionNotes ?? []).map((n) => ({
    id: routeId('fix_connection', `${n.toolId}:${n.providerId}`),
    title: `${n.providerName} is not working in ${n.toolName}`,
    why: `${n.toolName} still works through ${n.workingName}. Check the ${n.providerName} key, or disconnect it.`,
    steps: [{ label: `Open ${n.toolName} setup`, href: `/settings/tools/${encodeURIComponent(n.toolId)}`, needs: null }],
    warning: null,
    source: 'rules' as const,
    places: ['today', 'settings'] as HubId[],
  }));
}

/** Everything `candidateRoutes` reads, from the workspace. Never reads a credential value. */
export async function loadRouteState(ctx: ActionCtx, rt: ToolRuntime): Promise<SuggestState> {
  const installs = await ctx.tx.select().from(schema.toolInstall).orderBy(schema.toolInstall.createdAt, schema.toolInstall.toolId);
  // The registry cannot be read: the installed tools still count (none is offered to enable).
  const modules = await listToolsDetailed(ctx, rt)
    .then((r) => r.modules)
    .catch(() =>
      installs.map((r) => ({ id: r.toolId, name: r.toolId, state: r.state, reason: '', status: 'published' as const, source: 'registry' as const })),
    );
  const tools: RouteTool[] = [];
  const connectionNotes: ConnectionNote[] = [];
  for (const t of modules) {
    if (t.source !== 'registry') continue;
    if (t.state === 'available' && t.status !== 'published') continue;
    const r = routeToolOf(t);
    tools.push(r.tool);
    connectionNotes.push(...r.notes);
  }

  const sources: RouteState['sources'] = [];
  for (const row of installs) {
    if (!showsInUi(row)) continue;
    const manifest = await readInstalledManifest(toolDir(rt, row.toolId, row.version)).catch(() => null);
    for (const s of manifest?.prospecting?.sources ?? []) sources.push({ id: s.id, title: s.title, toolId: row.toolId });
  }

  const boxes = await ctx.tx.select({ status: schema.channelAccount.status }).from(schema.channelAccount);
  const offer = await latestOffer(ctx.tx);
  const counts = await routeCounts(ctx.tx);
  return {
    profile: (await loadWizardState(ctx)).profile ?? DEFAULT_PROFILE,
    offer: offer !== null,
    offerHash: offer ? offerHashOf(offer.summary) : null,
    tools,
    sources,
    mailbox: { connected: boxes.some((b) => b.status === 'active') },
    counts,
    bookingPersonId: counts.repliedWithoutBooking > 0 ? await bookingPerson(ctx.tx) : null,
    connectionNotes,
  };
}

/**
 * What a ranking depends on, coarsely: the profile, the offer brief's text (its hash), each tool's
 * state, the sources, the mailbox, and whether each count is zero. Exact counts are left out, so a
 * new contact or reply does not re-rank (a paid model call); a count that turns zero or non-zero
 * changes which routes exist, so it does.
 */
export function stateHash(state: SuggestState): string {
  const coarse = {
    profile: state.profile,
    offer: state.offer ? (state.offerHash ?? 'yes') : null,
    tools: state.tools.map((t) => [t.id, t.state, t.remedy.kind]),
    sources: state.sources,
    mailbox: state.mailbox.connected,
    counts: Object.fromEntries(Object.entries(state.counts).map(([k, v]) => [k, v > 0 ? 1 : 0])),
    ...(state.connectionNotes?.length ? { notes: state.connectionNotes.map((n) => `${n.toolId}:${n.providerId}`) } : {}),
  };
  return createHash('sha256').update(JSON.stringify(coarse)).digest('hex');
}

// ---- Dismissals ---------------------------------------------------------------------------------

/**
 * Who a dismissal belongs to: a signed-in user, else the key or client itself (`principal.id`). A
 * key that carries its creator's `userId` keeps its own dismissals, so it never hides a card from
 * that person.
 */
export const dismissOwner = (ctx: Pick<ActionCtx, 'principal'>): string =>
  ctx.principal.kind === 'user' && ctx.principal.userId ? ctx.principal.userId : ctx.principal.id;

/** The format of a route id (`routeId`): 16 lowercase hex characters. */
export const ROUTE_ID_RE = /^[0-9a-f]{16}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseDismissals(d: unknown): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  if (!isObj(d)) return out;
  for (const [user, ids] of Object.entries(d)) {
    if (!isObj(ids)) continue;
    out[user] = Object.fromEntries(Object.entries(ids).filter((e): e is [string, string] => typeof e[1] === 'string'));
  }
  return out;
}

async function allDismissals(tx: Tx): Promise<Record<string, Record<string, string>>> {
  const [row] = await tx.select({ d: schema.workspaceSettings.routeDismissals }).from(schema.workspaceSettings).limit(1);
  return parseDismissals(row?.d);
}

/** The ids `owner` dismissed in the last 14 days. */
export async function loadDismissals(tx: Tx, owner: string, now: Date): Promise<Set<string>> {
  const mine = (await allDismissals(tx))[owner] ?? {};
  return new Set(Object.entries(mine).filter(([, at]) => now.getTime() - Date.parse(at) < DISMISS_MS).map(([id]) => id));
}

/**
 * Stores a dismissal for `owner`; entries older than 14 days are dropped on the way. The settings
 * row is locked (`FOR UPDATE`) between the read and the write, so concurrent dismissals (two tabs,
 * two people) never lose each other's update.
 */
export async function saveDismissal(ctx: Pick<ActionCtx, 'tx' | 'workspaceId'>, owner: string, id: string, now: Date): Promise<void> {
  const t = schema.workspaceSettings;
  // The row exists before it is locked (a fresh workspace may have none yet).
  await ctx.tx.insert(t).values({ workspaceId: ctx.workspaceId, routeDismissals: {} }).onConflictDoNothing({ target: t.workspaceId });
  const locked = await ctx.tx.execute<{ d: unknown }>(sql`select route_dismissals as d from workspace_settings where workspace_id = ${ctx.workspaceId} for update`);
  const all = parseDismissals(locked.rows[0]?.d);
  const mine = Object.fromEntries(Object.entries(all[owner] ?? {}).filter(([, at]) => now.getTime() - Date.parse(at) < DISMISS_MS));
  mine[id] = now.toISOString();
  all[owner] = mine;
  await ctx.tx.update(t).set({ routeDismissals: all, updatedAt: now }).where(eq(t.workspaceId, ctx.workspaceId));
}

// ---- Model ranking ------------------------------------------------------------------------------

const RankedRoute = z.object({
  id: z.string().max(64),
  title: z.string().trim().min(1).max(120),
  why: z.string().trim().min(1).max(300),
});

/**
 * What the model is asked for: candidate ids in its order, each with a new title and why. Not the steps: those
 * shown are always the rules' own, and OpenAI's strict form allows no optional field.
 */
const RankRequest = z.object({ suggestions: z.array(RankedRoute).max(30) });

/** What is accepted as a reply. */
export const RankReply = z.object({
  suggestions: z
    .array(
      RankedRoute.extend({
        /** Optional echo of the steps; when present it must equal the candidate's. */
        steps: z.array(z.object({ label: z.string(), href: z.string() })).optional(),
      }),
    )
    .max(30),
});
export type RankReply = z.infer<typeof RankReply>;

const RANK_SYSTEM = [
  'You order next-step suggestions for a small B2B sales team.',
  'You get the candidate suggestions (id, title, why, steps) and the team\'s offer brief.',
  'Return the candidates you think matter most first. You may rewrite "title" (at most 12 words) and "why" (one plain sentence).',
  'Use only the given ids. Never add a suggestion, never add, remove or change a step or a link. Do not mention AI.',
].join(' ');

/** A link, a path or an action id in model text: `https://…`, `www.…`, `/settings/…`, `people.list`. */
const URL_RE = /\b(?:https?:\/\/|www\.)|[a-z0-9-]+\.(?:com|io|net|org|app|dev|ai|co)\b/i;
const PATH_RE = /(?:^|[\s("'`])\/[A-Za-z0-9_-]/;
const ACTION_ID_RE = /\b[a-z][a-z0-9_]+\.[a-z][a-z0-9_]+\b/;

const escapeRe = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether `text` names `tool`: its name (whole words, any case), or its id when the id is
 * distinctive (has a hyphen). A one-word plain name ("Email", "Voice", "Scoring") is not matched:
 * it is an ordinary word in a sentence ("email them today"), and matching it would throw away
 * most rewordings.
 */
function namesTool(text: string, tool: { id: string; name: string }): boolean {
  const named = !/^[A-Z][a-z]+$/.test(tool.name) && new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRe(tool.name)}(?:$|[^\\p{L}\\p{N}])`, 'iu').test(text);
  return named || (tool.id.includes('-') && new RegExp(`\\b${escapeRe(tool.id)}\\b`, 'i').test(text));
}

/** The tools a candidate itself offers: named in its own wording, or the tool of one of its steps. */
function ownTools(c: Candidate, tools: readonly { id: string; name: string }[]): Set<string> {
  const own = new Set<string>();
  const text = [c.title, c.why, ...c.steps.map((s) => s.label)].join('\n');
  for (const t of tools) if (namesTool(text, t)) own.add(t.id);
  for (const st of c.steps) {
    if (st.needs && 'toolId' in st.needs && typeof st.needs.toolId === 'string') own.add(st.needs.toolId);
    const m = /^\/settings\/tools\/([^/?#]+)/.exec(st.href);
    if (m) own.add(m[1]!);
    const sender = new URLSearchParams(st.href.split('?')[1] ?? '').get('sender');
    if (sender) own.add(sender);
  }
  return own;
}

/**
 * Model text that cannot be shown: it contains a link, a path or an action id, or names a registry
 * tool other than the candidate's own (a reply that names a tool that is not
 * installed, or an action that does not exist, is dropped).
 */
function unsafeWording(c: Candidate, text: string, tools: readonly { id: string; name: string }[]): boolean {
  if (URL_RE.test(text) || PATH_RE.test(text) || ACTION_ID_RE.test(text)) return true;
  const own = ownTools(c, tools);
  return tools.some((t) => !own.has(t.id) && namesTool(text, t));
}

/**
 * The candidates in the model's order with its wording, or null when the reply cannot be used:
 * an id that is not a candidate, a repeated id, steps that differ from the candidate's, or a title
 * or why with a link, a path, an action id or another tool's name (`tools`: the registry tools of
 * the state). The candidates the model left out follow in rule order, unchanged.
 */
export function applyRankReply(candidates: Candidate[], reply: unknown, tools: readonly { id: string; name: string }[] = []): Candidate[] | null {
  const parsed = RankReply.safeParse(reply);
  if (!parsed.success) return null;
  const byId = new Map(candidates.map((c) => [c.id, c]));
  const seen = new Set<string>();
  const ranked: Candidate[] = [];
  for (const s of parsed.data.suggestions) {
    const c = byId.get(s.id);
    if (!c || seen.has(s.id)) return null;
    if (s.steps !== undefined) {
      const same = s.steps.length === c.steps.length && s.steps.every((st, i) => st.label === c.steps[i]!.label && st.href === c.steps[i]!.href);
      if (!same) return null;
    }
    if (unsafeWording(c, `${s.title}\n${s.why}`, tools)) return null;
    seen.add(s.id);
    ranked.push({ ...c, title: s.title, why: s.why, source: 'ai' });
  }
  return [...ranked, ...candidates.filter((c) => !seen.has(c.id))];
}

/** Calls the workspace model once (budget hooks and usage ledger as for every AI call). */
export async function modelRank(tx: Tx, candidates: Candidate[], offer: OfferSummary | null, commit?: { db: Db; workspaceId: string }): Promise<unknown> {
  const list = candidates.map((c) => ({ id: c.id, title: c.title, why: c.why, steps: c.steps.map((s) => ({ label: s.label, href: s.href })) }));
  return runAi(tx, {
    task: 'routes.rank',
    system: RANK_SYSTEM,
    trusted: `CANDIDATES:\n${JSON.stringify(list, null, 2)}\n\nOFFER:\n${offer ? JSON.stringify(offer, null, 2) : '(no offer brief yet)'}`,
    schema: RankRequest,
    runId: randomUUID(),
    maxOutputTokens: 1500,
    ...(commit ? { commitUsage: commit } : {}),
  });
}

// ---- Selection ----------------------------------------------------------------------------------

/** A validated ranking (ids and wording only; steps always come from the current rules), or null for the rules order. */
type Ranking = { id: string; title: string; why: string }[] | null;

interface Cached {
  hash: string;
  at: number;
  ranking: Ranking;
}
/** In-process cache of rankings, per workspace and place. A failed or discarded reply is cached as the rules order. */
const rankCache = new Map<string, Cached>();
/** Model calls in flight, per workspace, place and state: concurrent requests share one call. */
const inFlight = new Map<string, Promise<Ranking>>();

/** Test seam. */
export function clearRankCache(): void {
  rankCache.clear();
  inFlight.clear();
}

export interface SuggestOptions {
  workspaceId: string;
  state: SuggestState;
  place?: HubId;
  limit: number;
  dismissed: ReadonlySet<string>;
  now: Date;
  /** `routes.suggest_ranked`: ask the model (only when `aiAvailable`). */
  ranked: boolean;
  aiAvailable: boolean;
  /** Calls the model; throws on any failure. */
  rank?: (candidates: Candidate[]) => Promise<unknown>;
}

/**
 * The ranking for `all` under `key`: the cached one while the state is the same and it is younger
 * than `RANK_TTL_MS`, else one model call (shared by concurrent requests). A provider error or a
 * reply that cannot be used is cached as the rules order for the same time, so a refetch never
 * pays for another call.
 */
async function rankingFor(o: SuggestOptions & { rank: NonNullable<SuggestOptions['rank']> }, key: string, all: Candidate[]): Promise<Ranking> {
  const hash = stateHash(o.state);
  const hit = rankCache.get(key);
  if (hit && hit.hash === hash && o.now.getTime() - hit.at < RANK_TTL_MS) return hit.ranking;
  const flightKey = `${key}|${hash}`;
  const pending = inFlight.get(flightKey);
  if (pending) return pending;
  const call = (async (): Promise<Ranking> => {
    let reply: unknown = null;
    try {
      reply = await o.rank(all);
    } catch {
      reply = null; // provider error, budget tripped, ...: the rules order stands
    }
    const applied = reply === null ? null : applyRankReply(all, reply, o.state.tools);
    const ranking: Ranking = applied ? applied.filter((c) => c.source === 'ai').map((c) => ({ id: c.id, title: c.title, why: c.why })) : null;
    rankCache.set(key, { hash, at: o.now.getTime(), ranking });
    return ranking;
  })().finally(() => inFlight.delete(flightKey));
  inFlight.set(flightKey, call);
  return call;
}

/** The suggestions to show: rules (or the validated model order), not dismissed, for the place, capped. */
export async function suggestRoutes(o: SuggestOptions): Promise<RouteSuggestion[]> {
  const all = [...candidateRoutes(o.state), ...noteRoutes(o.state)].filter((c) => !o.place || c.places.includes(o.place));
  let ordered = all;
  if (o.ranked && o.aiAvailable && o.rank && all.length > 1) {
    const ranking = await rankingFor({ ...o, rank: o.rank }, `${o.workspaceId}|${o.place ?? ''}`, all);
    // Applied to the current candidates: steps (links) are always the rules' own.
    if (ranking) ordered = applyRankReply(all, { suggestions: ranking }, o.state.tools) ?? all;
  }
  return ordered.filter((c) => !o.dismissed.has(c.id)).slice(0, o.limit).map(toSuggestion);
}

/** Whether the workspace has an AI key configured (its value is not read here). */
export async function aiAvailable(tx: Tx): Promise<boolean> {
  return !!(await aiCredentialRow(tx))?.meta;
}
