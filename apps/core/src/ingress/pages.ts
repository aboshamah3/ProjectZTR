// Server-rendered public pages. Plain HTML forms that work without JavaScript; every dynamic
// value is HTML-escaped.
import type { schema } from '@ztr/db';

type FormField = schema.FormField;

export const HONEYPOT_FIELD = 'website';

export function escapeHtml(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STYLE = `
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem;color:#1f2937;background:#fff;line-height:1.5}
label{display:block;margin:.75rem 0 .25rem;font-weight:600}
input[type=text],input[type=email],input[type=tel],input[type=password],select,textarea{width:100%;box-sizing:border-box;padding:.5rem;border:1px solid #d1d5db;border-radius:.375rem;font:inherit}
textarea{min-height:8rem}
.consent{display:flex;gap:.5rem;align-items:flex-start;margin:1rem 0;font-weight:400}
.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}
button{margin-top:1rem;padding:.6rem 1.2rem;border:0;border-radius:.375rem;background:#1f2937;color:#fff;font:inherit;cursor:pointer}
.error{color:#b91c1c}
.hint{margin:.25rem 0 0;font-size:.875rem;color:#6b7280}
`;

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
${body}
</body>
</html>`;
}

const FIELD_META: Record<FormField, { label: string; input: (name: string, value: string, required: boolean) => string }> = {
  name: {
    label: 'Name',
    input: (n, v, r) => `<input type="text" id="f-${n}" name="${n}" maxlength="200" autocomplete="name" value="${escapeHtml(v)}"${r ? ' required' : ''}>`,
  },
  email: {
    label: 'Email',
    input: (n, v, r) => `<input type="email" id="f-${n}" name="${n}" maxlength="320" autocomplete="email" value="${escapeHtml(v)}"${r ? ' required' : ''}>`,
  },
  phone: {
    label: 'Phone',
    input: (n, v, r) => `<input type="tel" id="f-${n}" name="${n}" maxlength="50" autocomplete="tel" value="${escapeHtml(v)}"${r ? ' required' : ''}>`,
  },
  company: {
    label: 'Company',
    input: (n, v, r) => `<input type="text" id="f-${n}" name="${n}" maxlength="200" autocomplete="organization" value="${escapeHtml(v)}"${r ? ' required' : ''}>`,
  },
  message: {
    label: 'Message',
    input: (n, v, r) => `<textarea id="f-${n}" name="${n}" maxlength="10000"${r ? ' required' : ''}>${escapeHtml(v)}</textarea>`,
  },
};

export interface FormPageInput {
  action: string;
  title: string;
  fields: readonly FormField[];
  consentText: string;
  values?: Partial<Record<FormField, string>>;
  error?: string;
}

export function formPage(f: FormPageInput): string {
  const rows = f.fields
    .map((field) => {
      const meta = FIELD_META[field];
      return `<label for="f-${field}">${meta.label}</label>\n${meta.input(field, f.values?.[field] ?? '', field === 'email')}`;
    })
    .join('\n');
  const body = `<h1>${escapeHtml(f.title)}</h1>
${f.error ? `<p class="error" role="alert">${escapeHtml(f.error)}</p>` : ''}
<form method="post" action="${escapeHtml(f.action)}" accept-charset="utf-8">
${rows}
<div class="hp" aria-hidden="true"><label for="f-${HONEYPOT_FIELD}">Leave this field empty</label><input type="text" id="f-${HONEYPOT_FIELD}" name="${HONEYPOT_FIELD}" tabindex="-1" autocomplete="off"></div>
<label class="consent"><input type="checkbox" name="consent" value="yes" required> <span>${escapeHtml(f.consentText)}</span></label>
<button type="submit">Send</button>
</form>`;
  return layout(f.title, body);
}

export function messagePage(title: string, message: string): string {
  return layout(title, `<h1>${escapeHtml(title)}</h1>\n<p>${escapeHtml(message)}</p>`);
}

export function unsubscribePage(action: string): string {
  return layout(
    'Unsubscribe',
    `<h1>Unsubscribe</h1>
<p>Press the button to stop receiving these emails.</p>
<form method="post" action="${escapeHtml(action)}">
<input type="hidden" name="List-Unsubscribe" value="One-Click">
<button type="submit">Unsubscribe</button>
</form>`,
  );
}

export function unsubscribedPage(): string {
  return messagePage('Unsubscribed', 'You have been unsubscribed. You will not receive these emails again.');
}

export interface SecretLinkPageInput {
  action: string;
  title: string;
  fields: readonly {
    name: string;
    label: string;
    secret: boolean;
    /** A closed choice: rendered as a dropdown instead of a text input. */
    options?: readonly { value: string; label: string }[];
    /** Suggestions offered while typing; any text is still accepted. */
    suggestions?: readonly string[];
    /** May be left empty. */
    optional?: boolean;
    /** A line under the input. */
    hint?: string;
  }[];
  /** Re-filled values of non-secret fields only; secret fields always render empty. */
  values?: Record<string, string>;
  error?: string;
}

/** The one-time secret entry form (`GET /s/:token`): no scripts, secrets typed into password inputs. */
export function secretLinkPage(p: SecretLinkPageInput): string {
  const rows = p.fields
    .map((f, i) => {
      const id = `s-${i}`;
      const value = f.secret ? '' : (p.values?.[f.name] ?? '');
      const type = f.secret ? 'password' : 'text';
      const label = `<label for="${id}">${escapeHtml(f.label)}</label>`;
      const hint = f.hint ? `\n<p class="hint">${escapeHtml(f.hint)}</p>` : '';
      if (f.options && !f.secret) {
        const opts = f.options
          .map((o) => `<option value="${escapeHtml(o.value)}"${o.value === value ? ' selected' : ''}>${escapeHtml(o.label)}</option>`)
          .join('');
        return `${label}\n<select id="${id}" name="${escapeHtml(f.name)}" required>${opts}</select>${hint}`;
      }
      const list = f.suggestions && f.suggestions.length > 0 && !f.secret ? ` list="${id}-list"` : '';
      const datalist = list ? `\n<datalist id="${id}-list">${f.suggestions!.map((x) => `<option value="${escapeHtml(x)}">`).join('')}</datalist>` : '';
      return `${label}\n<input type="${type}" id="${id}" name="${escapeHtml(f.name)}" maxlength="65536" autocomplete="off" spellcheck="false" value="${escapeHtml(value)}"${list}${f.optional ? '' : ' required'}>${datalist}${hint}`;
    })
    .join('\n');
  const body = `<h1>${escapeHtml(p.title)}</h1>
<p>This link works once and expires 15 minutes after it was created. The value goes straight to encrypted storage; your assistant never sees it.</p>
${p.error ? `<p class="error" role="alert">${escapeHtml(p.error)}</p>` : ''}
<form method="post" action="${escapeHtml(p.action)}" accept-charset="utf-8" autocomplete="off">
${rows}
<button type="submit">Save</button>
</form>`;
  return layout(p.title, body);
}
