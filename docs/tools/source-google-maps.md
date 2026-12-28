# Local leads (Google Maps) (`source-google-maps`)

## What it does

Finds local businesses on Google Maps. It is a prospecting source ("Local businesses", source id `gmaps`, result kind
company, no count step): an assistant searches with it through `prospect`, and the web app shows only the settings
(Settings, Tools & integrations). A search says what you are looking for ("dentists") and, optionally, where ("Leeds").
The tool starts a search with your provider and collects the places (name, phone, website, address,
country). Collection runs on the server in the background and can take a few minutes. Emails are rarely included.

- A search is a `spend` action, and who is asked first depends on the approval mode: the owner's assistant starts it
  without a separate question when the cost limit fits what the daily and monthly spend limits have left, unless the
  approval mode is `ask_every`; over a spend limit it is refused; every other key waits for a person's yes. There is no
  count before it starts; the cost is bounded by the cost limit below.
- **Save places as companies.** Select places and save. They are saved **as companies**, not as people: Google Maps
  carries no person name. The save needs a source-rights attestation: you confirm you may use these records for B2B
  outreach, say where they come from, and pick the lawful basis (legitimate interest or consent): `{ attest: true, statement, lawfulBasis }`.
  It is asked on every save and never filled in for you. The attestation is stored with every saved
  place, and the saved companies can be found again with `contacts` `companies` and `sourceRun`. A place is
  matched to a company you already have by its website domain, else by its name; no person is created for it, and
  its phone and address stay with the place in the search results. Places with neither a phone nor a website are
  skipped. The outcome lists saved, already saved (`created: false`) and
  skipped or failed places with reasons.
- A saved place has no email. Use an enrichment or verification tool to find and check one before sending.
- Actions: `source_google_maps.search`, `.runs.refresh` (pulls what the provider has found so far; the server does this
  about every minute, within the run's cost limit, so it is needed only to fetch sooner, and without a cost estimate an
  assistant always needs a yes for it), `.runs.list`, `.places.list` (`rows` as `ProspectRow`, plus `nextCursor`),
  `.places.import` (input `{ runId, resultIds, attestation }`, returns a `SaveOutcome`) and `.settings.update`.

## The recommended option and why: Apify

Recommended: **Apify** (`apify`). Pay-per-result Maps scraper; each run stops at your cost limit.

The recommended provider is **Apify**, running the public Actor `compass/crawler-google-places`. It reads Google Maps
directly, returns phone and website for most places, and bills per run, so a search has a bounded, visible cost. The
tool also enforces its own limit: a search that has cost more than **"Stop a search when it has cost more than
(USD)"** (default 5, set in the tool's settings) is cancelled at the provider and keeps every place already fetched.

Two alternatives are built but never chosen for you: **Outscraper** and **SerpApi** (Google Maps engine). With no key
for the provider you pick, the tool is "needs a key": every action answers `needs_key` with the
provider name and sign-up link. Nothing silently switches to another paid provider.

## How to get the key

1. Create an account at the provider: Apify (<https://console.apify.com/sign-up>), Outscraper
   (<https://app.outscraper.cloud/login>) or SerpApi (<https://serpapi.com/users/sign_up>).
2. Copy the API token from the provider's account or integrations page.
3. In ProjectZTR, install the tool and choose the provider. When asked for the key, open the one-time link ProjectZTR
   gives you and paste the token there. Never paste it into a chat.

## Limits

- At most 500 places per search; at most 500 places per save.
- The cost limit per search is a setting (default 5 USD). With Apify it goes out with every search, and Apify itself
  stops charging there. Apify refuses a limit below $0.50 for this Actor, so the tool asks for $0.50 or more before
  anything starts. It is only the limit: a small search costs a few cents.
- Outscraper and SerpApi take no limit. The tool fetches their results page by page, adds up what each page cost and
  stops when the next page would pass the limit.
- SerpApi gives at most 120 places for one search: Google Maps shows no more there.
- Prices, read on the providers' pages on 2026-12-25: Apify about $0.004 for a place, on its free plan; Outscraper $3
  for 1,000 places after 500 free ones a month; SerpApi 250 searches a month free, then $25 a month for 1,000 (a search
  brings up to 20 places). Outscraper and SerpApi do not say what a call cost, so the tool counts these list prices,
  also while you are still using free places or searches.

## Risks

- **Source rights.** Google Maps listings are public, but using them is on you: the attestation is a record that you
  said you may. ProjectZTR does not decide that for you, and the policy gate still checks every outbound message.
- **Provider terms.** Scraping tools can break or change when Google changes its pages. A failed or empty search costs
  what the provider charges for it.
- **Personal data.** Many small businesses are sole traders: their phone number can be personal data. Keep to B2B
  prospecting, honour opt-outs and suppression, and delete on request.
