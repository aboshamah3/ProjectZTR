// CSV sniffing (delimiter, header row) and streaming record parsing for imports.
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { parse } from 'csv-parse';
import { parse as parseSync } from 'csv-parse/sync';
import { looksLikeHeader } from './mapping.js';

export type Delimiter = ',' | ';' | '\t';
const DELIMITERS: readonly Delimiter[] = [',', ';', '\t'];

export interface CsvSniff {
  delimiter: Delimiter;
  hasHeader: boolean;
  columns: string[];
  sample: string[][];
}

/** Bytes inspected by `sniffCsv`; enough for a header and a few dozen rows. */
const SNIFF_BYTES = 64 * 1024;
const SAMPLE_ROWS = 10;

const BOM = '﻿';

function stripBom(s: string): string {
  return s.startsWith(BOM) ? s.slice(1) : s;
}

/**
 * Per-record counts of each candidate delimiter outside double quotes, for the first records.
 * Quoted newlines stay inside their record. The last record is dropped when the text was cut.
 */
function delimiterCounts(text: string, truncated: boolean, maxRecords = 50): Record<Delimiter, number[]> {
  const counts: Record<Delimiter, number[]> = { ',': [], ';': [], '\t': [] };
  let cur: Record<Delimiter, number> = { ',': 0, ';': 0, '\t': 0 };
  let inQuotes = false;
  let records = 0;
  let nonEmpty = false;
  const flush = () => {
    if (nonEmpty) {
      for (const d of DELIMITERS) counts[d].push(cur[d]);
      records++;
    }
    cur = { ',': 0, ';': 0, '\t': 0 };
    nonEmpty = false;
  };
  for (let i = 0; i < text.length && records < maxRecords; i++) {
    const c = text[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') i++;
        else inQuotes = false;
      }
      continue;
    }
    if (c === '"') {
      inQuotes = true;
      nonEmpty = true;
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      flush();
    } else {
      if (c === ',' || c === ';' || c === '\t') cur[c]++;
      nonEmpty = true;
    }
  }
  if (!truncated && records < maxRecords) flush();
  return counts;
}

/** Picks the candidate that splits the most records into the same number (> 0) of fields. */
function chooseDelimiter(counts: Record<Delimiter, number[]>): Delimiter {
  let best: Delimiter = ',';
  let bestScore = -1;
  for (const d of DELIMITERS) {
    const lines = counts[d];
    if (lines.length === 0) continue;
    const freq = new Map<number, number>();
    for (const n of lines) if (n > 0) freq.set(n, (freq.get(n) ?? 0) + 1);
    let modeN = 0;
    let modeCount = 0;
    for (const [n, c] of freq) {
      if (c > modeCount || (c === modeCount && n > modeN)) {
        modeN = n;
        modeCount = c;
      }
    }
    if (modeCount === 0) continue;
    // Consistency first (share of records with the modal count), then field count.
    const score = (modeCount / lines.length) * 1000 + Math.min(modeN, 999);
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

const EMAIL_LIKE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NUMBER_LIKE = /^[+()\d][\d\s().+-]{5,}$/;

/** A cell that is data, never a column title: an address, a phone number, a plain number. */
function isDataCell(v: string): boolean {
  const s = v.trim();
  return EMAIL_LIKE.test(s) || NUMBER_LIKE.test(s) || /^\d+([.,]\d+)?$/.test(s);
}

/**
 * Header detection: the first record is a header when its cells name known fields, or when it
 * holds no data-like cell while a later record holds one, or when its cells are all distinct
 * non-empty labels and the file has a single record.
 */
function detectHeader(records: string[][]): boolean {
  const first = records[0];
  if (!first || first.length === 0) return false;
  if (first.some(isDataCell)) return false;
  if (first.some((c) => looksLikeHeader(c))) return true;
  const rest = records.slice(1);
  if (rest.length === 0) return first.every((c) => c.trim() !== '');
  const restHasData = rest.some((r) => r.some(isDataCell));
  if (restHasData) return true;
  // No data-like cells anywhere: a header is distinct, non-empty labels.
  const labels = first.map((c) => c.trim().toLowerCase());
  return labels.every((l) => l !== '') && new Set(labels).size === labels.length;
}

/** Column names for a file: the header cells (deduplicated), else `Column 1`, `Column 2`, … */
function columnNames(first: string[] | undefined, hasHeader: boolean, width: number): string[] {
  const out: string[] = [];
  const seen = new Map<string, number>();
  for (let i = 0; i < width; i++) {
    let name = hasHeader ? (first?.[i] ?? '').trim() : '';
    if (name === '') name = `Column ${i + 1}`;
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    out.push(n === 0 ? name : `${name} (${n + 1})`);
  }
  return out;
}

/** Detects the delimiter and header row from the start of `buf` and returns a sample. */
export function sniffCsv(buf: Buffer): CsvSniff {
  const truncated = buf.length > SNIFF_BYTES;
  let text = stripBom(buf.subarray(0, SNIFF_BYTES).toString('utf8'));
  if (truncated) {
    // Drop a possibly split last line (and a split multi-byte character with it).
    const cut = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r'));
    if (cut > 0) text = text.slice(0, cut + 1);
  }
  const delimiter = chooseDelimiter(delimiterCounts(text, truncated));
  let records: string[][] = [];
  try {
    records = parseSync(text, {
      delimiter,
      relax_column_count: true,
      relax_quotes: true,
      skip_empty_lines: true,
    }) as string[][];
  } catch {
    // A truncated quoted field at the cut: retry on whole lines before it.
    records = parseSync(text.slice(0, Math.max(0, text.lastIndexOf('\n', text.length - 2) + 1)), {
      delimiter,
      relax_column_count: true,
      relax_quotes: true,
      skip_empty_lines: true,
    }) as string[][];
  }
  const head = records.slice(0, SAMPLE_ROWS + 1);
  const hasHeader = detectHeader(head);
  const width = head.reduce((m, r) => Math.max(m, r.length), 0);
  const columns = columnNames(head[0], hasHeader, width);
  const sample = (hasHeader ? head.slice(1) : head).slice(0, SAMPLE_ROWS);
  return { delimiter, hasHeader, columns, sample };
}

export interface CsvRow {
  /** 1-based line on which the record starts in the file. */
  line: number;
  cells: string[];
}

/** Newlines inside `raw`, not counting the record terminator or skipped blank lines before it. */
function innerNewlines(raw: string): number {
  let s = raw.replace(/^[\r\n]+/, '');
  s = s.replace(/\r?\n$|\r$/, '');
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\n') n++;
    else if (c === '\r' && s[i + 1] !== '\n') n++;
  }
  return n;
}

/** How an import reads records: `streamCsv` and `csvRecordPieces` must never differ. */
const READ_OPTIONS = { bom: true, relax_column_count: true, relax_quotes: true, skip_empty_lines: true } as const;

/**
 * Streams the data records of `buf` with `csv-parse` (BOM removed, blank lines skipped, the
 * header record skipped when `hasHeader`). Each row carries the line it starts on.
 */
export async function* streamCsv(
  buf: Buffer,
  opts: { delimiter: Delimiter; hasHeader: boolean },
): AsyncGenerator<CsvRow> {
  const parser = Readable.from([buf]).pipe(
    parse({
      ...READ_OPTIONS,
      delimiter: opts.delimiter,
      info: true,
      raw: true,
    }),
  );
  let first = true;
  for await (const item of parser as AsyncIterable<{ record: string[]; raw: string; info: { lines: number } }>) {
    if (first) {
      first = false;
      if (opts.hasHeader) continue;
    }
    yield { line: item.info.lines - innerNewlines(item.raw), cells: item.record };
  }
}

/** Bytes `csvRecordPieces` reads before it lets other work run. */
const PIECE_BYTES = 64 * 1024;

/**
 * The records `streamCsv` yields for `buf`, in groups, for reading a file while a page waits: other work runs
 * between two groups. Throws as `streamCsv` does, but only after it gave every record before the break.
 */
export async function* csvRecordPieces(buf: Buffer, opts: { delimiter: Delimiter; hasHeader: boolean }): AsyncGenerator<string[][]> {
  let records: string[][] = [];
  let skip = opts.hasHeader;
  // Records are taken while they are parsed: a stream that fails drops the ones still in its buffer.
  const parser = parse({
    ...READ_OPTIONS,
    delimiter: opts.delimiter,
    on_record: (record: string[]) => {
      if (skip) skip = false;
      else records.push(record);
      return null;
    },
  });
  const ended = finished(parser.resume()).then(
    () => null,
    (err: unknown) => err ?? new Error('unreadable'),
  );
  for (let at = 0; at < buf.length && !parser.destroyed; at += PIECE_BYTES) {
    await nextTurn();
    parser.write(buf.subarray(at, at + PIECE_BYTES));
    yield records;
    records = [];
  }
  parser.end();
  const failure = await ended;
  yield records;
  if (failure) throw failure;
}

/** Decoded size cap of an import file. */
export const MAX_CSV_BYTES = 20 * 1024 * 1024;
/** Longest base64 text that can decode to `MAX_CSV_BYTES`. */
export const MAX_CSV_BASE64 = Math.ceil(MAX_CSV_BYTES / 3) * 4;
