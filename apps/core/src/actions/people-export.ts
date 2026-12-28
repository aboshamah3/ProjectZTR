// `people.export`: the people a search or a selection names, as one CSV (Contacts → Export CSV,
// and `contacts export` over MCP). Reads through the same query as `people.list`, so the filters
// and access rules are the same; bounded at PEOPLE_EXPORT_MAX rows.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { defineAction, type ActionDef, type Stage } from '@ztr/sdk';
import type { Tx } from '@ztr/db';
import { emitEvent } from '../registry/events.js';
import { doNotContactReasons } from '../people/next-action.js';
import { PersonListInput, listPeople } from './people.js';

/** The most people one export holds; past it the CSV stops and `truncated` is true. */
export const PEOPLE_EXPORT_MAX = 5000;
/** Rows read per query while building the export. */
const DEFAULT_CHUNK = 200;

export const PeopleExportInput = PersonListInput.omit({ cursor: true, limit: true, personIds: true }).extend({
  /** Only these people (a selection); the other filters still apply. At most PEOPLE_EXPORT_MAX. */
  personIds: z.array(z.uuid()).min(1).max(PEOPLE_EXPORT_MAX).optional(),
});
export const PeopleExportOutput = z.object({
  /** RFC 4180 CSV (CRLF line ends, header row first), UTF-8, no byte-order mark. */
  csv: z.string(),
  /** A suggested file name. */
  filename: z.string(),
  /** People in the CSV (header excluded). */
  rows: z.number().int(),
  /** True when more people matched than the CSV holds (`maxRows`). */
  truncated: z.boolean(),
  maxRows: z.number().int(),
  columns: z.array(z.string()),
});

export const PEOPLE_EXPORT_COLUMNS = [
  'Name',
  'Email',
  'Email status',
  'Phone',
  'Company',
  'Title',
  'Stage',
  'Last activity',
  'Added',
  'Do not contact',
  'Do not contact reason',
  'Relationship',
  'Contact ID',
] as const;

const STAGE_WORDS: Record<Stage, string> = {
  found: 'Found',
  ready: 'Ready',
  in_outreach: 'In outreach',
  replied: 'Replied',
  booked: 'Booked',
  won: 'Won',
};
const RELATIONSHIP_WORDS = { business_contact: 'Business contact', knows_me: 'Knows me' } as const;
const EMAIL_STATUS_WORDS: Record<string, string> = { valid: 'Valid', risky: 'Risky', invalid: 'Invalid', unknown: 'Not checked', none: '' };

/**
 * One CSV cell. A value a spreadsheet would run as a formula (it starts with `=`, `+`, `-`, `@`,
 * a tab or a carriage return) gets a leading `'`; a value holding a comma, quote or line break is
 * quoted, with its quotes doubled.
 */
export function csvCell(value: string | null | undefined): string {
  let v = value ?? '';
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** A whole phone number: an optional `+`, then digits, spaces, dots, hyphens and parentheses (starting with a digit or `(`). */
const PLAIN_PHONE = /^\+?[0-9(][0-9 .\-()]*$/;

/** A Phone cell: a plain phone number is written as is (a spreadsheet reads it as text, not a formula); anything else is guarded like every other cell. */
export function csvPhoneCell(value: string | null | undefined): string {
  return value !== null && value !== undefined && PLAIN_PHONE.test(value) ? value : csvCell(value);
}

export const csvLine = (cells: readonly (string | null | undefined)[]): string => cells.map(csvCell).join(',');

const PHONE_COLUMN = PEOPLE_EXPORT_COLUMNS.indexOf('Phone');
/** One person's row: every cell guarded, except a plain phone number in the Phone column. */
const personLine = (cells: readonly (string | null | undefined)[]): string =>
  cells.map((c, i) => (i === PHONE_COLUMN ? csvPhoneCell(c) : csvCell(c))).join(',');

const iso = (d: Date | string | null | undefined): string => {
  if (d === null || d === undefined) return '';
  const t = d instanceof Date ? d : new Date(d);
  return Number.isNaN(t.getTime()) ? '' : t.toISOString();
};

type Extra = { title: string | null; relationship: keyof typeof RELATIONSHIP_WORDS | null };

/** Job title (current primary affiliation) and relationship of each person; the phone comes with the `people.list` row. */
async function extras(tx: Tx, ids: string[]): Promise<Map<string, Extra>> {
  const out = new Map<string, Extra>();
  if (ids.length === 0) return out;
  const res = await tx.execute<{ id: string } & Extra>(sql`
    select p.id, p.relationship,
      (select a.title from affiliation a where a.person_id = p.id and a.ended_at is null
        order by a.is_primary desc, a.created_at, a.id limit 1) as title
    from person p where p.id = any(${`{${ids.join(',')}}`}::uuid[])
  `);
  for (const r of res.rows) out.set(r.id, { title: r.title, relationship: r.relationship });
  return out;
}

export interface PeopleExportOpts {
  /** Rows per query (tests make it small to cross pages). */
  chunk?: number;
  /** The cap (tests make it small). */
  max?: number;
}

export function peopleExportActions(opts: PeopleExportOpts = {}): ActionDef<any, any>[] {
  const CHUNK = opts.chunk ?? DEFAULT_CHUNK;
  const MAX = opts.max ?? PEOPLE_EXPORT_MAX;
  const exportAction = defineAction({
    id: 'people.export',
    version: 1,
    title: 'Export people as CSV',
    description: `Returns a CSV of the people that match: either personIds (a selection) or the same filters as people.list (q, stage, listId, sourceRun, emailStatus, minScore), or both. Every matching person across all pages, newest first, up to ${PEOPLE_EXPORT_MAX}; past that truncated is true. Columns: ${PEOPLE_EXPORT_COLUMNS.join(', ')}. "Do not contact" is yes when the person is suppressed or withdrew consent, with the reason. Cells a spreadsheet would read as a formula are prefixed with a quote (a plain phone number in the Phone column is not).`,
    input: PeopleExportInput,
    output: PeopleExportOutput,
    effects: ['read', 'discloses_pii'],
    permissions: ['people:read', 'export:run'],
    idempotent: true,
    async handler(ctx, input) {
      const { personIds, ...filter } = input;
      // A selection is read in slices people.list accepts; a filter is paged with its cursor.
      const slices: (string[] | undefined)[] = [];
      if (personIds) for (let i = 0; i < personIds.length; i += CHUNK) slices.push(personIds.slice(i, i + CHUNK));
      else slices.push(undefined);

      const lines = [csvLine(PEOPLE_EXPORT_COLUMNS)];
      let rows = 0;
      let truncated = false;
      outer: for (const slice of slices) {
        let cursor: string | undefined;
        for (;;) {
          const page = await listPeople(ctx.tx, {
            ...filter,
            ...(slice ? { personIds: slice } : {}),
            ...(cursor ? { cursor } : {}),
            limit: CHUNK,
          });
          const room = MAX - rows;
          const people = page.people.slice(0, room);
          if (people.length < page.people.length || (people.length === room && page.nextCursor !== null)) truncated = true;
          const ids = people.map((p) => p.id);
          const [more, dnc] = await Promise.all([extras(ctx.tx, ids), doNotContactReasons(ctx.tx, ctx.workspaceId, ids)]);
          for (const p of people) {
            const x = more.get(p.id);
            const reason = dnc.get(p.id) ?? null;
            lines.push(
              personLine([
                p.displayName,
                p.primaryEmail,
                EMAIL_STATUS_WORDS[p.emailStatus] ?? '',
                p.primaryPhone ?? null,
                p.company,
                x?.title ?? null,
                STAGE_WORDS[p.stage as Stage] ?? p.stage,
                iso(p.lastActivityAt),
                iso(p.createdAt),
                reason === null ? 'No' : 'Yes',
                reason,
                x?.relationship ? RELATIONSHIP_WORDS[x.relationship] : '',
                p.id,
              ]),
            );
          }
          rows += people.length;
          if (truncated) break outer;
          if (page.nextCursor === null) break;
          cursor = page.nextCursor;
        }
        if (rows >= MAX && slice !== slices.at(-1)) {
          truncated = true;
          break;
        }
      }

      await emitEvent(ctx.tx, ctx.workspaceId, {
        type: 'people.exported',
        actor: ctx.principal.id,
        payload: { rows, truncated, selection: personIds ? 'people' : 'filter' },
      });
      const day = ctx.now().toISOString().slice(0, 10);
      return {
        csv: `${lines.join('\r\n')}\r\n`,
        filename: `contacts-${day}.csv`,
        rows,
        truncated,
        maxRows: MAX,
        columns: [...PEOPLE_EXPORT_COLUMNS],
      };
    },
  });
  return [exportAction];
}
