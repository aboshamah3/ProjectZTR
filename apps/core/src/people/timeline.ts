// One timeline per person. Every event whose `person_id` is the person, newest first.
// Core events take their title from CORE_TITLES; a tool's events from its manifest
// `events.timeline` (installed tools only, read from disk: core never imports a tool). Any other
// type, and every event of a tool that is no longer installed, gets the readable fallback
// `<Tool name>: <type in plain words>`, never raw JSON.
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, renderTimelineTitle, type ActionDef, type ManifestV1, type TimelineEntry } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { readInstalledManifest, toolDir, toolRuntimeFromEnv, type ToolRuntime } from '../tools/install.js';
import { effectiveTimeZone } from '../gate/quiet-hours.js';
import { isUuid, resolveEntityId } from './people.js';

export const TIMELINE_DEFAULT_LIMIT = 30;
export const TIMELINE_MAX_LIMIT = 100;

export const TimelineInput = z
  .object({
    personId: z.string().min(1).max(100),
    cursor: z.string().min(1).max(500).optional(),
    limit: z.number().int().min(1).max(TIMELINE_MAX_LIMIT).default(TIMELINE_DEFAULT_LIMIT),
  })
  .strict();

export const TimelineItem = z.object({
  id: z.string(),
  at: z.string(),
  type: z.string(),
  title: z.string(),
  /** The tool the event belongs to; null for core events. */
  toolId: z.string().nullable(),
  link: z.object({ href: z.string() }).nullable(),
});
export type TimelineItem = z.infer<typeof TimelineItem>;

export const TimelineOutput = z.object({ items: z.array(TimelineItem), nextCursor: z.string().nullable() });
export type TimelineOutput = z.infer<typeof TimelineOutput>;

type LinkKind = NonNullable<TimelineEntry['link']>;

/** Titles of the core events a person's timeline shows. */
export const CORE_TITLES: Readonly<Record<string, { title: string; link?: LinkKind }>> = {
  'person.created': { title: 'Added to contacts' },
  'person.updated': { title: 'Details edited' },
  'person.contact_point_added': { title: 'Contact detail added' },
  'person.post_engaged': { title: 'Engaged with a post' },
  'enrollment.created': { title: 'Enrolled in a campaign', link: 'campaign' },
  'enrollment.completed': { title: 'Got every message of a campaign', link: 'campaign' },
  'enrollment.exited': { title: 'Left a campaign', link: 'campaign' },
  'enrollment.paused': { title: 'Campaign paused', link: 'campaign' },
  'enrollment.needs_review': { title: 'Campaign message needs a check', link: 'campaign' },
  'dispatch.accepted': { title: 'Message sent' },
  'reply.received': { title: 'Replied', link: 'inbox' },
  'outreach.hand_sent': { title: 'Message sent by hand' },
  'outreach.hand_replied': { title: 'Answered a message sent by hand' },
  'outreach.hand_no_reply': { title: 'No answer to a message sent by hand' },
  'deal.created': { title: 'Deal created', link: 'deal' },
  'deal.moved': { title: 'Deal moved', link: 'deal' },
  'deal.won': { title: 'Deal won', link: 'deal' },
  'deal.lost': { title: 'Deal lost', link: 'deal' },
  'deal.deleted': { title: 'Deal deleted' },
  'permission.withdrawn': { title: 'Asked not to be contacted' },
  'suppression.added': { title: 'Marked do not contact' },
};

/** First parts (before the first dot) of core event types. Any other prefix is taken to belong to a tool. */
const CORE_NAMESPACES = new Set([
  'person',
  'organization',
  'contact_point',
  'enrollment',
  'dispatch',
  'reply',
  'message',
  'outreach',
  'deal',
  'pipeline',
  'permission',
  'suppression',
  'withdrawal',
  'conversation',
  'campaign',
  'contact_list',
  'approval',
  'auto_send_limit',
  'import',
  'form',
  'enquiry',
  'privacy',
  'mailbox',
  'credential',
  'secret_link',
  'policy',
  'ai',
  'action',
  'tool',
  'task',
  'webhook',
]);

/** `voice.call_ended` -> `voice call ended`. */
export function plainWords(type: string): string {
  return type.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function capitalise(s: string): string {
  return s.length === 0 ? s : s[0]!.toUpperCase() + s.slice(1);
}

/** A tool id as a name, for a tool whose manifest is not installed: `research-agent` -> `Research agent`. */
function nameFromId(id: string): string {
  return capitalise(id.replace(/[-_]+/g, ' '));
}

/** What the timeline knows about the installed tools: who emits each type, and its title. */
export interface TimelineCatalogue {
  byType: Map<string, { toolId: string; toolName: string; entry: TimelineEntry | null }>;
  names: Map<string, string>;
}

export function catalogueOf(tools: { toolId: string; manifest: Pick<ManifestV1, 'name' | 'events'> | null }[]): TimelineCatalogue {
  const byType: TimelineCatalogue['byType'] = new Map();
  const names = new Map<string, string>();
  for (const { toolId, manifest } of tools) {
    names.set(toolId, manifest?.name ?? nameFromId(toolId));
    if (!manifest?.events) continue;
    const entries = new Map((manifest.events.timeline ?? []).map((e) => [e.type, e]));
    for (const type of manifest.events.emits) {
      if (!byType.has(type)) byType.set(type, { toolId, toolName: manifest.name, entry: entries.get(type) ?? null });
    }
  }
  return { byType, names };
}

async function installedCatalogue(tx: Tx, rt: () => ToolRuntime): Promise<TimelineCatalogue> {
  const t = schema.toolInstall;
  const rows = await tx.select({ toolId: t.toolId, version: t.version }).from(t).orderBy(asc(t.createdAt), asc(t.toolId));
  if (rows.length === 0) return catalogueOf([]);
  let runtime: ToolRuntime | null = null;
  try {
    runtime = rt();
  } catch {
    runtime = null;
  }
  const tools = await Promise.all(
    rows.map(async (r) => ({
      toolId: r.toolId,
      manifest: runtime ? await readInstalledManifest(toolDir(runtime, r.toolId, r.version)).catch(() => null) : null,
    })),
  );
  return catalogueOf(tools);
}

function linkFor(kind: LinkKind | undefined, payload: Record<string, unknown>): { href: string } | null {
  const id = (k: string) => (typeof payload[k] === 'string' && isUuid(payload[k] as string) ? (payload[k] as string) : null);
  switch (kind) {
    // Conversations and campaigns have no web page (they are worked through the assistant): no link.
    case 'inbox':
    case 'campaign':
      return null;
    case 'deal': {
      const d = id('dealId');
      return { href: d ? `/deals?deal=${d}` : '/deals' };
    }
    default:
      return null;
  }
}

interface EventRow {
  id: string;
  at: string;
  type: string;
  actor: string;
  payload: unknown;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** The payload with every top-level time ("2026-12-28T14:10:12.966Z") as a person writes it. */
function readableTimes(payload: Record<string, unknown>, timeZone: string): Record<string, unknown> {
  const show = (v: unknown): unknown => {
    if (typeof v !== 'string' || !ISO_TIME.test(v) || Number.isNaN(Date.parse(v))) return v;
    const f = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
    // Intl puts a narrow no-break space before AM and PM.
    return f.format(new Date(v)).replace(/\u202f/g, ' ');
  };
  return Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, show(v)]));
}

/** The title, tool and link of one event; a time in the title is given in `timeZone`. Exported for tests. */
export function describeEvent(e: Pick<EventRow, 'type' | 'actor' | 'payload'>, cat: TimelineCatalogue, timeZone = 'UTC'): Omit<TimelineItem, 'id' | 'at' | 'type'> {
  const payload = e.payload && typeof e.payload === 'object' && !Array.isArray(e.payload) ? (e.payload as Record<string, unknown>) : {};
  const core = CORE_TITLES[e.type];
  if (core) return { title: core.title, toolId: null, link: linkFor(core.link, payload) };

  const known = cat.byType.get(e.type);
  if (known?.entry) {
    const title = renderTimelineTitle(known.entry.title, readableTimes(payload, timeZone));
    return { title: title.length > 0 ? title : `${known.toolName}: ${plainWords(e.type)}`, toolId: known.toolId, link: linkFor(known.entry.link, payload) };
  }
  if (known) return { title: `${known.toolName}: ${plainWords(e.type)}`, toolId: known.toolId, link: null };

  // Not an installed tool's type: a tool actor names its tool; else the type's first part
  // does, unless it is a core namespace.
  const prefix = e.type.split('.')[0] ?? e.type;
  const fromActor = e.actor.startsWith('tool:') ? e.actor.slice('tool:'.length) : null;
  const toolId = fromActor && fromActor.length > 0 ? fromActor : CORE_NAMESPACES.has(prefix) ? null : prefix.replace(/_/g, '-');
  if (toolId === null) return { title: capitalise(plainWords(e.type)), toolId: null, link: null };
  const name = cat.names.get(toolId) ?? nameFromId(toolId);
  return { title: `${name}: ${plainWords(e.type)}`, toolId, link: null };
}

function encodeCursor(at: string, id: string): string {
  return Buffer.from(JSON.stringify([at, id])).toString('base64url');
}

function decodeCursor(cursor: string): { at: string; id: string } {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string' && isUuid(v[1]) && !Number.isNaN(Date.parse(v[0]))) {
      return { at: v[0], id: v[1] };
    }
  } catch {
    // fall through
  }
  throw new ZtrError('invalid_input', 'invalid cursor');
}

const AT_UTC = sql<string>`to_char(${schema.event.occurredAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Resolves merges and returns the live person id, or throws `not_found`. */
async function livePersonId(tx: Tx, id: string): Promise<string> {
  const notFound = () => new ZtrError('not_found', `person "${id}" not found`);
  if (!isUuid(id)) throw notFound();
  const resolved = await resolveEntityId(tx, 'person', id);
  const [row] = await tx.select({ id: schema.person.id }).from(schema.person).where(eq(schema.person.id, resolved)).limit(1);
  if (!row) throw notFound();
  return row.id;
}

/**
 * One page of a person's timeline, newest first. The cursor is the last item's (occurred_at, id),
 * so pages stay stable while new events arrive.
 */
export async function personTimeline(
  tx: Tx,
  input: { personId: string; cursor?: string; limit: number },
  catalogue: () => Promise<TimelineCatalogue>,
): Promise<TimelineOutput> {
  const personId = await livePersonId(tx, input.personId);
  const e = schema.event;
  const after = input.cursor ? decodeCursor(input.cursor) : null;
  const rows: EventRow[] = await tx
    .select({ id: e.id, at: AT_UTC, type: e.type, actor: e.actor, payload: e.payload })
    .from(e)
    .where(
      and(
        eq(e.personId, personId),
        after ? sql`(${e.occurredAt}, ${e.id}) < (${after.at}::timestamptz, ${after.id}::uuid)` : undefined,
      ),
    )
    .orderBy(desc(e.occurredAt), desc(e.id))
    .limit(input.limit + 1);
  const page = rows.slice(0, input.limit);
  const cat = page.length > 0 ? await catalogue() : catalogueOf([]);
  const [settings] = page.length > 0 ? await tx.select({ timezone: schema.workspaceSettings.timezone }).from(schema.workspaceSettings).limit(1) : [];
  const timeZone = effectiveTimeZone(settings?.timezone);
  const items = page.map((r) => ({ id: r.id, at: r.at, type: r.type, ...describeEvent(r, cat, timeZone) }));
  const last = page[page.length - 1];
  return { items, nextCursor: rows.length > input.limit && last ? encodeCursor(last.at, last.id) : null };
}

/** `people.timeline` (read). Registered with the people actions. */
export function timelineAction(deps: { modules?: ToolRuntime } = {}): ActionDef<any, any> {
  const rt = (): ToolRuntime => deps.modules ?? toolRuntimeFromEnv();
  return defineAction({
    id: 'people.timeline',
    version: 1,
    title: 'Person timeline',
    description:
      "Everything that happened to one person, newest first: core events (added, enrolled, message sent, replied, deal moves, do-not-contact) and every installed tool's events, each with a readable title, the tool id (null for core) and a link where one exists. Events of a tool that is no longer installed show as '<Tool name>: <type>'. Pages with `cursor` (limit 1-100, default 30).",
    input: TimelineInput,
    output: TimelineOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      return personTimeline(ctx.tx, input, () => installedCatalogue(ctx.tx, rt));
    },
  });
}
