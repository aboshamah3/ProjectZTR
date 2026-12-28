# Social sourcing (`social-sourcing`)

## What it does

Watches Reddit for the words your buyers use ("need a CRM", "switching from X") and keeps every matching post as a
**signal**. It is a prospecting source ("Social mentions", source id `social`, mode watch, no count step): an assistant
works with it through `prospect`, and the web app shows only the settings (Settings, Tools & integrations). A watch has
one or more keywords and a source; the tool starts a search with your provider, collects each post (link, author, text,
time) as a result, and you decide what to do with it.

- Starting a watch is a `spend` action, and who is asked first depends on the approval mode: the owner's assistant
  starts it without a separate question when the cost limit fits what the daily and monthly spend limits have left,
  unless the approval mode is `ask_every`; over a spend limit it is refused; every other key waits for a person's yes. A
  watch runs in the background: the server pulls what the provider has found about every minute, within the cost
  confirmed at start, and `social_sourcing.watches.refresh` does it sooner (it has no cost estimate, so an assistant
  always needs a yes for it).
- `social_sourcing.matches.dismiss` hides a match you do not care about.
- **A match is a signal, never a person.** Finding a post creates no person and no contact. A match is saved to
  Contacts only when a human selects it and saves it (`social_sourcing.matches.import`, input
  `{ runId, resultIds, attestation }`, returns a `SaveOutcome`). That needs a source-rights attestation: you confirm
  you may use these records for B2B outreach, say where they come from, and pick the lawful basis (legitimate interest
  or consent): `{ attest: true, statement, lawfulBasis }`. It is asked on every save, never pre-filled, and stored with every saved
  match. The outcome lists saved, already saved (`created: false`) and skipped or failed matches with reasons.
- A saved person has the post link and author as fields and no email yet. Use an enrichment or verification tool
  to add and check one before sending.
- Other actions: `social_sourcing.watches.create`, `.watches.list`, `.matches.list` (`rows` as `ProspectRow` plus
  `nextCursor`) and `.settings.update`.
- Only the source **reddit** is supported today. Other sources are refused with `invalid_input` before anything is spent.

## The recommended option and why: Apify

Recommended: **Apify** (`apify`). Pay-per-result Reddit scraper; each run stops at your cost limit.

The recommended provider is **Apify**, running the public Actor `trudax/reddit-scraper-lite`. It reads Reddit search
results, and bills per run, so a watch has a bounded, visible cost. The tool also enforces its own limit: a watch that
has cost more than **"Stop a watch when it has cost more than (USD)"** (default 5, set in the tool's settings) is
cancelled at the provider and keeps every match already fetched.

One alternative is built but never chosen for you: **ScrapeCreators** (Reddit search). With no key for the provider you
pick, the tool is "needs a key": every action answers `needs_key` with the provider name and
sign-up link. Nothing silently switches to another paid provider.

## How to get the key

1. Create an account at the provider: Apify (<https://console.apify.com/sign-up>) or ScrapeCreators
   (<https://app.scrapecreators.com/>).
2. Copy the API token or key from the provider's account or integrations page.
3. In ProjectZTR, install the tool and choose the provider. When asked for the key, open the one-time link ProjectZTR
   gives you and paste the key there. Never paste it into a chat.

## Limits

- At most 500 posts per watch; at most 20 keywords per watch; at most 500 matches per save.
- With Apify, the keywords share the 500 posts: up to 100 posts for a keyword, 25 each with 20 keywords.
- The cost limit per watch is a setting (default 5 USD). With Apify it goes out with every watch, and Apify itself stops
  charging there. ScrapeCreators takes no limit: the tool makes one request for each keyword and stops before a request
  that would pass the limit.
- Matches are de-duplicated by post link within a watch.
- Prices, read on the providers' pages on 2026-12-25: Apify about $0.0018 for a post; ScrapeCreators one credit for a
  keyword ($47 for 25,000 credits, so less than a cent; 100 credits are free).

## Risks

- **Source rights.** Reddit posts are public, but using them is on you: the attestation is a record that you said you
  may. ProjectZTR does not decide that for you, and the policy gate still checks every outbound message. Reddit's own
  terms and each community's rules also apply to how you contact people.
- **Provider terms.** Scraping tools can break or change when Reddit changes its pages. A failed or empty watch costs
  what the provider charges for it.
- **Personal data.** A post author is a person even when they post under a handle. Import only the matches you will
  act on, honour opt-outs and suppression, and delete on request.
