// DNS checks for a mailbox's domain (MX, SPF, DMARC) with an injectable resolver.
import dns from 'node:dns/promises';

export interface DnsResolver {
  resolveMx(domain: string): Promise<{ exchange: string; priority: number }[]>;
  resolveTxt(domain: string): Promise<string[][]>;
}

export interface DnsReport {
  mx: boolean;
  spf: 'pass' | 'missing' | 'invalid';
  dmarc: 'pass' | 'missing' | 'invalid';
  issues: string[];
}

const NO_ANSWER = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN', 'NOTFOUND']);

async function lookup<T>(fn: () => Promise<T[]>): Promise<T[]> {
  try {
    return await fn();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code && NO_ANSWER.has(code)) return [];
    throw err;
  }
}

async function txtRecords(r: DnsResolver, name: string): Promise<string[]> {
  const rows = await lookup(() => r.resolveTxt(name));
  return rows.map((chunks) => chunks.join(''));
}

/** Resolves MX, SPF (`v=spf1` TXT on the domain) and DMARC (`v=DMARC1` TXT on `_dmarc.`). */
export async function checkDomainDns(domain: string, resolver: DnsResolver = dns): Promise<DnsReport> {
  const d = domain.trim().toLowerCase().replace(/\.$/, '');

  const mxRows = await lookup(() => resolver.resolveMx(d));
  const mx = mxRows.length > 0;

  const spfRows = (await txtRecords(resolver, d)).filter((t) => /^v=spf1(\s|$)/i.test(t.trim()));
  let spf: DnsReport['spf'];
  if (spfRows.length === 0) {
    spf = 'missing';
  } else if (spfRows.length > 1) {
    spf = 'invalid';
  } else {
    spf = 'pass';
  }

  const dmarcRows = (await txtRecords(resolver, `_dmarc.${d}`)).filter((t) => /^v=DMARC1\b/i.test(t.trim()));
  let dmarc: DnsReport['dmarc'];
  if (dmarcRows.length === 0) {
    dmarc = 'missing';
  } else if (dmarcRows.length > 1 || !/;\s*p=(none|quarantine|reject)\b/i.test(dmarcRows[0]!)) {
    dmarc = 'invalid';
  } else {
    dmarc = 'pass';
  }
  const found = { mx, spf, dmarc };
  return { ...found, issues: dnsProblems(d, found).map((p) => p.plain) };
}

export interface DnsProblem {
  record: 'mx' | 'spf' | 'dmarc';
  /** Whether the mailbox may not send until this is fixed (`dnsBlocksSending`). */
  blocks: boolean;
  /** What is wrong, in one sentence for a person who has never seen a DNS record. */
  plain: string;
}

/**
 * One plain sentence per problem, in the order to fix them. The mailbox page in the web app picks its
 * fix by the words "no MX record", "no SPF record", "SPF records;", "no DMARC record" and "invalid DMARC".
 */
export function dnsProblems(domain: string, r: Pick<DnsReport, 'mx' | 'spf' | 'dmarc'>): DnsProblem[] {
  const out: DnsProblem[] = [];
  const add = (record: DnsProblem['record'], blocks: boolean, plain: string) => out.push({ record, blocks, plain });
  if (!r.mx) add('mx', true, `${domain} has no MX record, the setting that says where its mail goes, so replies to you would get lost.`);
  if (r.spf === 'missing') {
    add('spf', true, `${domain} has no SPF record, the setting that says who may send its mail, so your messages would likely be refused or land in spam.`);
  }
  if (r.spf === 'invalid') add('spf', false, `${domain} has two or more SPF records; only one is allowed, so your messages may land in spam.`);
  if (r.dmarc === 'missing') {
    add('dmarc', false, `${domain} has no DMARC record, a setting that helps your messages reach the inbox; you can send without it and add it later.`);
  }
  if (r.dmarc === 'invalid') {
    add('dmarc', false, `${domain} has an invalid DMARC record, so other mail servers ignore it; you can still send, but fix it soon.`);
  }
  return out;
}

/** A mailbox may send only when its domain has an MX record and an SPF record. */
export const dnsBlocksSending = (r: Pick<DnsReport, 'mx' | 'spf'>): boolean => !r.mx || r.spf === 'missing';
