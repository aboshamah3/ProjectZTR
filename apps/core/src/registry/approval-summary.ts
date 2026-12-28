// The summary a person is shown before deciding a ticket (moved from mcp/tools-approve.ts so the
// Dashboard's decisions read and the MCP approve/get_approval tools share one definition).
import { createHash } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { schema, type Tx } from '@ztr/db';
import { approvedMaxMicros, isUuid, type AskReason, type RuleChange } from './approval.js';
import { launchRecipientCount } from '../campaigns/review.js';
import { countCsvImport, type CsvImportCount } from '../import/count.js';
import type { PersonField } from '../import/mapping.js';
import { channelContactFilter } from '../people/channel-contact.js';
import { resolveEntityId } from '../people/people.js';
import type { ToolUpdate } from '../tools/upgrade-preview.js';

const LAUNCH_SUBMIT = 'campaigns.launches.submit';
const PERMISSION_RECORD = 'permission.record';
const VOICE_CONSENT = 'voice.consent.record';
const CSV_IMPORT = 'import.csv.start';
const LOOSENS_RULE: AskReason = 'loosens_rule';
const TOOL_UPDATE: AskReason = 'tool_update';

/** The most something may cost, rounded up to a cent: the amount shown is never below what a run may take. */
export const usdAtMost = (micros: number): string => `$${(Math.ceil(micros / 10_000) / 100).toFixed(2)}`;

/** What a person is shown before deciding a ticket in chat. */
export interface ApprovalSummary {
  title: string;
  recipients?: number;
  maxMicros: number | null;
  basis: string | null;
  sender?: string;
  /** Set on a ticket with no cost estimate (`preview.costNote`): it says there is no maximum. */
  costNote?: string;
  /** Set on a ticket for a campaign launch: which campaign, and how its first message reads. */
  launch?: LaunchFacts;
  /** Set on a ticket for a permission grant: who, where, what for and what the assistant says proves it. */
  permission?: PermissionFacts;
  /** Set on a ticket for a CSV import marked as consent: how many rows and addresses, and what the assistant says proves it. */
  import?: ImportFacts;
  /** Set on a ticket that loosens a rule: about what, the rule of now and the new one, in core's own words. */
  change?: RuleChange;
  /** Set on a ticket for the update of a module: both versions and what the new one may do that the old one may not. */
  update?: ToolUpdate;
}

export interface LaunchFacts {
  campaign: string;
  /**
   * The first message as one of the people gets it, and only its start; null when the launch was reviewed again
   * since the ticket: then a yes to this ticket starts nothing.
   */
  message: { subject: string | null; text: string } | null;
}

export interface PermissionFacts {
  person: string;
  channel: string;
  purpose: string;
  lawfulBasis: string;
  evidence: string;
}

export interface ImportFacts {
  /** Counted from the file; null when it cannot be read to the end. */
  rows: number | null;
  /**
   * Different email addresses the import would read: the most the yes can record consent for (known and
   * suppressed ones get none). Of a file that breaks off, those before the break, which are still imported.
   * Null when nothing in the file can be read.
   */
  addresses: number | null;
  lawfulBasis: 'consent';
  statement: string;
}

export type SummaryRow = {
  kind: 'action' | 'dispatch';
  actionId: string | null;
  input: unknown;
  preview: unknown;
};

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

/** The summary of a ticket, from its stored preview and the rows it names (never from provider text). */
export async function approvalSummary(tx: Tx, row: SummaryRow): Promise<ApprovalSummary> {
  const preview = (row.preview ?? {}) as Record<string, unknown>;
  const cost = preview.cost as { maxMicros?: unknown; basis?: unknown } | null | undefined;
  const maxMicros = approvedMaxMicros(row.preview) ?? null;
  const basis = cost && typeof cost.basis === 'string' ? cost.basis : null;
  if (row.kind === 'dispatch') {
    const dispatchId = (row.input as { dispatchId?: unknown } | null)?.dispatchId;
    let sender: string | undefined;
    if (typeof dispatchId === 'string' && isUuid(dispatchId)) {
      const d = schema.dispatch;
      const a = schema.channelAccount;
      const [found] = await tx
        .select({ provider: d.provider, address: a.address })
        .from(d)
        .leftJoin(a, eq(a.id, d.channelAccountId))
        .where(eq(d.id, dispatchId))
        .limit(1);
      sender = found ? (found.address ?? found.provider) : undefined;
    }
    const subject = str(preview.subject);
    return {
      title: subject ? `Send one message: ${subject}` : 'Send one message',
      recipients: 1,
      maxMicros,
      basis,
      ...(sender ? { sender } : {}),
    };
  }
  if (row.actionId === PERMISSION_RECORD || row.actionId === VOICE_CONSENT) {
    const permission = await permissionFacts(tx, row.actionId === VOICE_CONSENT ? voiceGrant(row.input) : row.input);
    // The title carries it all: a chat client's confirmation box shows nothing else. Recording costs nothing.
    if (permission) return { title: permissionTitle(permission), maxMicros: 0, basis: null, permission };
  }
  if (row.actionId === CSV_IMPORT) {
    const facts = await importFacts(row.input);
    if (facts) return { title: importTitle(facts), maxMicros: 0, basis: null, import: facts };
  }
  const change = preview.reason === LOOSENS_RULE ? ruleChange(preview.change) : null;
  if (change) return { title: `${change.title}. Now: ${change.from}. New: ${change.to}`, maxMicros: 0, basis: null, change };
  let title = str(preview.title) ?? row.actionId ?? 'Run an action';
  if (preview.reason === TOOL_UPDATE && preview.update) return { title, maxMicros: 0, basis: null, update: preview.update as ToolUpdate };
  let recipients: number | undefined;
  let sender: string | undefined;
  let launchMax: number | null = null;
  let launch: LaunchFacts | null = null;
  if (row.actionId === LAUNCH_SUBMIT) {
    const { launchId, contentHash } = (row.input ?? {}) as { launchId?: unknown; contentHash?: unknown };
    if (typeof launchId === 'string' && isUuid(launchId)) {
      recipients = await launchRecipientCount(tx, launchId).catch(() => undefined);
      // The launch's sender(s) and its reviewed maximum cost.
      const [l] = await tx
        .select({ senders: schema.campaignLaunch.senders, maxCostMicros: schema.campaignLaunch.maxCostMicros, contentHash: schema.campaignLaunch.contentHash, campaign: schema.campaign.name })
        .from(schema.campaignLaunch)
        .innerJoin(schema.campaign, eq(schema.campaign.id, schema.campaignLaunch.campaignId))
        .where(eq(schema.campaignLaunch.id, launchId))
        .limit(1);
      if (l) {
        launchMax = l.maxCostMicros ?? null;
        sender = (await launchSenders(tx, l.senders)) ?? undefined;
        launch = { campaign: cut(l.campaign, CAMPAIGN_MAX), message: l.contentHash === contentHash ? await firstMessage(tx, launchId) : null };
        title = `Start the campaign "${launch.campaign}"`;
      }
    }
  }
  const costNote = str(preview.costNote);
  return {
    title,
    ...(recipients !== undefined ? { recipients } : {}),
    maxMicros: maxMicros ?? launchMax,
    basis,
    ...(sender ? { sender } : {}),
    ...(costNote ? { costNote } : {}),
    ...(launch ? { launch } : {}),
  };
}

const CAMPAIGN_MAX = 120;
const SUBJECT_MAX = 200;
const TEXT_MAX = 300;

const cut = (v: string, max: number): string => {
  const text = oneLine(v);
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/** The start of the first message of a reviewed launch, as the first of the people gets it. */
async function firstMessage(tx: Tx, launchId: string): Promise<LaunchFacts['message']> {
  const [m, r] = [schema.campaignLaunchMessage, schema.campaignLaunchRecipient];
  const [first] = await tx
    .select({ subject: m.subject, body: m.body })
    .from(m)
    .innerJoin(r, and(eq(r.launchId, m.launchId), eq(r.personId, m.personId), eq(r.state, 'included')))
    .where(and(eq(m.launchId, launchId), eq(m.state, 'ready')))
    .orderBy(asc(m.stepPosition), asc(m.personId))
    .limit(1);
  return first ? { subject: first.subject === null ? null : cut(first.subject, SUBJECT_MAX), text: cut(first.body ?? '', TEXT_MAX) } : null;
}

/** The two rules of a ticket that loosens one, or null when a text is missing (erasing a person can take them out). */
function ruleChange(v: unknown): RuleChange | null {
  const c = (v ?? {}) as Record<string, unknown>;
  const [title, from, to] = [str(c.title), str(c.from), str(c.to)];
  return title && from && to ? { title, from, to } : null;
}

const EVIDENCE_MAX = 400;

/** Text an assistant or an import wrote, on one line, without control or direction-changing characters. */
function oneLine(v: string): string {
  return v.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
}

/** `{ source: 'form', page: 3 }` as "source: form; page: 3"; says so when there is none or it was cut. */
function evidenceText(evidence: unknown): string {
  const entries = evidence !== null && typeof evidence === 'object' ? Object.entries(evidence) : [];
  const text = entries
    .map(([k, v]) => [oneLine(k), oneLine(typeof v === 'string' ? v : (JSON.stringify(v) ?? ''))] as const)
    .filter(([, v]) => v !== '' && v !== 'null')
    .map(([k, v]) => `${k}: ${v}`)
    .join('; ');
  return claimText(text);
}

/** What an assistant claims, on one line: says so when there is nothing or it was cut. */
function claimText(v: string): string {
  const text = oneLine(v);
  if (text === '') return 'none given';
  return text.length > EVIDENCE_MAX ? `${text.slice(0, EVIDENCE_MAX)}… (shortened)` : text;
}

/** What `voice.consent.record` records, as the `permission.record` input it runs. */
function voiceGrant(input: unknown): Record<string, unknown> {
  const i = (input ?? {}) as Record<string, unknown>;
  return { personId: i.personId, channel: 'voice', purpose: i.purpose, lawfulBasis: 'consent', evidence: { basis: i.basis } };
}

/** The facts of a `permission.record` ticket from its stored input, or null when the input is not one. */
async function permissionFacts(tx: Tx, input: unknown): Promise<PermissionFacts | null> {
  const i = (input ?? {}) as Record<string, unknown>;
  const channel = schema.OUTBOUND_CHANNELS.find((c) => c === i.channel);
  if (!channel || typeof i.personId !== 'string' || !isUuid(i.personId)) return null;
  const personId = await resolveEntityId(tx, 'person', i.personId);
  const [p] = await tx.select({ name: schema.person.displayName }).from(schema.person).where(eq(schema.person.id, personId)).limit(1);
  const cp = schema.contactPoint;
  const point = typeof i.contactPointId === 'string' && isUuid(i.contactPointId) ? eq(cp.id, i.contactPointId) : channelContactFilter(channel);
  const [address] = await tx.select({ value: cp.valueRaw }).from(cp).where(and(eq(cp.personId, personId), point)).orderBy(asc(cp.createdAt)).limit(1);
  const name = oneLine(p?.name ?? '').slice(0, 120);
  const at = oneLine(address?.value ?? '').slice(0, 320);
  return {
    person: name && at ? `${name} (${at})` : name || at || 'a person without a name or address',
    channel,
    purpose: String(i.purpose),
    lawfulBasis: String(i.lawfulBasis),
    evidence: evidenceText(i.evidence),
  };
}

const PURPOSE_TEXT: Record<string, string> = { marketing: 'marketing messages', service: 'service messages', requested_reply: 'replies they asked for' };
const CHANNEL_TEXT: Record<string, string> = { email: 'by email', voice: 'by phone call', whatsapp: 'on WhatsApp', telegram: 'on Telegram', linkedin: 'on LinkedIn' };

function permissionTitle(f: PermissionFacts): string {
  const what = `${PURPOSE_TEXT[f.purpose] ?? f.purpose} ${CHANNEL_TEXT[f.channel] ?? `on ${f.channel}`}`;
  const says = f.lawfulBasis === 'consent' ? `agreed to ${what}` : `may get ${what} (${f.lawfulBasis.replaceAll('_', ' ')})`;
  return `Record that ${f.person} ${says}. Evidence: ${f.evidence}`;
}

/** The facts of an `import.csv.start` ticket marked as consent, or null for any other import. */
async function importFacts(input: unknown): Promise<ImportFacts | null> {
  const i = (input ?? {}) as { contentBase64?: unknown; mapping?: unknown; attestation?: { lawfulBasis?: unknown; statement?: unknown } | null };
  if (i.attestation?.lawfulBasis !== 'consent') return null;
  const { statement } = i.attestation;
  const mapping = (i.mapping ?? {}) as Record<string, PersonField | null>;
  const count = typeof i.contentBase64 === 'string' && i.contentBase64 !== '' ? await countOf(i.contentBase64, mapping) : null;
  return {
    rows: count?.complete ? count.rows : null,
    addresses: count?.addresses ?? null,
    lawfulBasis: 'consent',
    statement: claimText(typeof statement === 'string' ? statement : ''),
  };
}

const COUNTS_KEPT = 100;
/**
 * Counts by the hash of the mapping and the file (another mapping reads other addresses): a 20 MB file takes
 * seconds to read, and the Dashboard asks again and again.
 */
const counts = new Map<string, Promise<CsvImportCount | null>>();

function countOf(contentBase64: string, mapping: Record<string, PersonField | null>): Promise<CsvImportCount | null> {
  const key = createHash('sha256').update(`${JSON.stringify(mapping)}\n`).update(contentBase64).digest('hex');
  const known = counts.get(key);
  if (known) return known;
  const counted = countCsvImport(Buffer.from(contentBase64, 'base64'), mapping).catch(() => null);
  counts.set(key, counted);
  if (counts.size > COUNTS_KEPT) counts.delete(counts.keys().next().value!);
  return counted;
}

/** The facts first and the assistant's own words last, so its text cannot pass for the rest of the sentence. */
function importTitle(f: ImportFacts): string {
  const n = (v: number) => v.toLocaleString('en-US');
  const what =
    f.addresses === null
      ? 'Import a CSV file (it could not be read) and record that every new email address in it'
      : f.rows === null
        ? `Import the first part of a CSV file (it cannot be read to the end) and record that every new email address in that part (up to ${n(f.addresses)})`
        : `Import a CSV file with ${n(f.rows)} ${f.rows === 1 ? 'row' : 'rows'} and record that every new email address in it (up to ${n(f.addresses)})`;
  return `${what} agreed to marketing by email. The assistant's statement: ${f.statement}`;
}

/** "email from a@x.com, b@x.com" / "email through voyciv": a launch's senders in plain words. */
async function launchSenders(tx: Tx, senders: unknown): Promise<string | null> {
  if (!Array.isArray(senders)) return null;
  const parts: string[] = [];
  for (const raw of senders) {
    const s = raw as { channel?: unknown; via?: unknown; toolId?: unknown; providerId?: unknown; accountIds?: unknown } | null;
    if (!s || typeof s.channel !== 'string') continue;
    if (s.via === 'mailbox' && Array.isArray(s.accountIds)) {
      const ids = s.accountIds.filter((x): x is string => typeof x === 'string' && isUuid(x));
      const rows = ids.length ? await tx.select({ address: schema.channelAccount.address }).from(schema.channelAccount).where(inArray(schema.channelAccount.id, ids)) : [];
      parts.push(`${s.channel} from ${rows.map((r) => r.address).join(', ') || 'a mailbox'}`);
    } else if (typeof s.toolId === 'string') {
      parts.push(`${s.channel} through ${typeof s.providerId === 'string' ? s.providerId : s.toolId}`);
    }
  }
  return parts.length ? parts.join('; ') : null;
}
