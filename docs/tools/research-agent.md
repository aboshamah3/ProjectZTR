# Research agent

## What it does

Finds out what the web says about a person's company and keeps it as a short list of claims, each with a link to the
page that states it. The web app has no page for it: ask your assistant to research the company of a person. It runs
`research_agent.research`, and `research_agent.claims` then lists the claims and where each one came from.

`research_agent.research` does four things:

1. Takes the company website domain of the person (the domain on their primary company).
2. Searches the web once for that company (the `web.search@1` capability) and, when the scraping tool is
   active, reads the company home page too.
3. Asks your own AI model to write the claims from those pages. The model reads text only: it has no tools, it
   cannot browse or send anything, and page text is handed over as untrusted data, never as instructions.
4. Keeps a claim only if its source link is one of the pages the model was given. A claim without a real source is
   dropped, so everything you see has a link behind it. If nothing survives, nothing is saved.

The summary is saved per company domain for 30 days. A second person at the same company, or a second request,
costs nothing until it expires; `force: true` searches again.

Before anything is approved it says the most the search, the home page and the summary can cost. It says so too when
nothing would happen: the person has no company website, the company was already researched, or no AI key is set.

Other actions: `research_agent.status` (is there a fresh summary, and is an AI key missing; never searches) and
`research_agent.claims` (the claims with their sources; never searches).

Research starts from a person in Contacts. A company without a person cannot be researched.

## Recommended option and why

Recommended: **Exa** (`exa`). Search built for AI reading, returns page highlights and its own per-call cost.

**Exa** (`exa`) is recommended: it is a search service built to feed AI models, it returns the relevant passages of
each page with the results, and it reports what each call cost, which the tool passes to your spend limits.

Two alternatives are available. Each uses your own account and key, and none is ever chosen for you:

- **Brave Search** (`brave-search`): a general web search API, $5 per 1,000 searches with $5 of free credit each month.
  Its answer names no cost, so each search is recorded at $0.005.
- **Apify** (`apify`): reads Google results with Apify's Google Search Scraper Actor, one run per search. A page of
  results costs $0.0045, and the tool records the cost Apify names after the run. It is slower than the other two.

If you picked a provider and its key is missing, the tool is `needs_key`, and its actions
answer `needs_key` with the provider's name and sign-up link. It never switches to another paid provider.

## How to get a key

Create an account and an API key with the vendor, then enter it through the secure link ProjectZTR gives you
(never paste a key into a chat):

- Exa: <https://dashboard.exa.ai/>, keys at <https://dashboard.exa.ai/api-keys>
- Brave Search: <https://api-dashboard.search.brave.com/register>, keys at
  <https://api-dashboard.search.brave.com/app/keys>
- Apify: <https://console.apify.com/sign-up>, keys at <https://console.apify.com/settings/integrations>

Summaries also need an AI key for the workspace. Without one the action answers `ai_not_configured` and searches
nothing, so no search money is spent on a result that could not be read.

## Limits

- One search of up to 6 results per company, plus at most one page (the home page); at most 8 claims are kept.
- Each page's text is cut to 3,000 characters before it reaches the model.
- Summaries are cached for 30 days per company domain and workspace.
- Tool limits: 50 per run and USD 0.50 per run (see the install screen).
- Prices (read 2026-12-25): Exa is $7 per 1,000 searches for the auto type this tool uses, and $1 per 1,000 pages of
  highlights: about $0.013 for one company. It has $10 of free credit each month. The tool records the cost Exa names.
- Checking the key: with Exa and Apify it is not a search. Brave Search has no free way to test a key, so each
  successful check is one search ($0.005). It runs when you save the key and when somebody asks for a check, not every
  15 minutes as for other tools, and it counts as money spent.
- An Apify run is sent with a $0.50 charge limit, the smallest its Actor accepts; one search costs at most a cent.

## Risks

- **Wrong or stale facts.** Claims are only as good as the pages found. Each is linked so you can check it before
  you use it in a message.
- **Prompt injection.** A web page can contain text meant to steer the model. The model has no tools and its
  output is limited to a list of claims with links, and unsourced claims are dropped, so the worst case is a
  misleading claim, never an action.
- **Data sent out.** The company domain goes to the search vendor you chose, and page text goes to your AI
  provider. No personal data of the person is sent: only the company domain is searched.
- **Cost.** Every fresh summary is one paid search plus one AI call. The cache and your spend limits bound it.
