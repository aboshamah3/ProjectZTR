# Visitor identification (`visitor-identification`)

## What it does

Shows which **companies** visit your website and which pages they read. Your provider recognises a visiting company
and posts each identified visit to a ProjectZTR webhook; the tool keeps one row per company (visits, first and last
visit) and one row per visit (pages, time). It is a prospecting source ("Website visitors", source id
`visitors`, mode feed, result kind company, no count step; the feed is one run, `visits`): an assistant reads it through
`prospect`, and the web app shows only the settings (Settings, Tools & integrations).

- **Company level only.** A visit never creates a person or a contact, and the tool stores no IP address. A provider
  entry with no company domain (or only an IP) is dropped. The source carries a warning that it shows companies, not
  individual people, and that a consent banner is needed for visitors from the EU.
- **Saved as companies.** Choose visiting companies and save them (`visitor_identification.companies.save`, input
  `{ runId, resultIds, attestation }` where `resultIds` are the company domains; returns a `SaveOutcome`). They are
  saved **as companies**, not as people, and need the attestation `{ attest: true, lawfulBasis }`, asked on every save.
  A company already in Contacts comes back as `created: false`.
- To look for people at a visiting company, search the B2B directory (source `b2b`) for its website.
- **Consent first.** The tool gives you a snippet (action `visitor_identification.snippet`) that injects the provider's
  tracking script only after your consent banner recorded consent: the
  consent cookie holds the accepted value, `window.ztrConsent === true`, or a `ztr:consent` event fires after the
  visitor accepts. Without consent the provider's script is never requested. `window.ztrConsent = false` always wins.
- It is a signal: use it to decide which accounts to look at. Turning a visiting company into outreach is a separate,
  human-approved step.
- Other actions: `visitor_identification.ingest` (the webhook), `.companies.list` (`rows` as
  `ProspectRow`, plus `nextCursor`), `.feed` (start and runs of the source: the one run, `visits`) and `.settings.update`.

## The recommended option: Snitcher (the default, not our pick)

Default: **Snitcher** (`snitcher`). We have no pick in this group.

**Snitcher** is set up first: company-level identification of website visitors with a webhook, which fits a
tool that stores companies and never people. Its webhook fields and key check follow its documentation
(read 2026-12-25). One alternative is built but never chosen for you: **Leadfeeder**. **Leadfeeder cannot deliver visits
yet:** its documentation names no signature for the webhooks it sends, and ProjectZTR accepts only signed ones. Connecting
it only checks the key.

With no key for the provider you pick, the tool is "needs a key": every action answers
`needs_key` with the provider name and sign-up link.

Why no pick: Snitcher's Starter plan ($49 a month billed yearly, 600 companies a year; read
2026-12-25) allows low-volume API use and sends webhooks only by hand; visits arrive on their own from the Scale plan
($199 a month). Leadfeeder's API starts with Discover (from €113 a month billed monthly). Nothing silently switches to
another paid provider.

## How to get the key and connect it

1. Create an account at the provider: Snitcher (<https://www.snitcher.com/>) or Leadfeeder (<https://www.leadfeeder.com/>).
2. Copy the API key: in Snitcher under Settings, Account, API (a personal access token); in Leadfeeder under Settings,
   Personal, API Keys. In ProjectZTR, install the tool, choose the provider, and
   enter the key through the one-time link ProjectZTR gives you. Never paste it into a chat.
3. In the provider's dashboard, add a webhook pointing at `<your ProjectZTR address>/in/<workspace>/visitors.snitcher`
   (or `visitors.leadfeeder`), signed with a shared secret. Store the same secret in ProjectZTR as the credential
   `visitor-identification.webhook.visitors.snitcher` (or `.visitors.leadfeeder`) with the one-time secret link.
4. Install the provider's tracker behind your consent banner. `visitor_identification.snippet` loads **one script
   address** (set it in the tool settings) once the banner set the cookie `ztr_consent=granted` (or the names you chose).
   Snitcher gives a block of code with your profile id, not one address: paste that block, unchanged, where your consent
   banner runs code only after the visitor accepted.

## Limits

- At most 500 visits per webhook delivery and 20 pages kept per visit (path only, no query string).
- The same company, provider and visit time is stored once, so a re-sent webhook adds nothing.
- ProjectZTR charges nothing per visit; the provider's plan counts the companies it identifies.
- From a Snitcher delivery the pages of the latest session are kept; its `contacts_revealed` messages are ignored.

## Risks

- **Consent and law.** Identifying a visiting company from an IP address can still be personal data under some laws
  (a one-person company, a home office). Show a consent banner, keep the snippet behind it, and tell visitors in your
  privacy notice. ProjectZTR does not decide your lawful basis for you.
- **Matching errors.** IP-to-company matching is a guess: VPNs, shared offices and mobile networks give wrong or missing
  companies. Treat a visit as a hint, never as proof that a person at that company read your page.
- **Field names.** The providers' webhook field names come from their public documentation. The parser accepts
  several common field names and skips what it cannot read. ProjectZTR accepts the `Signature` header that Snitcher signs with.
- **Webhook secret.** Anyone holding the shared secret can post visits. Rotate it in both places if it leaks.
