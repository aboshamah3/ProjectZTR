// Is there a newer release of ZTR? Core asks the project's public release list on GitHub, about once a
// day. The request says nothing about this installation: no version, id, address or cookie.
import { join } from 'node:path';
import { z } from 'zod';
import { fetchBytes } from '../tools/fetch.js';
import { compareVersions } from '../tools/registry-index.js';
import { readJson, writeJson } from './files.js';
import type { UpdateRuntime } from './runtime.js';

/** The one name the request gives. GitHub refuses requests without one. */
export const PROGRAM_NAME = 'ProjectZTR';
const MAX_LIST_BYTES = 3 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
export const NOTES_MAX = 2_000;

const NUMBER = '(?:0|[1-9]\\d{0,5})';
/** `1.2.3` and nothing else: no `v`, no preview, no leading zeros. */
export const VERSION = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}$`);
export const Version = z.string().max(20).regex(VERSION, 'a version like 1.2.3');

const Release = z.object({ version: Version, notes: z.string().max(NOTES_MAX), publishedAt: z.iso.datetime().nullable() });
export type Release = z.infer<typeof Release>;

/** `<data>/release.json`: what the last check found, for one account. */
const Checked = z.object({
  account: z.string(),
  checkedAt: z.iso.datetime(),
  failed: z.boolean(),
  newest: Release.nullable(),
});
export type Checked = z.infer<typeof Checked>;
const checkedPath = (rt: UpdateRuntime): string => join(rt.dataDir, 'release.json');

export function releaseListUrl(account: string): string {
  return `https://api.github.com/repos/${account}/ProjectZTR/releases?per_page=20`;
}

/** Release notes as short plain text. They come from outside: no markup, no invisible or control characters. */
export function plainNotes(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  // Cut first, so the patterns below only ever see a small text.
  const text = raw
    .slice(0, NOTES_MAX * 4)
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\u2028\u2029]/g, ' ')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<\/?[a-zA-Z][^<>]*>/g, '')
    .replace(/!\[[^\][]*\]\([^()\s]*\)/g, '')
    .replace(/\[([^\][]*)\]\([^()\s]*\)/g, '$1')
    .replace(/^#{1,6} +/gm, '')
    .replace(/\*\*|`+/g, '')
    .replace(/[^\P{C}\n]/gu, '')
    .replace(/ +$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length <= NOTES_MAX) return text;
  // Never half a surrogate pair at the cut.
  return `${text.slice(0, NOTES_MAX - 1).replace(/[\ud800-\udbff]$/, '').trimEnd()}…`;
}

/** The newest finished release in GitHub's answer (tags `v1.2.3`), or null. Throws when it is not a list. */
export function newestRelease(body: unknown): Release | null {
  let newest: Release | null = null;
  for (const entry of z.array(z.unknown()).parse(body)) {
    const r = (entry ?? {}) as Record<string, unknown>;
    // Only an explicit `false` counts, so an answer that leaves the field out offers nothing.
    if (r.draft !== false || r.prerelease !== false || typeof r.tag_name !== 'string' || !r.tag_name.startsWith('v')) continue;
    const version = r.tag_name.slice(1);
    if (!Version.safeParse(version).success || (newest && compareVersions(version, newest.version) <= 0)) continue;
    const at = z.iso.datetime().safeParse(r.published_at);
    newest = { version, notes: plainNotes(r.body), publishedAt: at.success ? at.data : null };
  }
  return newest;
}

/** What the last check found; null before the first one and after a change of account. */
export async function lastCheck(rt: UpdateRuntime): Promise<Checked | null> {
  const c = await readJson(checkedPath(rt), Checked);
  return c && c.account === rt.account ? c : null;
}

/**
 * Asks once and keeps the answer. Without an account there is no request. A failure is kept as such
 * beside what was found before; it never throws, and the next daily check tries again.
 */
export async function checkForRelease(rt: UpdateRuntime, now: Date): Promise<void> {
  const { account } = rt;
  if (account === null) return;
  let result: Pick<Checked, 'failed' | 'newest'>;
  try {
    const bytes = await fetchBytes(releaseListUrl(account), { timeoutMs: TIMEOUT_MS, ...rt.fetch, maxBytes: MAX_LIST_BYTES, userAgent: PROGRAM_NAME });
    result = { failed: false, newest: newestRelease(JSON.parse(bytes.toString('utf8'))) };
  } catch {
    result = { failed: true, newest: (await lastCheck(rt))?.newest ?? null };
  }
  await writeJson(checkedPath(rt), { account, checkedAt: now.toISOString(), ...result } satisfies Checked, { makeDir: true }).catch(() =>
    console.error('[updates] the result of the check for a new version could not be saved in ZTR_DATA_DIR'),
  );
}
