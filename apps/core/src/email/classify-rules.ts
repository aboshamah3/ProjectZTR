// Deterministic classification of inbound mail. No model is involved: these rules
// only recognise mail whose shape is unambiguous (delivery reports, auto-replies, explicit
// unsubscribe requests). Everything else returns null and is treated as a human reply.
//
// Precedence: unsubscribe > human reply > bounce > out-of-office. A message that asks to
// unsubscribe is an unsubscribe even when it is otherwise a normal human reply; bounce and
// out-of-office need machine markers (DSN structure, auto-reply headers), so a person merely
// writing "I'm out of office next week" stays a human reply.
import type { ParsedMail } from 'mailparser';

export type RuleClass = 'bounce_hard' | 'bounce_soft' | 'out_of_office' | 'unsubscribe';

const header = (mail: ParsedMail, name: string): string => {
  const v = mail.headers?.get(name.toLowerCase());
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'object' && 'value' in (v as object)) {
    const o = v as { value?: unknown; params?: Record<string, string> };
    const params = o.params ? Object.entries(o.params).map(([k, p]) => `${k}=${p}`).join('; ') : '';
    return `${String(o.value ?? '')}${params ? `; ${params}` : ''}`;
  }
  if (Array.isArray(v)) return v.map(String).join(', ');
  return String(v);
};

const senderAddress = (mail: ParsedMail): string => (mail.from?.value?.[0]?.address ?? '').toLowerCase();

/** The text the sender wrote: quoted lines and everything after an "On … wrote:" marker are dropped. */
export function freshText(mail: ParsedMail): string {
  const text = mail.text ?? '';
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*>/.test(line)) continue;
    if (/^\s*On .+wrote:\s*$/i.test(line)) break;
    if (/^\s*-{2,}\s*Original Message\s*-{2,}/i.test(line)) break;
    if (/^\s*From:\s.+$/i.test(line) && out.length > 0) break;
    out.push(line);
  }
  return out.join('\n');
}

function attachmentTexts(mail: ParsedMail): { type: string; text: string }[] {
  return (mail.attachments ?? []).map((a) => ({
    type: (a.contentType ?? '').toLowerCase(),
    text: Buffer.isBuffer(a.content) ? a.content.toString('utf8') : String(a.content ?? ''),
  }));
}

/** True when the mail is a delivery status notification (bounce or delay report). */
export function isDeliveryReport(mail: ParsedMail): boolean {
  const ct = header(mail, 'content-type').toLowerCase();
  if (ct.includes('multipart/report') && ct.includes('delivery-status')) return true;
  if (attachmentTexts(mail).some((a) => a.type === 'message/delivery-status')) return true;
  const from = senderAddress(mail);
  return /^(mailer-daemon|postmaster)@/.test(from);
}

/** Message-IDs of the original message quoted inside a delivery report. */
export function reportedMessageIds(mail: ParsedMail): string[] {
  if (!isDeliveryReport(mail)) return [];
  const ids = new Set<string>();
  const sources = [
    ...attachmentTexts(mail).filter((a) => a.type === 'message/rfc822' || a.type === 'text/rfc822-headers'),
    { type: 'text', text: mail.text ?? '' },
  ];
  for (const s of sources) {
    for (const m of s.text.matchAll(/^Message-ID:\s*(<[^>\s]+>)/gim)) ids.add(m[1]!);
  }
  return [...ids];
}

function bounceKind(mail: ParsedMail): 'bounce_hard' | 'bounce_soft' {
  const status = attachmentTexts(mail)
    .filter((a) => a.type === 'message/delivery-status')
    .map((a) => a.text)
    .join('\n') || (mail.text ?? '');
  const m = /^\s*Status:\s*([245])\.\d{1,3}\.\d{1,3}/im.exec(status);
  if (m) return m[1] === '5' ? 'bounce_hard' : 'bounce_soft';
  const action = /^\s*Action:\s*(\w+)/im.exec(status)?.[1]?.toLowerCase();
  if (action === 'delayed') return 'bounce_soft';
  return /delay|delayed|temporar/i.test(mail.subject ?? '') ? 'bounce_soft' : 'bounce_hard';
}

const OOO_SUBJECT = /^\s*(out of (the )?office|automatic reply|auto(matic)?[- ]?reply|autoreply|abwesenheitsnotiz|absence|away from (the )?office|on vacation|on leave)\b/i;

function isAutoReply(mail: ParsedMail): boolean {
  const auto = header(mail, 'auto-submitted').toLowerCase();
  if (auto && !auto.startsWith('no')) return true;
  if (header(mail, 'x-autoreply') || header(mail, 'x-autorespond') || header(mail, 'x-auto-response-suppress').toLowerCase().includes('oof')) return true;
  if (/^\s*auto[_-]?reply/i.test(header(mail, 'precedence'))) return true;
  return OOO_SUBJECT.test(mail.subject ?? '');
}

const UNSUBSCRIBE = /\b(unsubscribe|opt[- ]?out|remove me|take me off|stop (e-?mailing|sending|contacting)|do not (e-?mail|contact) me|don'?t (e-?mail|contact) me)\b/i;

function asksToUnsubscribe(mail: ParsedMail): boolean {
  if (UNSUBSCRIBE.test(mail.subject?.replace(/^\s*(re|aw|sv|fwd?):\s*/i, '') ?? '')) return true;
  return UNSUBSCRIBE.test(freshText(mail));
}

export function classifyByRules(mail: ParsedMail): RuleClass | null {
  // A delivery report is never a human message; its quoted original may contain any words.
  if (isDeliveryReport(mail)) return bounceKind(mail);
  if (asksToUnsubscribe(mail)) return 'unsubscribe';
  if (isAutoReply(mail)) return 'out_of_office';
  return null;
}
