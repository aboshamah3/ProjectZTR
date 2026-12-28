# Intent and signals

Watches the web for buying signals, such as a company hiring for a role or adopting a technology, keeps
each one as a dated signal and adds it to a person's intent score. It never sends a message and never
creates a person.

Tool id `intent-signals`, kind `connector`, provides `signal.watch@1`, risk `low`.

## What it does

It is a prospecting source ("Buying signals", source id `signals`, mode watch, result kind signal, no count step). An
assistant starts and reads watches through `prospect`; the web app shows only the settings (Settings, Tools &
integrations). Signals are not people, so there is no save step: they **attach to contacts you already have**, and
nobody is created.

- A **watch** is one search over keywords for one source: `hiring` (job posts), `technology` (a site adopting a tool) or
  `news` (recent articles). Starting one (`intent_signals.watches.create`) spends provider credit, at most the "most one
  run may cost" setting (default 5 USD). Who is asked first depends on the approval mode: the owner's assistant starts
  it without a separate question when that cost limit fits what the daily and monthly spend limits have left, unless the
  mode is `ask_every`; over a spend limit it is refused; every other key waits for a person's yes. A run that goes over
  the cap is cancelled and keeps the signals it already fetched.
- The server stores what the run found, about every minute, within the cost confirmed at start;
  `intent_signals.watches.refresh` does it sooner (it has no cost estimate, so an assistant always needs a yes for it).
  Each item becomes a **signal** (link, author, text, date), listed by `intent_signals.signals.list` (`rows` as
  `ProspectRow`). Give a watch a person and its signals belong to that person; otherwise they stay unassigned until
  `intent_signals.signals.attach` (input `{ signalId, personId }`) links one to a person.
- Signals of a person are sent to the **Scoring** tool as `signal.recorded` events (hiring 30, technology
  change 20, news 15 points to start with; scoring halves a weight every 30 days by default). They are the
  intent score input.
- **A signal older than 90 days stops counting.** It stays in the person's list with `counts: false`, but
  it adds nothing to the intent score (the Scoring tool applies the same 90-day window).
- `intent_signals.signals.list` with a `personId` lists one person's signals, and `intent_signals.score` returns what
  they add up to on their own.
- One settings form: provider, most one run may cost, and the two Apify Actor ids.

## The recommended option: Apify

Recommended: **Apify** (`apify`). Pay-per-result job posts from Indeed; each run stops at your cost limit.

Apify runs the hiring Actor `misceres/indeed-scraper` on your own Apify account: it reads job posts on Indeed (the
United States site), so you pay Apify per run, with no subscription to this tool. The Actor ids are settings because
Actors change; swap in any Actor that returns job posts.

**For a technology watch, choose Exa or BuiltWith.** The Actor in the technology setting, `canadesk/builtwith`, looks up
websites you name; it cannot find companies by the technology they use. The tool therefore refuses a technology watch
with it before anything is spent. An Actor that takes a technology name and returns websites works here: enter its id in
the settings.

Alternatives (built, never recommended): **Exa** (web search over recent pages; key at
https://dashboard.exa.ai/) and **BuiltWith** (technology adoption only; key at https://builtwith.com/signup).
Nothing switches to either on its own: with no Apify key the tool is `needs_key`, and its
actions say so, naming Apify and its signup page.

Prices, read on the providers' pages on 2026-12-25: Apify about $0.006 for a job post. Exa $0.017 to $0.047 for a
keyword: $7 for 1,000 searches, plus $1 for 1,000 further results and $1 for 1,000 page texts. BuiltWith needs a plan
from $295 a month with 2,000 API credits. The tool records the cost a provider returns (Apify's run cost, Exa's cost of
each search). BuiltWith returns none, so each request counts as one credit of $0.0495 (2,000 credits for $99); your
BuiltWith account shows what a list request really takes.

## How to get the key

Create an Apify account (<https://console.apify.com/sign-up>), open Settings, Integrations and copy the API token.
Enter it through the one-time secure link you are given; never paste it into chat. For the alternatives use the
Exa and BuiltWith links above.

## Limits

- One source per watch; at most 20 keywords and 200 items per run. The keywords share the items.
- The cost limit goes out with every Apify run, and Apify itself stops charging there. Exa and BuiltWith take no limit: the
  tool makes one request for each keyword and stops before a request that would pass the limit.
- Apify supports `hiring` and `technology`, BuiltWith only `technology`, Exa all three.
- The Exa key check reads the list of your agent runs at Exa. It does not search, and Exa's price list has no price for it.
- A signal is matched to a person only through the watch or a manual attach; there is no automatic matching of
  a company name to people.

## Risks

- Job posts and news are public, but a watch collects third-party text. Keep it to B2B research and honour
  removal requests: signals of a person are exported and erased with that person.
- Signals are hints, not facts. A job post can be stale or a technology detection wrong.
- Spend is real: keep the per-run cap low until you know what your Actor costs.
