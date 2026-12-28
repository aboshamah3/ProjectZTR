// `import.*` core actions: CSV preview, start (with source-rights attestation), progress.
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionDef } from '@ztr/sdk';
import { schema } from '@ztr/db';
import { QUEUES } from '../jobs/queues.js';
import { MAX_CSV_BASE64, MAX_CSV_BYTES, sniffCsv, type CsvSniff } from '../import/csv.js';
import { PersonFieldSchema, suggestMapping } from '../import/mapping.js';
import type { CsvSourceRaw, ImportErrors } from '../import/run.js';
import { isHumanSession, registerDirectCallRule } from '../registry/approval.js';

const ContentBase64 = z.string().min(1).max(MAX_CSV_BASE64);
const Mapping = z.record(z.string().max(500), PersonFieldSchema.nullable());

export const ImportPreviewInput = z.object({ contentBase64: ContentBase64 });
export const ImportPreviewOutput = z.object({
  delimiter: z.enum([',', ';', '\t']),
  hasHeader: z.boolean(),
  columns: z.array(z.string()),
  sample: z.array(z.array(z.string())),
  mapping: z.record(z.string(), PersonFieldSchema.nullable()),
});

export const ImportAttestationInput = z.object({
  rights: z.literal('user_attested'),
  statement: z.string().trim().min(1).max(2000),
  lawfulBasis: z.enum(['consent', 'legitimate_interest']),
});

export const ImportStartInput = z.object({
  contentBase64: ContentBase64,
  mapping: Mapping,
  attestation: ImportAttestationInput,
  motion: z.enum(['b2b_prospecting', 'opt_in']),
});
export const ImportStartOutput = z.object({ importJobId: z.string() });

export const ImportGetInput = z.object({ importJobId: z.string() });
export const ImportGetOutput = z.object({
  importJobId: z.string(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
  total: z.number(),
  created: z.number(),
  updated: z.number(),
  skipped: z.number(),
  errorCount: z.number(),
  errors: z.array(z.object({ line: z.number(), message: z.string() })),
  suppressedCount: z.number(),
  suppressed: z.array(z.object({ line: z.number(), personId: z.string() })),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decode(contentBase64: string): Buffer {
  if (!/^[A-Za-z0-9+/\s]*={0,2}\s*$/.test(contentBase64)) {
    throw new ZtrError('invalid_input', 'contentBase64 is not base64', { fields: ['contentBase64'] });
  }
  const buf = Buffer.from(contentBase64, 'base64');
  if (buf.length === 0) throw new ZtrError('invalid_input', 'the file is empty', { fields: ['contentBase64'] });
  if (buf.length > MAX_CSV_BYTES) {
    throw new ZtrError('invalid_input', `the file is larger than ${MAX_CSV_BYTES / 1024 / 1024} MB`, { fields: ['contentBase64'] });
  }
  return buf;
}

/** The file of a start and how it reads; refuses what could never be imported. */
function readStart(input: z.output<typeof ImportStartInput>): { buf: Buffer; sniff: CsvSniff } {
  const buf = decode(input.contentBase64);
  const sniff = sniffCsv(buf);
  const unknown = Object.keys(input.mapping).filter((c) => !sniff.columns.includes(c));
  if (unknown.length > 0) {
    throw new ZtrError('invalid_input', 'mapping names columns the file does not have', { fields: unknown.map((c) => `mapping.${c}`) });
  }
  const mapped = Object.values(input.mapping);
  if (!mapped.includes('email') && !mapped.includes('phone')) {
    throw new ZtrError('invalid_input', 'map at least one column to email or phone', { fields: ['mapping'] });
  }
  return { buf, sniff };
}

/** `import.csv.preview`, `import.csv.start`, `import.get`. */
export function importActions(): ActionDef<any, any>[] {
  const preview = defineAction({
    id: 'import.csv.preview',
    version: 1,
    title: 'Preview CSV import',
    description:
      'Detects the delimiter and header row of a CSV file (base64, at most 20 MB) and suggests a person field per column. Writes nothing.',
    input: ImportPreviewInput,
    output: ImportPreviewOutput,
    effects: ['read'],
    permissions: ['import:run'],
    idempotent: true,
    async handler(_ctx, input) {
      const s = sniffCsv(decode(input.contentBase64));
      return { ...s, mapping: suggestMapping(s.columns, s.hasHeader ? [] : s.sample) };
    },
  });

  const start = defineAction({
    id: 'import.csv.start',
    version: 1,
    title: 'Start CSV import',
    description:
      'Starts a background import of a CSV file (base64, at most 20 MB) with a column→field mapping. Requires a source-rights attestation (statement, lawful basis): each new email gets a permission grant on that basis; suppressed addresses are imported but never granted. With the lawful basis consent, an import started by an assistant or a key waits for a person to approve it (approval_required) in every approval mode. Returns the import job id for import.get.',
    input: ImportStartInput,
    output: ImportStartOutput,
    effects: ['write'],
    permissions: ['import:run'],
    idempotent: true,
    async handler(ctx, input) {
      const { buf, sniff: s } = readStart(input);
      const mapping = Object.fromEntries(s.columns.map((c) => [c, input.mapping[c] ?? null]));
      const raw: CsvSourceRaw = {
        kind: 'csv_import',
        contentBase64: buf.toString('base64'),
        sha256: createHash('sha256').update(buf).digest('hex'),
        bytes: buf.length,
        delimiter: s.delimiter,
        hasHeader: s.hasHeader,
        columns: s.columns,
        mapping,
        attestation: input.attestation,
        motion: input.motion,
      };
      const [src] = await ctx.tx
        .insert(schema.sourceRecord)
        .values({ workspaceId: ctx.workspaceId, source: 'csv', raw, rights: 'user_attested', attestedBy: ctx.principal.id })
        .returning({ id: schema.sourceRecord.id });
      const [job] = await ctx.tx
        .insert(schema.importJob)
        .values({ workspaceId: ctx.workspaceId, status: 'queued', sourceRecordId: src!.id })
        .returning({ id: schema.importJob.id });
      await ctx.enqueue(QUEUES.importRun, { workspaceId: ctx.workspaceId, importJobId: job!.id });
      await ctx.emit('import.started', { importJobId: job!.id, sourceRecordId: src!.id, bytes: buf.length });
      return { importJobId: job!.id };
    },
  });

  // A consent import puts consent on record for every new address in the file, so
  // anyone but a person in the web app or the local CLI asks first, in every approval mode, as for
  // `permission.record`. Any other basis keeps the usual rules. What could never run is refused here,
  // before anyone is asked.
  registerDirectCallRule(start, async (_tx, raw, principal) => {
    const input = raw as z.output<typeof ImportStartInput>;
    if (input.attestation.lawfulBasis !== 'consent' || isHumanSession(principal)) return null;
    readStart(input);
    return 'ask';
  });

  const get = defineAction({
    id: 'import.get',
    version: 1,
    title: 'Get import',
    description:
      'Progress of an import job: status, counts (total, created, updated, skipped), the first 100 row errors with their line numbers, and rows whose address is suppressed.',
    input: ImportGetInput,
    output: ImportGetOutput,
    effects: ['read'],
    permissions: ['import:run'],
    idempotent: true,
    async handler(ctx, input) {
      const notFound = () => new ZtrError('not_found', `import job "${input.importJobId}" not found`);
      if (!UUID.test(input.importJobId)) throw notFound();
      const t = schema.importJob;
      const [row] = await ctx.tx.select().from(t).where(eq(t.id, input.importJobId)).limit(1);
      if (!row) throw notFound();
      const e = (row.errors ?? null) as Partial<ImportErrors> | null;
      return {
        importJobId: row.id,
        status: row.status,
        total: row.total,
        created: row.created,
        updated: row.updated,
        skipped: row.skipped,
        errorCount: e?.errorCount ?? 0,
        errors: (e?.rows ?? []).slice(0, 100),
        suppressedCount: e?.suppressedCount ?? 0,
        suppressed: (e?.suppressed ?? []).slice(0, 100),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    },
  });

  return [preview, start, get];
}
