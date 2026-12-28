// Erasure of approval tickets. A ticket holds its action's input, what the reviewer was shown
// and the result, so it can hold an erased person's name, address, evidence and message text. That text
// goes; the ids, status, action id, cost, deciders and times stay for the audit trail.
//
// - A ticket about this person alone keeps only ids and core's own facts. While it waits, it is closed.
// - A ticket about several people loses only this person's text. Its input is what a person approves (the
//   binding hash), so when that has to change the waiting ticket is closed. A list of ids holds no text
//   and stays as it is; a waiting CSV import loses the person's rows and is bound again to what is left.
import { asc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { parse } from 'csv-parse/sync';
import { schema, type Tx } from '@ztr/db';
import { NO_ESTIMATE_NOTE, NO_ESTIMATE_NO_LIMIT_NOTE, actionBindingHash } from '../registry/approval.js';
import { canonicalJson } from '../registry/idempotency.js';
import { sniffCsv } from '../import/csv.js';
import { canonicalEmail, canonicalLinkedinUrl } from '../people/canonical.js';
import { isUuid } from '../people/people.js';

/** The `result` of a ticket erasure closed. */
export const PERSON_ERASED = {
  reason: 'person_erased',
  message: 'A person this request names was erased, so the request was closed. Nothing ran.',
} as const;

const ERASED_TEXT = '[erased]';
const ERASED_BASIS = 'Removed when the person was erased.';
const CSV_IMPORT = 'import.csv.start';

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const digitsOf = (v: string) => v.replace(/\D/g, '');
const escapeRegExp = (v: string) => v.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

// ---- recognising the person ----------------------------------------------------------------------

/** How a ticket can name the person: ids, addresses in any spelling, and (once it is known to) their name. */
class Traces {
  private readonly contacts = new Set<string>();
  private readonly phones: string[] = [];
  /** Addresses inside a longer text, matched whole: ada@x.com is not in ada@x.com.au. */
  private readonly addresses: RegExp[] = [];
  private readonly names: RegExp[] = [];
  /** Text to look for in the database first (lowercase, as JSON writes it). */
  readonly search: string[];
  /** The last nine digits of each phone number: a number is also written with spaces or without its country. */
  readonly phoneSearch: string[] = [];

  constructor(
    private readonly ids: Set<string>,
    points: { kind: string; valueRaw: string; valueCanonical: string }[],
    names: string[],
  ) {
    for (const p of points) {
      for (const value of [p.valueRaw, p.valueCanonical]) {
        const v = value.trim().toLowerCase();
        if (v.length < 5 || this.contacts.has(v)) continue;
        this.contacts.add(v);
        // A bare handle or number is only recognised as a whole value: inside a text it could be any word.
        if (p.kind !== 'phone' && /[@/]/.test(v)) this.addresses.push(addressPattern(v));
      }
      const digits = p.kind === 'phone' ? digitsOf(p.valueCanonical) : '';
      if (digits.length >= 9) {
        this.phones.push(digits);
        this.phoneSearch.push(digits.slice(-9));
      }
    }
    // A name is common text: it is looked for only in tickets already known to name the person.
    for (const raw of names) {
      const name = raw.trim();
      if (name.length < 3) continue;
      this.names.push(new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(name).replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}_])`, /\s/.test(name) ? 'giu' : 'gu'));
    }
    this.search = [...this.ids, ...this.contacts].map((v) => JSON.stringify(v).slice(1, -1));
  }

  isId(v: unknown): boolean {
    return typeof v === 'string' && this.ids.has(v.toLowerCase());
  }

  /** The whole value is one of the person's addresses, in any spelling. */
  isContact(v: unknown): boolean {
    if (typeof v !== 'string' && typeof v !== 'number') return false;
    const s = String(v).trim();
    if (s.length > 500) return false;
    if (this.contacts.has(s.toLowerCase()) || this.isPhone(s)) return true;
    const canonical = typeof v === 'string' ? (s.includes('@') ? canonicalEmail(s) : canonicalLinkedinUrl(s)) : null;
    return canonical !== null && this.contacts.has(canonical.toLowerCase());
  }

  private isPhone(v: string): boolean {
    if (this.phones.length === 0 || !/^\+?[\d\s()./-]+$/.test(v)) return false;
    const d = digitsOf(v).replace(/^0+/, '');
    return d.length >= 9 && this.phones.some((p) => p.endsWith(d));
  }

  /** The text without the person's addresses and name. */
  clean(v: string): string {
    let out = this.withoutAddresses(v);
    for (const re of this.names) out = out.replace(re, ERASED_TEXT);
    return out;
  }

  withoutAddresses(v: string): string {
    if (this.isId(v)) return v;
    if (this.isContact(v)) return ERASED_TEXT;
    let out = v;
    for (const re of this.addresses) out = out.replace(re, ERASED_TEXT);
    if (this.phones.length > 0) out = out.replace(/(?:\+|\()?\d[\d\s()./-]{7,}\d/g, (m) => (this.isPhone(m) ? ERASED_TEXT : m));
    return out;
  }
}

function addressPattern(address: string): RegExp {
  const end = '(?![\\p{L}\\p{N}_%]|[.-][\\p{L}\\p{N}])';
  if (address.includes('@')) return new RegExp(`(?<![\\p{L}\\p{N}_.%+-])${escapeRegExp(address)}${end}`, 'giu');
  // A profile link, also written with a scheme and a host prefix (https://www.).
  return new RegExp(`(?<![\\p{L}\\p{N}_-])(?:https?:\\/\\/)?(?:[a-z]+\\.)?${escapeRegExp(address)}${end}`, 'giu');
}

/** True when an id or address of the person is anywhere in `v`: a value, a field's name, or inside a text. */
function mentions(t: Traces, v: unknown): boolean {
  if (Array.isArray(v)) return v.some((x) => mentions(t, x));
  if (isObject(v)) return Object.entries(v).some(([k, x]) => mentions(t, k) || mentions(t, x));
  return t.isId(v) || t.isContact(v) || (typeof v === 'string' && t.withoutAddresses(v) !== v);
}

/** True when one of the values in `v` is an id or address of the person (an entry about them, not a text that quotes them). */
function namesThem(t: Traces, v: unknown): boolean {
  if (Array.isArray(v)) return v.some((x) => namesThem(t, x));
  if (isObject(v)) return Object.values(v).some((x) => namesThem(t, x));
  return t.isId(v) || t.isContact(v);
}

/**
 * True when `v` is about this person alone: it names them outside any list. In an action's input a list
 * counts too when every entry is theirs, or when it holds one of their addresses (one contact's addresses).
 */
function aboutThem(t: Traces, v: unknown, isInput: boolean): boolean {
  if (Array.isArray(v)) return isInput && v.length > 0 && (v.some((x) => t.isContact(x)) || v.every((x) => mentions(t, x)));
  if (isObject(v)) return Object.values(v).some((x) => aboutThem(t, x, isInput));
  return t.isId(v) || t.isContact(v);
}

// ---- cleaning -------------------------------------------------------------------------------------

const CODE_KEYS = new Set(['channel', 'purpose', 'kind', 'lawfulBasis', 'status', 'state', 'toolId', 'providerId']);

/** Only ids, yes/no values and the codes of a few known fields; `undefined` when nothing is left. */
function idsOnly(t: Traces, v: unknown, key = ''): unknown {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return isUuid(v) || (CODE_KEYS.has(key) && /^[a-z0-9_-]{1,40}$/.test(v) && t.clean(v) === v) ? v : undefined;
  if (Array.isArray(v)) {
    const kept = v.map((x) => idsOnly(t, x)).filter((x) => x !== undefined);
    return kept.length > 0 ? kept : undefined;
  }
  if (!isObject(v)) return undefined;
  const kept = Object.entries(v)
    .filter(([k]) => k !== 'evidence' && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(k) && t.clean(k) === k)
    .map(([k, x]) => [k, idsOnly(t, x, k)] as const)
    .filter(([, x]) => x !== undefined);
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/** The preview of a ticket about one person: ids and what core itself wrote (title, effects, cost, reason). */
function previewFacts(t: Traces, preview: unknown): unknown {
  if (!isObject(preview)) return null;
  const out = (idsOnly(t, preview) ?? {}) as Json;
  if (typeof preview.title === 'string') out.title = t.clean(preview.title);
  if (Array.isArray(preview.effects)) out.effects = preview.effects.filter((e) => typeof e === 'string' && /^[a-z_]{1,40}$/.test(e));
  for (const k of ['version', 'spentMicros']) if (typeof preview[k] === 'number') out[k] = preview[k];
  if (typeof preview.reason === 'string' && /^[a-z_]{1,40}$/.test(preview.reason)) out.reason = preview.reason;
  if (preview.costNote === NO_ESTIMATE_NOTE || preview.costNote === NO_ESTIMATE_NO_LIMIT_NOTE) out.costNote = preview.costNote;
  if (isObject(preview.authorization) || preview.authorization === 'limits') out.authorization = preview.authorization;
  if (preview.cost === null) out.cost = null;
  else if (isObject(preview.cost)) out.cost = { maxMicros: preview.cost.maxMicros, currency: preview.cost.currency, basis: ERASED_BASIS };
  return out;
}

/** A ticket about several people: this person's entries keep their ids only, their addresses and name leave every text. */
function withoutThem(t: Traces, v: unknown): unknown {
  if (typeof v === 'string') return t.clean(v);
  if (typeof v === 'number') return t.isContact(v) ? null : v;
  if (Array.isArray(v)) return v.map((x) => (isObject(x) && namesThem(t, x) ? (idsOnly(t, x) ?? {}) : withoutThem(t, x)));
  if (!isObject(v)) return v;
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k]) => t.isId(k) || t.clean(k) === k)
      .map(([k, x]) => [k, t.isId(k) ? (idsOnly(t, x) ?? null) : withoutThem(t, x)]),
  );
}

/** A CSV import's file without the person's rows, and whether it can still be imported. `null` when no row is theirs. */
function fileWithoutThem(t: Traces, contentBase64: string): { contentBase64: string; readable: boolean } | null {
  const buf = Buffer.from(contentBase64, 'base64');
  let records: { record: string[]; raw: string }[];
  let hasHeader: boolean;
  let columns: string[];
  try {
    const s = sniffCsv(buf);
    ({ hasHeader, columns } = s);
    const opts = { delimiter: s.delimiter, bom: true, relax_column_count: true, relax_quotes: true, skip_empty_lines: true, info: true, raw: true };
    records = parse(buf, opts) as unknown as { record: string[]; raw: string }[];
  } catch {
    // Not a file an import could read either: drop it whole when it holds one of their addresses.
    const text = buf.toString('utf8');
    return t.withoutAddresses(text) === text ? null : { contentBase64: '', readable: false };
  }
  // Any row that holds one of their addresses goes, also inside a longer cell ("Ada <ada@x.com>"). A name
  // alone is not enough: that row may be someone else with the same name.
  const kept = records.filter((r, i) => (hasHeader && i === 0) || !mentions(t, r.record));
  if (kept.length === records.length) return null;
  const rows = kept.length - (hasHeader ? 1 : 0);
  if (rows <= 0) return { contentBase64: '', readable: false };
  const rest = Buffer.from(kept.map((r) => r.raw).join(''), 'utf8');
  return { contentBase64: rest.toString('base64'), readable: readsAs(rest, hasHeader, columns) };
}

/** The import detects the header and columns again: what is left of a file must still read the same way. */
function readsAs(buf: Buffer, hasHeader: boolean, columns: string[]): boolean {
  try {
    const s = sniffCsv(buf);
    return s.hasHeader === hasHeader && canonicalJson(s.columns) === canonicalJson(columns);
  } catch {
    return false;
  }
}

// ---- the step -------------------------------------------------------------------------------------

type Ticket = Pick<typeof schema.approval.$inferSelect, 'id' | 'status' | 'actionId' | 'input' | 'bindingHash' | 'preview' | 'result'>;
type Change = Partial<Pick<Ticket, 'status' | 'input' | 'bindingHash' | 'preview' | 'result'>>;

/** What to store on the ticket instead, or null when it does not name the person. */
function cleaned(t: Traces, row: Ticket): Change | null {
  const closedBefore = isObject(row.result) && row.result.reason === PERSON_ERASED.reason;
  const close: Change = row.status === 'pending' ? { status: 'void', result: PERSON_ERASED } : closedBefore ? { result: row.result } : {};

  if (aboutThem(t, row.input, true) || aboutThem(t, row.preview, false) || aboutThem(t, row.result, false)) {
    return { input: idsOnly(t, row.input) ?? null, preview: previewFacts(t, row.preview), result: idsOnly(t, row.result) ?? null, ...close };
  }

  // A CSV import's file is base64: its rows are looked at, never the encoded text.
  const isImport = row.actionId === CSV_IMPORT && isObject(row.input) && typeof row.input.contentBase64 === 'string';
  const { contentBase64, ...fields } = isImport ? (row.input as Json) : ({} as Json);
  const file = isImport ? fileWithoutThem(t, contentBase64 as string) : null;
  const before = isImport ? fields : row.input;
  if (!file && ![before, row.preview, row.result].some((v) => mentions(t, v))) return null;

  const after = withoutThem(t, before);
  const sameFields = canonicalJson(after) === canonicalJson(before);
  const input = isImport ? { ...(after as Json), contentBase64: file?.contentBase64 ?? contentBase64 } : after;
  const change: Change = { input, preview: withoutThem(t, row.preview), result: closedBefore ? row.result : withoutThem(t, row.result) };
  if (row.status !== 'pending' || (sameFields && !file)) return change;

  // What waits may only run as what a person approves: the rest of an import is bound again, all else is closed.
  const version = isObject(row.preview) ? row.preview.version : undefined;
  if (sameFields && file?.readable && typeof version === 'number' && actionBindingHash({ id: CSV_IMPORT, version }, row.input) === row.bindingHash) {
    return { ...change, bindingHash: actionBindingHash({ id: CSV_IMPORT, version }, input) };
  }
  return { ...change, ...close };
}

/** Everything a ticket can name the person by, read while those rows still exist. */
async function tracesOf(tx: Tx, personIds: string[]): Promise<Traces> {
  const { person, contactPoint: cp, conversation, participant, dispatch, enrollment } = schema;
  const people = await tx.select({ name: person.displayName }).from(person).where(inArray(person.id, personIds));
  const points = await tx
    .select({ id: cp.id, kind: cp.kind, valueRaw: cp.valueRaw, valueCanonical: cp.valueCanonical })
    .from(cp)
    .where(inArray(cp.personId, personIds));
  const pointIds = points.map((p) => p.id);
  const rows = [
    ...(await tx.select({ id: conversation.id }).from(conversation).where(inArray(conversation.personId, personIds))),
    ...(pointIds.length ? await tx.select({ id: participant.conversationId }).from(participant).where(inArray(participant.contactPointId, pointIds)) : []),
    ...(await tx.select({ id: dispatch.id }).from(dispatch).where(inArray(dispatch.personId, personIds))),
    ...(await tx.select({ id: enrollment.id }).from(enrollment).where(inArray(enrollment.personId, personIds))),
  ];
  return new Traces(
    new Set([...personIds, ...pointIds, ...rows.map((r) => r.id)].map((id) => id.toLowerCase())),
    points,
    people.map((p) => p.name).filter((n): n is string => n !== null),
  );
}

/**
 * Removes the person from every approval ticket of the workspace and closes the waiting ones that can no
 * longer run as approved. Repeating it changes nothing. Returns how many tickets it changed and closed.
 */
export async function eraseFromApprovals(tx: Tx, personIds: string[]): Promise<{ cleaned: number; closed: number }> {
  const t = await tracesOf(tx, personIds);
  const a = schema.approval;
  const text = sql`lower(concat_ws(' ', ${a.input}::text, ${a.preview}::text, ${a.result}::text))`;
  const found: (SQL | undefined)[] = [
    eq(a.actionId, CSV_IMPORT),
    sql`exists (select 1 from unnest(${sql.param(t.search)}::text[]) as s(v) where position(s.v in ${text}) > 0)`,
    t.phoneSearch.length
      ? sql`exists (select 1 from unnest(${sql.param(t.phoneSearch)}::text[]) as s(v) where position(s.v in regexp_replace(${text}, '[^0-9]', '', 'g')) > 0)`
      : undefined,
  ];
  const ids = await tx.select({ id: a.id }).from(a).where(or(...found)).orderBy(asc(a.id));
  const out = { cleaned: 0, closed: 0 };
  for (const { id } of ids) {
    // Locked, so a decision on it either ran before or finds it closed.
    const [row] = await tx
      .select({ id: a.id, status: a.status, actionId: a.actionId, input: a.input, bindingHash: a.bindingHash, preview: a.preview, result: a.result })
      .from(a)
      .where(eq(a.id, id))
      .for('update');
    const change = row ? cleaned(t, row) : null;
    if (!row || !change) continue;
    const differs = (Object.keys(change) as (keyof Change)[]).filter((k) => canonicalJson(change[k]) !== canonicalJson(row[k]));
    if (differs.length === 0) continue;
    await tx.update(a).set(Object.fromEntries(differs.map((k) => [k, change[k]]))).where(eq(a.id, id));
    out.cleaned++;
    if (change.status === 'void') out.closed++;
  }
  return out;
}
