# Inbound capture (built in)

Lets people reach you: a public enquiry form that creates a person and opens a conversation, and signed webhook
endpoints that other services can post to. There is nothing to install, pause or remove: the core always provides it.

Tool id `inbound-capture`, kind `embedded`, version `1.0.0`, risk `low`, one provider `builtin`. Its manifest
summary also mentions a first-party tracking script; **no tracking script is shipped in this version**, and nothing
in the core serves one.

## What it does

- **Enquiry forms.** `forms.create`, `forms.update`, `forms.list` and `forms.get` manage forms. A form is served as
  plain HTML (no JavaScript) at `/f/<workspaceId>/<slug>`. It can ask for name, email, phone, company and message,
  and shows your consent text. Bump `noticeVersion` whenever the consent text changes.
- **A submission** creates or matches the person, keeps the raw submission as a first-party source record, records
  a `requested_reply` consent grant (no IP address is stored in the evidence), opens a conversation with the message
  and emits `enquiry.received`. The person must tick the consent box; without it the form is shown again with an error.
- **Webhook ingress.** Tools receive signed webhooks at `/in/<workspaceId>/<slug>`; core checks the signature
  before the tool sees the body (see `docs/security.md`).

## Recommended option and why

Recommended: **Built into the core** (`builtin`). It is the only option: the endpoints run in the core behind your
own address, so no third-party form or tracking service sees your visitors.

## How to get the key

None. The tool needs no key and is never `needs_key`.

## Limits

- At most 20 form submissions per hour from one client address (the rest get a "try again later" page).
- Field length limits: name 200, email 320, phone 50, company 200, message 10,000 characters.
- Webhook endpoints accept at most 600 posts a minute each.
- A hidden honeypot field is answered like a success and stores nothing, so bots get no signal.

## Risks

- **Public surface.** Form and webhook paths are reachable from the internet through your address. Protection
  is the consent box, the rate limit, the honeypot and the policy gate, not secrecy of the slug.
- **Personal data.** Each submission stores what the visitor typed. It is included in the person's data export and
  deleted when the person is erased.
- **No visitor tracking.** Without a tracking script this tool cannot tell you which pages a visitor saw; use the
  visitor identification tool for company-level visits.
