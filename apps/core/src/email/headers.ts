// Outbound message headers and bodies: Message-ID, one-click unsubscribe (RFC 8058), the visible
// unsubscribe line and, under it, the sender's postal address.
import { signUnsubscribe, type UnsubscribePurpose } from '../permission/unsubscribe-token.js';

export interface HeaderInput {
  workspaceId: string;
  contactPointId: string;
  purpose: UnsubscribePurpose;
  /** `<dispatchId@domain>` */
  messageId: string;
  /** Public base URL of this instance (`ZTR_BASE_URL`). */
  baseUrl: string;
  text: string;
  html?: string | undefined;
  /** The postal address of the `email` sending rule, one or more lines; nothing is printed without one. */
  postalAddress?: string | null | undefined;
}

export interface BuiltMessage {
  headers: Record<string, string>;
  text: string;
  html?: string;
  unsubscribeUrl: string;
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function buildHeaders(d: HeaderInput): BuiltMessage {
  const base = d.baseUrl.replace(/\/+$/, '');
  const token = signUnsubscribe(d.workspaceId, d.contactPointId, d.purpose);
  const unsubscribeUrl = `${base}/u/${token}`;
  const address = (d.postalAddress ?? '').split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
  const text = `${d.text.replace(/\s+$/, '')}\n\n--\n${[`Unsubscribe: ${unsubscribeUrl}`, ...address].join('\n')}\n`;
  const out: BuiltMessage = {
    headers: {
      'Message-ID': d.messageId,
      'List-Unsubscribe': `<${unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
    text,
    unsubscribeUrl,
  };
  if (d.html !== undefined) {
    const line = `<p style="font-size:12px;color:#666"><a href="${escapeHtml(unsubscribeUrl)}">Unsubscribe</a>${address.map((l) => `<br>${escapeHtml(l)}`).join('')}</p>`;
    const i = d.html.toLowerCase().lastIndexOf('</body>');
    out.html = i >= 0 ? `${d.html.slice(0, i)}${line}${d.html.slice(i)}` : `${d.html}\n${line}`;
  }
  return out;
}
