// What an import of a file would read, without importing it: the ticket for a consent import shows it, so
// the person who decides knows how many addresses the yes covers.
import { setImmediate as nextTurn } from 'node:timers/promises';
import { csvRecordPieces, sniffCsv } from './csv.js';
import type { PersonField } from './mapping.js';
import { prepareRow } from './run.js';

export interface CsvImportCount {
  /** Records read, as the import's `total`. */
  rows: number;
  /** Different email addresses in the rows the import does not skip: the most grants it can record. */
  addresses: number;
  /** False when the file breaks off (an unclosed quote): the import still saves rows it read before that. */
  complete: boolean;
}

/** How long counting may hold the server before other work gets a turn. */
const TURN_MS = 20;
/** A row with more text than this in its email cells is read in parts. */
const LONG_CELLS = 64 * 1024;
const SEPARATOR = /[;,\s]/g;

/** Counts with the import's own reader and row rules. Throws when not even the first rows can be read. */
export async function countCsvImport(file: Buffer, mapping: Record<string, PersonField | null>): Promise<CsvImportCount> {
  const sniff = sniffCsv(file);
  const { columns } = sniff;
  const emailColumns = columns.flatMap((c, i) => (mapping[c] === 'email' ? [i] : []));
  const found = new Set<string>();
  let rows = 0;
  let turn = performance.now();
  const pause = async () => {
    if (performance.now() - turn < TURN_MS) return;
    await nextTurn();
    turn = performance.now();
  };

  /** The addresses of a row too long to read in one go, or none when the import would skip the row. */
  const longRow = async (cells: string[]): Promise<string[]> => {
    const rest = cells.map((c, i) => (emailColumns.includes(i) ? '' : c));
    const emails: string[] = [];
    for (const i of emailColumns) {
      const text = cells[i] ?? '';
      for (let at = 0; at < text.length; ) {
        SEPARATOR.lastIndex = at + LONG_CELLS;
        const end = SEPARATOR.exec(text)?.index ?? text.length;
        const part = text.slice(at, end);
        at = end;
        if (!/[^;,\s]/.test(part)) continue;
        const p = prepareRow(rest.with(i, part), columns, mapping);
        if (!p.ok) return [];
        for (const e of p.emails) emails.push(e);
        await pause();
      }
    }
    return emails;
  };

  try {
    for await (const records of csvRecordPieces(file, sniff)) {
      turn = performance.now();
      for (const cells of records) {
        rows++;
        if (emailColumns.reduce((n, i) => n + (cells[i]?.length ?? 0), 0) > LONG_CELLS) {
          const emails = await longRow(cells);
          for (let i = 0; i < emails.length; i++) {
            found.add(emails[i]!);
            if (i % 1000 === 0) await pause();
          }
        } else {
          const p = prepareRow(cells, columns, mapping);
          if (p.ok) for (const e of p.emails) found.add(e);
        }
        await pause();
      }
    }
  } catch {
    return { rows, addresses: found.size, complete: false };
  }
  return { rows, addresses: found.size, complete: true };
}
