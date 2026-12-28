// The example values a step's call carries until the person answered (`fill` names where they stand). An
// assistant that forgets one must not store "<email>" as somebody's address: `registry/execute.ts` refuses
// a call that still holds one of these texts, whole, in any field. Only this fixed list is refused, so
// nothing a person really wrote ever is.

export const PLACEHOLDER = {
  what: '<what it is>',
  whoFor: '<who it is for>',
  problem: '<the problem it solves>',
  subject: '<subject>',
  message: '<first message>',
  email: '<email>',
  name: '<name>',
  firstName: '<first name>',
  country: '<two-letter country code>',
  relationship: '<knows_me|business_contact>',
  outcome: '<replied|no_reply>',
  sendingAccount: '<sending account id>',
  mailbox: '<email address>',
  smtpServer: '<SMTP server>',
  imapServer: '<IMAP server>',
} as const;

const ALL: ReadonlySet<string> = new Set(Object.values(PLACEHOLDER));

/** The paths in `input` that still hold a placeholder (`fields.name`, `emails.0`). */
export function unfilled(input: unknown, path = ''): string[] {
  if (typeof input === 'string') return ALL.has(input.trim()) ? [path] : [];
  if (input === null || typeof input !== 'object') return [];
  const proto: unknown = Object.getPrototypeOf(input);
  if (!Array.isArray(input) && proto !== Object.prototype && proto !== null) return [];
  return Object.entries(input).flatMap(([k, v]) => unfilled(v, path ? `${path}.${k}` : k));
}
