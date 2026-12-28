// The guide: eight short topics in everyday words, one file each beside this one. The MCP tool
// `guide` (mcp/tools-guide.ts) hands them out. The core build copies the files to `dist/guide/`; the
// `src/guide/` fallback serves a dist built before that copy existed. The words of the steps are in steps.ts.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ZtrError } from '@ztr/sdk';

export const GUIDE_TOPICS = ['start', 'words', 'who_to_contact', 'first_message', 'sending_email', 'replies', 'rules', 'costs'] as const;
export type GuideTopic = (typeof GUIDE_TOPICS)[number];

export interface GuidePage {
  topic: GuideTopic;
  title: string;
  /** Markdown, without the title. */
  text: string;
  /** Every topic, so that the next one can be asked for by name. */
  topics: { topic: GuideTopic; title: string }[];
}

const cache = new Map<GuideTopic, { title: string; text: string }>();

function load(topic: GuideTopic): { title: string; text: string } {
  const hit = cache.get(topic);
  if (hit) return hit;
  const file = [`./${topic}.md`, `../../src/guide/${topic}.md`].map((p) => fileURLToPath(new URL(p, import.meta.url))).find((p) => existsSync(p));
  const m = file ? /^# (.+)\n+([^]+)$/.exec(readFileSync(file, 'utf8').trim()) : null;
  if (!m) throw new ZtrError('unavailable', `guide topic "${topic}" is missing`);
  const page = { title: m[1]!, text: m[2]! };
  cache.set(topic, page);
  return page;
}

/** One topic, `start` when none is named. "Who to contact" and "who-to-contact" work too. */
export function guidePage(topic: string = 'start'): GuidePage {
  const id = topic.trim().toLowerCase().replace(/[\s-]+/g, '_');
  const known = GUIDE_TOPICS.find((t) => t === id);
  if (!known) throw new ZtrError('invalid_input', `the guide has no such topic; valid: ${GUIDE_TOPICS.join(', ')}`, { fields: ['topic'], topics: [...GUIDE_TOPICS] });
  return { topic: known, ...load(known), topics: GUIDE_TOPICS.map((t) => ({ topic: t, title: load(t).title })) };
}
