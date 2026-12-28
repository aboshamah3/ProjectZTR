// Copy lint: cheap deterministic checks on drafted text. Issues are advice shown
// with the draft; they never block it (a human approves every AI draft anyway).

export type LintCode = 'too_long' | 'spam_phrase' | 'link_count' | 'all_caps' | 'missing_unsubscribe_hint';
export interface LintIssue {
  code: LintCode;
  message: string;
}

export const MAX_WORDS = 200;
export const MAX_LINKS = 2;
const MAX_CAPS_WORDS = 2;

const SPAM_PHRASES = [
  'act now',
  'buy now',
  'click here',
  'limited time',
  'risk-free',
  'risk free',
  '100% free',
  'no obligation',
  'guaranteed',
  'cash bonus',
  'winner',
  'urgent',
  'once in a lifetime',
  'double your',
  'earn money',
];

const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"')]+/gi;
const UNSUBSCRIBE_HINT =
  /\b(unsubscribe|opt[- ]?out|not interested|rather not hear|stop (hearing|receiving)|let me know if (you'?d|you would) (rather|prefer) not|reply ["“']?(no|stop)["”']?)\b/i;

export interface LintOpts {
  /** Cold and marketing mail should tell the reader how to stop hearing from us. Default true. */
  requireUnsubscribeHint?: boolean;
}

export function lintCopy(text: string, opts: LintOpts = {}): { issues: LintIssue[] } {
  const issues: LintIssue[] = [];
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length > MAX_WORDS) {
    issues.push({ code: 'too_long', message: `${words.length} words; keep it under ${MAX_WORDS}` });
  }
  const lower = text.toLowerCase();
  const spam = SPAM_PHRASES.filter((p) => lower.includes(p));
  if (spam.length > 0) {
    issues.push({ code: 'spam_phrase', message: `spam-like phrases: ${spam.join(', ')}` });
  }
  const links = text.match(LINK)?.length ?? 0;
  if (links > MAX_LINKS) {
    issues.push({ code: 'link_count', message: `${links} links; use at most ${MAX_LINKS}` });
  }
  const caps = words.filter((w) => {
    const letters = w.replace(/[^A-Za-z]/g, '');
    return letters.length >= 4 && letters === letters.toUpperCase();
  }).length;
  if (caps > MAX_CAPS_WORDS) {
    issues.push({ code: 'all_caps', message: `${caps} words in capitals` });
  }
  if ((opts.requireUnsubscribeHint ?? true) && !UNSUBSCRIBE_HINT.test(text)) {
    issues.push({ code: 'missing_unsubscribe_hint', message: 'tell the reader how to stop hearing from you' });
  }
  return { issues };
}
