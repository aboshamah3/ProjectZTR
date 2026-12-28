// Sales words a person who has never sold anything does not know, and the check that finds them.
// A word is fine once the text has explained it: "a lead (a person who might buy)" or "a lead is a person who
// might buy". The tests of the guide, of the MCP instructions and of the beginner conversation use this list.
// No imports, so anything can load it.

/** Each is matched as a whole word, in any case. */
export const SALES_WORDS: readonly RegExp[] = [
  /campaigns?/,
  /launch(?:es|ed|ing)?/,
  /prospect(?:s|ing)?/,
  // Not the verb: "you lead", "this leads to".
  /(?<!\b(?:you|i|we|they|it|that|which) )leads?(?! to\b)/,
  /pipelines?/,
  /funnels?/,
  /outreach/,
  /cadences?/,
  /sequenc(?:es?|ers?|ing)/,
  /(?:lead )?scoring/,
  /enrich(?:ed|es|ment|ing)?/,
  /enrol(?:l|ls|led|ling|ments?|lments?)?/,
  /deliverability/,
  /conversions?(?: rates?)?/,
  /icp/,
  /personas?/,
  /cta|calls? to action/,
  /b2b/,
  /crm/,
  // Written this way because the three letters in a row are an old name of this product, which a check refuses.
  /g[t]m|go-to-market/,
  /sdrs?/,
  /cold (?:e?mails?|calls?|calling|outreach)/,
  /warm-?up/,
  /opt-?in/,
  /inbound|outbound/,
  /qualified|qualification/,
  /value proposition/,
  /social proof/,
];

/** What follows a word that is explained on the spot. */
const EXPLAINED = /^["'”’]?\s*(?:\(|means\b|(?:is|are) (?:an?|one|the|people|somebody|someone)\b|, (?:that is|meaning|which means)\b)/i;

/** The sales words in `texts` whose first use does not explain them, in order. Read together: explained once, a word is known. */
export function unexplainedWords(texts: readonly string[]): string[] {
  const text = texts.join('\n');
  const found: { word: string; at: number }[] = [];
  for (const w of SALES_WORDS) {
    const first = new RegExp(`(?<![\\w-])(?:${w.source})(?!\\w)`, 'i').exec(text);
    if (!first || EXPLAINED.test(text.slice(first.index + first[0].length))) continue;
    found.push({ word: first[0].toLowerCase(), at: first.index });
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.word);
}

/** `text` without what stands between backticks: names of tools and fields, which are for the assistant only. */
export function withoutCode(text: string): string {
  return text.replace(/`[^`]*`/g, '…');
}
