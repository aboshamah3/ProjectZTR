// Read-only selectors for `system.next`: the workspace's sales state in one
// object, from direct SQL reads and installed manifests on disk. Nothing here runs an action
// (`ctx.run` and nested `executeAction` emit `action.executed`), calls `pipeline.get` (it seeds a
// pipeline), a wizard step or `loadRouteState`: loading the state writes no row anywhere.
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, ne, notExists, or, sql } from 'drizzle-orm';
import { providerBilling, providerVendor, type ManifestV1, type Principal } from '@ztr/sdk';
import { schema, type Tx } from '@ztr/db';
import { channelPricesOf } from '../actions/launches.js';
import { exclusionReason, loadLaunch } from '../campaigns/launch.js';
import { launchOverLimits } from '../campaigns/review.js';
import { addressProblem, launchRefusals, plainFor } from '../campaigns/safety.js';
import { domainOf } from '../email/accounts.js';
import type { DnsReport } from '../email/dns.js';
import { defaultClientCredential, loadOAuthClient } from '../email/oauth.js';
import { emailToolAvailability } from '../email/tool.js';
import { publicAddress } from '../env.js';
import { HAND_EVENTS, peopleAwaitingAnswer } from '../outreach/hand.js';
import { displayValues } from '../people/assertions.js';
import { doNotContactReasons } from '../people/next-action.js';
import { WizardState } from '../wizard/engine.js';
import { MAILBOX_CREDENTIAL } from './email-steps.js';
import type { Purpose } from '../permission/ledger.js';
import { loadLimits, type Limits } from '../usage/limits.js';
import { remaining } from '../usage/reserve.js';
import { readInstalledManifest, toolDir, type ToolRuntime } from '../tools/install.js';
import { connectionHealthPaused, InstallSettings, readToolConnections } from '../tools/lifecycle.js';
import { showsInUi } from '../tools/ui-manifest.js';
import { countVerifiedDestinations } from '../notifications/store.js';
import { ACTIVE_RUN_STATES, enrichmentRunsAdapter, importRunsAdapter, type RunCtx } from '../runs/runs.js';

export interface SalesState {
  /** Null when the principal may not manage policy (a member): no limits detail. */
  limits: Limits | null;
  /** Null together with `limits`. */
  budget: { dayLeftMicros: number; monthLeftMicros: number } | null;
  /** Whether the principal may set things up (install and connect tools). */
  canManage: boolean;
  offer: { ready: boolean };
  /** Empty for a principal without `modules:manage`. */
  tools: { id: string; /** Its name and the name of the service behind it, as a person reads them. */ name?: string; service?: string; state: string; providerId: string | null; needsKey: boolean; vendor: string | null; failed: boolean; pausedByPerson: boolean; signupUrl: string | null }[];
  sources: { sourceId: string; toolId: string; active: boolean; /** It works without money: a connected provider is free or paid with the credits of a plan. */ noMoney: boolean }[];
  senders: { channel: string; via: 'mailbox' | 'tool'; id: string; healthy: boolean }[];
  people: number;
  /** Companies in Contacts; a search for businesses saves only these. */
  companies: number;
  lists: number;
  /** Prospecting runs of the last 7 days whose results were found and never saved (`SAVE_EVENTS`). */
  unsavedResults: { toolId: string; runId: string; count: number }[];
  campaigns: { id: string; version: number; hasDraftSteps: boolean; /** Its first version (live, else drafted) has an email in it. */ hasEmail: boolean }[];
  launches: { id: string; campaignId: string; state: string; flagged: number; /** Messages that can go out. */ ready: number; firstFlag: string | null; contentHash: string | null; approvalId: string | null; /** The person said no to its last ticket. */ declined: boolean; /** Why submit would refuse the reviewed launch as a whole. */ refusal: { reason: string; plain: string } | null }[];
  tickets: { approvalId: string; title: string; kind: string }[];
  replies: { channel: string; count: number }[];
  heldMessages: number;
  activeRuns: { toolId: string | null; runId: string; kind: string; state: string }[];
  failedRuns: { toolId: string | null; runId: string; kind?: string }[];
  openDeals: number;
  /** Verified notification destinations; 0 until notifications exist. */
  notifyDestinations: number;
  /** Steps of `next` the person put aside (`system.next.skip`). */
  skipped: string[];
  /** Up to `WRITE_TO_MAX` people nobody has written to yet, oldest first; do-not-contact is left out. */
  writeTo: {
    personId: string;
    /** A launch would take them, and they are not somebody the owner only writes to by hand. */
    campaign: boolean;
    /** They have no email address, are not somebody the owner knows, nobody has looked one up yet, and a lookup has something to start from. */
    lookUp: boolean;
  }[];
  /** People written to by hand some days ago whose answer nobody recorded, longest wait first. */
  awaitingAnswer: { personId: string; campaignId: string | null; firstName: string | null }[];
  /** Somebody was written to by hand. */
  handSent: boolean;
  /** A launch was approved at least once. */
  launchedBefore: boolean;
  /** The own mailbox; empty for a principal that may not set things up. */
  mailbox: {
    /** The email tool is installed and not paused. */
    toolReady: boolean;
    toolInstalled: boolean;
    /** The saved app password (`MAILBOX_CREDENTIAL`), with the servers entered with it. */
    password: { smtpHost: string | null; imapHost: string | null } | null;
    boxes: { id: string; kind: string; status: string; healthy: boolean; domain: string; dns: DnsReport | null; tested: boolean }[];
    /** The sign-ins whose app this workspace has set up. */
    signin: ('google' | 'microsoft')[];
  };
  /** This server has an address of its own, so the unsubscribe link in mailbox email works. */
  publicAddress: boolean;
}

/** Conversation classifications that are not a person waiting for an answer (as Today). */
const NOT_A_REPLY = ['bounce_hard', 'bounce_soft', 'out_of_office', 'unsubscribe', 'not_related', 'negative'];

/** Tool inbox channels whose messages live in the tool's own table: table and thread column. */
// The tables live in each tool's own schema (`tool_<id>`, tools/migrate.ts), so the
// name is schema-qualified; an unqualified to_regclass never found them.
const TOOL_REPLY_TABLES: Record<string, { schema: string; table: string; thread: string }> = {
  telegram: { schema: 'tool_telegram', table: 'telegram_message', thread: 'chat_ref' },
  whatsapp: { schema: 'tool_whatsapp', table: 'whatsapp_message', thread: 'contact_id' },
};

/** The sequencing capability: an active tool that provides it sends a campaign's email. */
const EMAIL_SENDER_CAPABILITY = 'sequence.run@1';

const SAFE_TITLE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/**
 * How a first-party prospecting tool records a save of a run's results: the event its save
 * action emits and the payload field that names the run. A run of a tool not listed here is never
 * shown as unsaved (no nudge we cannot clear). Static table, like every hint `next` gives.
 */
const SAVE_EVENTS: Record<string, { type: string; runKey: string }> = {
  'b2b-databases': { type: 'b2b_databases.imported', runKey: 'searchId' },
  'source-google-maps': { type: 'source_google_maps.imported', runKey: 'runId' },
  'social-sourcing': { type: 'social_sourcing.imported', runKey: 'watchId' },
  'linkedin-sourcing': { type: 'linkedin_sourcing.engagers_saved', runKey: 'runId' },
};

/** A started prospecting run counts as active, and a finished one as unsaved, for this long. */
const PROSPECTING_WINDOW_MS = 7 * 24 * 3_600_000;
const DAY_MS = 24 * 3_600_000;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * Prospecting runs from stored state alone (no tool action runs here): a run a source tool started
 * (`run_authority`) with no `run.finished` event is active; a finished one with results and no
 * save event (`SAVE_EVENTS`) has unsaved results; one that failed or stopped at its budget in the last
 * day asks for a look. Only tools that declare a prospecting source count.
 */
async function prospectingRuns(
  tx: Tx,
  sourceTools: ReadonlySet<string>,
  now: Date,
): Promise<{ active: SalesState['activeRuns']; unsaved: SalesState['unsavedResults']; failed: SalesState['failedRuns'] }> {
  const out = { active: [] as SalesState['activeRuns'], unsaved: [] as SalesState['unsavedResults'], failed: [] as SalesState['failedRuns'] };
  if (sourceTools.size === 0) return out;
  const tools = [...sourceTools];
  const since = new Date(now.getTime() - PROSPECTING_WINDOW_MS);
  const ra = schema.runAuthority;
  const started = await tx
    .select({ toolId: ra.toolId, runId: ra.runId })
    .from(ra)
    .where(and(inArray(ra.toolId, tools), gt(ra.createdAt, since)))
    .orderBy(desc(ra.createdAt), asc(ra.runId))
    .limit(100);
  const ev = schema.event;
  const finishedRows = await tx
    .select({ payload: ev.payload, at: ev.occurredAt })
    .from(ev)
    // Twice the window: a run started near the window's edge still finds its finish.
    .where(and(eq(ev.type, 'run.finished'), gt(ev.occurredAt, new Date(now.getTime() - 2 * PROSPECTING_WINDOW_MS)), sql`${ev.payload}->>'kind' = 'prospecting'`, inArray(sql<string>`${ev.payload}->>'toolId'`, tools)))
    .orderBy(desc(ev.occurredAt), asc(ev.id))
    .limit(200);
  const saveTypes = tools.flatMap((t) => (SAVE_EVENTS[t] ? [SAVE_EVENTS[t]!.type] : []));
  const savedRows = saveTypes.length
    ? await tx
        .select({ type: ev.type, payload: ev.payload })
        .from(ev)
        .where(and(inArray(ev.type, saveTypes), gt(ev.occurredAt, since)))
        .limit(500)
    : [];
  const saved = new Set<string>();
  for (const r of savedRows) {
    const tool = Object.entries(SAVE_EVENTS).find(([, v]) => v.type === r.type)?.[0];
    const runId = (r.payload as Record<string, unknown> | null)?.[tool ? SAVE_EVENTS[tool]!.runKey : ''];
    if (tool && typeof runId === 'string') saved.add(`${tool}/${runId}`);
  }
  const finished = new Set<string>();
  for (const r of finishedRows) {
    const p = (r.payload ?? {}) as { toolId?: unknown; runId?: unknown; found?: unknown; state?: unknown };
    if (typeof p.toolId !== 'string' || typeof p.runId !== 'string' || !RUN_ID.test(p.runId)) continue;
    const key = `${p.toolId}/${p.runId}`;
    if (finished.has(key)) continue;
    finished.add(key);
    const found = typeof p.found === 'number' && Number.isFinite(p.found) ? Math.max(0, Math.floor(p.found)) : 0;
    if (r.at.getTime() <= since.getTime()) continue;
    if ((p.state === 'succeeded' || p.state === 'stopped_at_budget') && found > 0 && SAVE_EVENTS[p.toolId] && !saved.has(key)) {
      out.unsaved.push({ toolId: p.toolId, runId: p.runId, count: found });
    }
    if ((p.state === 'failed' || p.state === 'stopped_at_budget') && now.getTime() - r.at.getTime() < DAY_MS) {
      out.failed.push({ toolId: p.toolId, runId: p.runId, kind: 'prospecting' });
    }
  }
  for (const r of started) {
    if (RUN_ID.test(r.runId) && !finished.has(`${r.toolId}/${r.runId}`)) out.active.push({ toolId: r.toolId, runId: r.runId, kind: 'prospecting', state: 'running' });
  }
  return out;
}

/** The first reason why submit would refuse this reviewed launch as a whole, asked anew as submit does. */
async function refusalOf(tx: Tx, rt: ToolRuntime, workspaceId: string, launchId: string): Promise<{ reason: string; plain: string } | null> {
  const l = await loadLaunch(tx, launchId);
  const [refusal] = await launchRefusals(tx, l);
  if (refusal) return { reason: refusal.reason, plain: refusal.plain };
  const [over] = await launchOverLimits(tx, l, channelPricesOf({ modules: rt }, tx, workspaceId));
  return over ? { reason: over.reason, plain: plainFor(over.reason)! } : null;
}

type InstallRow = typeof schema.toolInstall.$inferSelect;

async function numberOf(q: Promise<{ n: number }[]>): Promise<number> {
  const [row] = await q;
  return Number(row?.n ?? 0);
}

async function manifests(tx: Tx, rt: ToolRuntime): Promise<{ row: InstallRow; manifest: ManifestV1 | null }[]> {
  const t = schema.toolInstall;
  const rows = await tx.select().from(t).orderBy(asc(t.createdAt), asc(t.toolId));
  return Promise.all(
    rows.map(async (row) => ({ row, manifest: await readInstalledManifest(toolDir(rt, row.toolId, row.version)).catch(() => null) })),
  );
}

function pausedByPerson(row: InstallRow): boolean {
  const s = InstallSettings.safeParse(row.settings ?? {});
  return s.success ? s.data.pausedByUser : false;
}

/** Inbound threads waiting for an answer in a tool's own message table (0 when the table is missing). */
export async function toolReplies(tx: Tx, channel: string): Promise<number> {
  const spec = TOOL_REPLY_TABLES[channel];
  if (!spec) return 0;
  const [exists] = (await tx.execute<{ t: string | null }>(sql`select to_regclass(${`${spec.schema}.${spec.table}`})::text as t`)).rows;
  if (!exists?.t) return 0;
  // A savepoint: a table of an older tool version (other columns) must not break the transaction.
  try {
    return await tx.transaction(async (sp) => {
      const table = sql`${sql.identifier(spec.schema)}.${sql.identifier(spec.table)}`;
      const thread = sql.identifier(spec.thread);
      // A tie on created_at (one sync writing both) counts the inbound message as the later one.
      const r = await sp.execute<{ n: string }>(sql`
        select count(*)::text as n from (
          select distinct on (${thread}) direction from ${table}
          order by ${thread}, created_at desc, (direction = 'in') desc
        ) last where last.direction = 'in'`);
      return Number(r.rows[0]?.n ?? 0);
    });
  } catch {
    return 0;
  }
}

const HAND_TYPES = Object.values(HAND_EVENTS);
/** What the tool that looks up email addresses records for each person, found or not. */
const LOOKED_UP = 'enrichment.completed';
/** The first campaign takes at most this many people (`FIRST_CAMPAIGN_MAX`). */
const WRITE_TO_MAX = 20;
/** People looked at before do-not-contact is taken out. */
const WRITE_TO_SCAN = 200;

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/**
 * Whether the tool that looks up addresses has something to start from: a LinkedIn address, or a first and last name
 * (or a full name of two words) and a company domain. The same rule as `lookupInput` in tools/enrichment/src/index.ts:
 * for anybody else the tool ends without `LOOKED_UP`, so the step would come back for ever.
 */
async function canLookUp(tx: Tx, person: { id: string; displayName: string | null }, now: Date): Promise<boolean> {
  const values = await displayValues(tx, 'person', person.id, now);
  const first = (...fields: string[]): string => fields.map((f) => text(values[f])).find((v) => v !== '') ?? '';
  if (first('linkedinUrl', 'linkedin_url', 'linkedin')) return true;
  const fullName = text(person.displayName).split(/\s+/).length >= 2;
  if (!fullName && !(first('firstName', 'first_name') && first('lastName', 'last_name'))) return false;
  const a = schema.affiliation;
  const o = schema.organizationRecord;
  const [org] = await tx
    .select({ domain: o.domain })
    .from(a)
    .innerJoin(o, eq(o.id, a.organizationId))
    .where(and(eq(a.personId, person.id), isNull(a.endedAt), isNotNull(o.domain), ne(o.domain, '')))
    .orderBy(desc(a.isPrimary), asc(a.createdAt))
    .limit(1);
  const domain = text(org?.domain) || first('domain', 'website', 'companyDomain');
  return domain.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '') !== '';
}

/**
 * People nobody has written to: no message by hand, not in a launch (unless it was cancelled) or a
 * campaign, no conversation. Erased, merged-away and do-not-contact people are left out. `campaign` agrees with
 * what `launch_create` will do with them for a message with this purpose (their permission, for example).
 */
async function peopleToWriteTo(tx: Tx, workspaceId: string, purpose: Purpose, now: Date): Promise<SalesState['writeTo']> {
  const p = schema.person;
  const e = schema.event;
  const r = schema.campaignLaunchRecipient;
  const l = schema.campaignLaunch;
  const en = schema.enrollment;
  const cv = schema.conversation;
  const red = schema.entityRedirect;
  const one = { one: sql`1` };
  const rows = await tx
    .select({
      id: p.id,
      displayName: p.displayName,
      relationship: p.relationship,
      looked: sql<boolean>`exists (select 1 from ${e} x where x.person_id = "person"."id" and x.type = ${LOOKED_UP})`,
    })
    .from(p)
    .where(
      and(
        isNull(p.erasedAt),
        notExists(tx.select(one).from(red).where(and(eq(red.entityType, 'person'), eq(red.fromId, p.id), isNull(red.undoneAt)))),
        notExists(tx.select(one).from(e).where(and(eq(e.personId, p.id), inArray(e.type, HAND_TYPES)))),
        notExists(tx.select(one).from(r).innerJoin(l, eq(l.id, r.launchId)).where(and(eq(r.personId, p.id), ne(l.status, 'cancelled')))),
        notExists(tx.select(one).from(en).where(eq(en.personId, p.id))),
        notExists(tx.select(one).from(cv).where(eq(cv.personId, p.id))),
      ),
    )
    .orderBy(asc(p.createdAt), asc(p.id))
    .limit(WRITE_TO_SCAN);
  const blocked = await doNotContactReasons(tx, workspaceId, rows.map((x) => x.id));
  const out: SalesState['writeTo'] = [];
  for (const x of rows.filter((r) => !blocked.has(r.id)).slice(0, WRITE_TO_MAX)) {
    const reason = x.relationship === 'knows_me' ? 'knows_me' : await exclusionReason(tx, x.id, purpose, undefined, now);
    out.push({ personId: x.id, campaign: reason === null, lookUp: reason === 'no_email' && !x.looked && (await canLookUp(tx, x, now)) });
  }
  return out;
}

const NO_MAILBOX: SalesState['mailbox'] = { toolReady: false, toolInstalled: false, password: null, boxes: [], signin: [] };

type BoxRow = Pick<typeof schema.channelAccount.$inferSelect, 'id' | 'kind' | 'address' | 'status' | 'health'>;

/** What the steps for the own mailbox (email-steps.ts) need to know. */
async function ownMailbox(tx: Tx, rows: BoxRow[], senders: SalesState['senders']): Promise<SalesState['mailbox']> {
  const tool = await emailToolAvailability(tx);
  const c = schema.credential;
  const [cred] = await tx.select({ meta: c.meta }).from(c).where(and(eq(c.name, MAILBOX_CREDENTIAL), eq(c.kind, 'smtp_imap'))).limit(1);
  const meta = (cred?.meta ?? {}) as Record<string, unknown>;
  const host = (...keys: string[]): string | null => keys.map((k) => meta[k]).find((v): v is string => typeof v === 'string' && v.trim() !== '') ?? null;
  const e = schema.event;
  const tested = rows.length
    ? await tx
        .selectDistinct({ id: e.entityId })
        .from(e)
        .where(and(eq(e.type, 'mailbox.test_sent'), inArray(e.entityId, rows.map((b) => b.id))))
    : [];
  const signin: SalesState['mailbox']['signin'] = [];
  for (const provider of ['google', 'microsoft'] as const) {
    if (await loadOAuthClient(tx, defaultClientCredential(provider)).catch(() => null)) signin.push(provider);
  }
  return {
    toolReady: tool.ok,
    toolInstalled: tool.ok || tool.reason !== 'not_installed',
    password: cred ? { smtpHost: host('smtp_host', 'smtpHost'), imapHost: host('imap_host', 'imapHost') } : null,
    boxes: rows.map((b) => ({
      id: b.id,
      kind: b.kind,
      status: b.status,
      healthy: senders.some((x) => x.id === b.id && x.healthy),
      domain: domainOf(b.address),
      dns: (b.health as { dns?: DnsReport } | null)?.dns ?? null,
      tested: tested.some((t) => t.id === b.id),
    })),
    signin,
  };
}

export async function loadSalesState(tx: Tx, rt: ToolRuntime, principal: Principal, now: Date): Promise<SalesState> {
  // Over MCP `setup` and `manage_tools` are listed for an operator only: nobody else is sent to them.
  const canManage = principal.permissions.has('modules:manage') && (principal.via !== 'mcp' || principal.operator);
  const seesLimits = principal.permissions.has('policy:manage');

  const limits = seesLimits ? await loadLimits(tx) : null;
  const left = seesLimits ? await remaining(tx, now) : null;

  const [offerRow] = await tx.select({ id: schema.offer.id }).from(schema.offer).where(eq(schema.offer.status, 'final')).limit(1);

  // Tools, sources and tool senders, from the install rows and installed manifests.
  const installed = await manifests(tx, rt);
  const tools: SalesState['tools'] = [];
  const sources: SalesState['sources'] = [];
  const senders: SalesState['senders'] = [];
  const toolChannels: string[] = [];
  for (const { row, manifest } of installed) {
    const conns = await readToolConnections(tx, row);
    const working = row.state === 'active' ? conns.filter((c) => c.state === 'active' && !connectionHealthPaused(c)) : [];
    const active = working.length > 0;
    // One key serves every tool of its vendor, so a second provider can fail while the tool still works.
    const failed = !active && (conns.some((c) => c.state === 'failed' || (c.state === 'active' && connectionHealthPaused(c))) || (row.state === 'paused' && showsInUi(row)));
    if (canManage) {
      const decl = manifest?.providers.find((p) => p.id === row.providerId) ?? null;
      const def = conns.find((c) => c.providerId === row.providerId);
      tools.push({
        id: row.toolId,
        ...(manifest ? { name: manifest.name } : {}),
        ...(decl?.shortName ? { service: decl.shortName } : {}),
        state: row.state,
        providerId: row.providerId,
        needsKey: row.state === 'needs_key' || def?.state === 'needs_key',
        vendor: decl ? providerVendor(decl) : null,
        failed,
        pausedByPerson: pausedByPerson(row),
        signupUrl: decl?.signupUrl ?? null,
      });
    }
    if (!manifest || !showsInUi(row)) continue;
    const noMoney = working.some((c) => providerBilling(manifest, c.providerId) !== 'money');
    for (const s of manifest.prospecting?.sources ?? []) sources.push({ sourceId: s.id, toolId: row.toolId, active, noMoney });
    if (manifest.provides.includes(EMAIL_SENDER_CAPABILITY)) senders.push({ channel: 'email', via: 'tool', id: row.toolId, healthy: active });
    for (const c of manifest.inbox?.channels ?? []) {
      senders.push({ channel: c.channel, via: 'tool', id: row.toolId, healthy: active });
      if (active && !toolChannels.includes(c.channel)) toolChannels.push(c.channel);
    }
  }

  // Mailboxes: healthy when active and their sending server answers.
  const boxes = await tx
    .select({
      id: schema.channelAccount.id,
      kind: schema.channelAccount.kind,
      address: schema.channelAccount.address,
      status: schema.channelAccount.status,
      health: schema.channelAccount.health,
    })
    .from(schema.channelAccount)
    .orderBy(asc(schema.channelAccount.createdAt), asc(schema.channelAccount.id));
  const mailboxes = boxes.map((b) => {
    const smtp = (b.health as { smtpSend?: string } | null)?.smtpSend;
    return { channel: 'email', via: 'mailbox' as const, id: b.id, healthy: b.status === 'active' && smtp !== 'unreachable' && smtp !== 'not_configured' };
  });
  senders.unshift(...mailboxes);

  const people = await numberOf(tx.select({ n: count() }).from(schema.person).where(isNull(schema.person.erasedAt)));
  const lists = await numberOf(tx.select({ n: count() }).from(schema.contactList));

  // Campaigns (not archived): their live version and whether steps are drafted at version + 1.
  const c = schema.campaign;
  const st = schema.campaignStep;
  const campaignRows = await tx
    .select({
      id: c.id,
      version: c.version,
      purpose: c.purpose,
      email: sql<boolean>`exists (select 1 from ${st} s where s.campaign_id = "campaign"."id" and s.campaign_version = greatest("campaign"."version", 1) and s.kind = 'email')`,
      drafted: sql<boolean>`exists (select 1 from ${st} s where s.campaign_id = "campaign"."id" and s.campaign_version = "campaign"."version" + 1)`,
    })
    .from(c)
    .where(ne(c.status, 'archived'))
    .orderBy(desc(c.updatedAt), asc(c.id))
    .limit(50);
  const campaigns = campaignRows.map((r) => ({ id: r.id, version: r.version, hasDraftSteps: Boolean(r.drafted), hasEmail: Boolean(r.email) }));

  // The campaign `next` takes the message from (`messageCampaign` in resolve.ts).
  const purpose = ((campaignRows.find((r) => r.email) ?? campaignRows[0])?.purpose as Purpose | null | undefined) ?? 'marketing';

  // Launches that are not over, newest first, with their ready and flagged message counts.
  const l = schema.campaignLaunch;
  const lm = schema.campaignLaunchMessage;
  const lr = schema.campaignLaunchRecipient;
  const a = schema.approval;
  const launchRows = await tx
    .select({
      id: l.id,
      campaignId: l.campaignId,
      state: l.status,
      contentHash: l.contentHash,
      approvalId: l.approvalId,
      flagged: sql<number>`(select count(*) from ${lm} m where m.launch_id = "campaign_launch"."id" and m.state = 'flagged')::int`,
      ready: sql<number>`(select count(*) from ${lm} m join ${lr} r on r.launch_id = m.launch_id and r.person_id = m.person_id and r.state = 'included' where m.launch_id = "campaign_launch"."id" and m.state = 'ready')::int`,
      declined: sql<boolean>`exists (select 1 from ${a} t where t.id = "campaign_launch"."approval_id" and t.status = 'rejected')`,
      firstFlag: sql<string | null>`(select m.flag from ${lm} m where m.launch_id = "campaign_launch"."id" and m.state = 'flagged' order by m.step_position, m.person_id limit 1)`,
    })
    .from(l)
    .where(inArray(l.status, ['draft', 'in_review', 'approved', 'running', 'paused']))
    .orderBy(desc(l.createdAt), asc(l.id))
    .limit(50);
  // A flag is a reason code core wrote at review (`missing_variable:first_name`); echoed only when it is one.
  const launches: SalesState['launches'] = launchRows.map((r) => ({
    ...r,
    flagged: Number(r.flagged),
    ready: Number(r.ready),
    declined: Boolean(r.declined),
    firstFlag: typeof r.firstFlag === 'string' && SAFE_TITLE.test(r.firstFlag) ? r.firstFlag : null,
    refusal: null,
  }));
  // Only for the reviewed launch `next` would offer to submit (`unfinishedLaunch` in resolve.ts).
  const waiting = launches.find((x) => ['draft', 'in_review'].includes(x.state) && !x.declined);
  if (waiting?.state === 'in_review' && waiting.contentHash) waiting.refusal = await refusalOf(tx, rt, principal.workspaceId, waiting.id);

  // Pending tickets: a title from the stored preview only when it is a plain id, else the action id.
  const pending = await tx
    .select({ id: a.id, kind: a.kind, actionId: a.actionId, preview: a.preview })
    .from(a)
    .where(and(eq(a.status, 'pending'), or(isNull(a.expiresAt), gt(a.expiresAt, now))))
    .orderBy(asc(a.createdAt), asc(a.id))
    .limit(50);
  const tickets = pending.map((p) => {
    const actionId = p.actionId && SAFE_TITLE.test(p.actionId) ? p.actionId : null;
    return { approvalId: p.id, kind: p.kind, title: p.kind === 'dispatch' ? 'Send a message' : actionId ? `Run ${actionId}` : 'Run an action' };
  });

  // Replies waiting: email conversations whose newest message is an inbound human reply (as Today),
  // then each active tool channel's own threads.
  const conv = schema.conversation;
  const m = schema.message;
  const emailWaiting = await tx.execute<{ n: string }>(sql`
    select count(*)::text as n from ${conv} c
    where c.status = 'open' and c.needs_review = false
      and exists (
        select 1 from (
          select mm.direction, mm.classification from ${m} mm
          where mm.conversation_id = c.id order by mm.created_at desc, (mm.direction = 'in') desc limit 1
        ) last
        where last.direction = 'in' and coalesce(last.classification, '') not in (${sql.join(NOT_A_REPLY.map((x) => sql`${x}`), sql`, `)})
      )`);
  const replies: SalesState['replies'] = [];
  const emailCount = Number(emailWaiting.rows[0]?.n ?? 0);
  if (emailCount > 0) replies.push({ channel: 'email', count: emailCount });
  for (const channel of toolChannels) {
    const n = await toolReplies(tx, channel);
    if (n > 0) replies.push({ channel, count: n });
  }

  const heldMessages = await numberOf(tx.select({ n: count() }).from(schema.dispatch).where(eq(schema.dispatch.state, 'held_review')));

  // Runs: launches, prospecting runs from `run_authority` and `run.finished` events,
  // plus the runs view's stored kinds read by SQL alone (enrichment bulk runs, imports).
  const activeRuns: SalesState['activeRuns'] = launches
    .filter((x) => x.state === 'running' || x.state === 'paused')
    .map((x) => ({ toolId: null, runId: x.id, kind: 'launch', state: x.state }));
  const failedRuns: SalesState['failedRuns'] = [];
  const runCtx: RunCtx = {
    tx,
    principal,
    run: async () => {
      throw new Error('selectors run no action');
    },
    sources: async () => [],
  };
  const prospecting = await prospectingRuns(tx, new Set(sources.map((x) => x.toolId)), now);
  activeRuns.push(...prospecting.active);
  failedRuns.push(...prospecting.failed);
  const stored = [...(await enrichmentRunsAdapter.list(runCtx, { state: 'all', limit: 50 })), ...(await importRunsAdapter.list(runCtx, { state: 'all', limit: 50 }))];
  for (const { view, createdAt } of stored) {
    if (ACTIVE_RUN_STATES.has(view.state)) activeRuns.push({ toolId: view.toolId, runId: view.runId, kind: view.kind, state: view.state });
    // A run that failed or stopped at its budget in the last day still asks for a look.
    else if ((view.state === 'failed' || view.state === 'stopped_at_budget') && now.getTime() - createdAt.getTime() < 24 * 3_600_000) {
      failedRuns.push({ toolId: view.toolId, runId: view.runId, kind: view.kind });
    }
  }

  const ps = schema.pipelineStage;
  const openDeals = await numberOf(
    tx
      .select({ n: count() })
      .from(schema.deal)
      .innerJoin(ps, eq(ps.id, schema.deal.stageId))
      .where(and(eq(ps.kind, 'open'), isNull(schema.deal.closedAt))),
  );

  const [settings] = await tx
    .select({ wizard: schema.workspaceSettings.wizard })
    .from(schema.workspaceSettings)
    .limit(1);
  const wizard = WizardState.safeParse(settings?.wizard ?? {});
  const address = publicAddress();
  const some = async (q: Promise<unknown[]>): Promise<boolean> => (await q).length > 0;
  const ev = schema.event;

  return {
    limits,
    budget: left ? { dayLeftMicros: left.dayMicros, monthLeftMicros: left.monthMicros } : null,
    canManage,
    offer: { ready: Boolean(offerRow) },
    tools,
    sources,
    senders,
    people,
    companies: await numberOf(tx.select({ n: count() }).from(schema.organizationRecord)),
    lists,
    unsavedResults: prospecting.unsaved,
    campaigns,
    launches,
    tickets,
    replies,
    heldMessages,
    activeRuns,
    failedRuns,
    openDeals,
    notifyDestinations: await countVerifiedDestinations(tx),
    skipped: (wizard.success ? wizard.data.nextSkipped : undefined) ?? [],
    writeTo: await peopleToWriteTo(tx, principal.workspaceId, purpose, now),
    awaitingAnswer: (await peopleAwaitingAnswer(tx, { now, limit: 1 })).map(({ personId, campaignId, firstName }) => ({ personId, campaignId, firstName })),
    handSent: await some(tx.select({ id: ev.id }).from(ev).where(inArray(ev.type, HAND_TYPES)).limit(1)),
    launchedBefore: await some(
      tx
        .select({ id: l.id })
        .from(l)
        .where(inArray(l.status, ['approved', 'running', 'paused', 'finished']))
        .limit(1),
    ),
    mailbox: canManage ? await ownMailbox(tx, boxes, mailboxes) : NO_MAILBOX,
    publicAddress: address.allowLocal || addressProblem(address.baseUrl) === null,
  };
}
