# B2B databases

Finds the people you want to contact in a licensed B2B database. You describe the audience, the
tool tells you how many people match, you confirm that number, and only then does it fetch them.
Contact details (email, phone) are a separate, paid step you confirm again.

Tool id `b2b-databases`, kind `connector`, provides `people.search@1`, risk `medium`, source rights
`provider_licensed`. Recommended in the setup wizard for `b2b-saas` businesses.

## What it does

The tool is a prospecting source ("B2B directory", source id `b2b`, result kind person). An assistant searches with it
through `prospect` (`estimate`, `start`, `results`, `save`). The web app has no search page; it shows only the settings,
under Settings, Tools & integrations.

1. **Check how many.** The filters (job titles, seniority, department, company websites, industries, company size,
   countries, keywords) go to `b2b_databases.count`. Seniority, department, company size and country are picked
   from lists (the shared vocabulary of the SDK); job titles and industries offer suggestions and take any typed
   value; company websites and keywords are typed. Each provider supports only some of the filters
   (its `filterFields` in tool.json: Icypeas has no seniority or department, Lusha no seniority, Apollo no department
   or industry, Hunter only the company website); the company registers have none and are not offered as search
   providers. A filter a provider cannot use is refused with a sentence that says so, before anything is sent: a search
   is never quietly made wider. An agent may still send a list as a comma-separated string, and a country as a name or
   `UK`: it is stored as its two-letter code, and an unknown country is refused with its name.
   Each provider gets seniority, department, industry and country in its own words, read from its documentation
   (Lusha shows its department list only with a key, so its words are the form's own names). A department or industry a
   provider has no word for is refused by name. The source's `filtersSchemaRef` names `dist/filters.schema.json`,
   which the tool's build writes from the count input; it is not kept in git.
   The answer has the number, whether it is exact (`exact`), the filters as they were understood (`filters`) and the
   price. Counting is free at LeadOcean, Apollo, Icypeas and Hunter, and uses credits at People Data Labs, Prospeo and
   Lusha. A provider that cannot count (Apify, RocketReach) answers with the most a fetch may take (`exact: false`).
2. **Confirm and fetch.** The count also says the most the fetch may cost (`fetchMaxMicros`, the same figure an
   approval ticket carries). The person agrees to the number and the cost; the number goes along as `confirmedCount`,
   and if it does not match nothing starts. A search is started once and fetches at most the `maxRecordsPerRun`
   setting (default 500).
3. **Save to Contacts.** Choose results and save. Every save needs the attestation `{ attest: true, lawfulBasis }`: the person's
   word that they may contact these people for B2B outreach, and the lawful basis. The outcome says how many were saved
   (`counts.created` of them new, the others were already in Contacts) and which could not be saved, with reasons. The
   person's country is saved too, when the provider gave it. `relationship` says how the user knows these people:
   `business_contact` allows campaigns to them, `knows_me` means the user writes to them by hand. The assistant asks
   for it and never guesses; without it nothing about how they may be contacted changes. Each saved person records the search it came
   from, so Contacts can show "From this search". Saving reveals no emails or phones.
4. **Reveal contact details.** A separate paid step, `b2b_databases.contacts.reveal`. It runs the enrichment tool on the
   saved people, so enrichment must be on and have a key. You confirm how many people are revealed, and an approval
   shows the most it can cost. When a spending limit or an empty provider account ends the run early, `left` says how
   many people were not looked up: they stay open for the next reveal.

When the Scoring tool is installed, `scoring.estimate_fit` gives an estimated fit for results that are not saved yet. It
is `null` when the result lacks a fact the rules need; the B2B directory rows carry no industry today, so expect `null`
there for now.

Company registers: the tool declares **Companies House** (UK, free key) and **GLEIF** (company
identifiers, no key) as providers. They are lookups, not people searches, so you cannot choose them as
the tool's search provider. No action looks a company up yet: that waits for a core seam that lets
an action call its own provider through the egress-checked fetch.

Actions (also over REST, CLI and MCP): `b2b_databases.count`, `.search.start`, `.searches.refresh`, `.searches.list`
(with its `runs` list), `.results.list` (`rows` as `ProspectRow`, plus `nextCursor`), `.results.import` (returns a
`SaveOutcome`; input `{ runId, resultIds, attestation, relationship? }`), `.contacts.reveal`, and `.settings.update` (admins, not
listed over MCP). `.search.start` pages the people in once itself at a provider that answers at once (up to 20 pages of
100; more, or a throttled page, leaves it running); Apify collects in the background. A started search moves forward on
the server about every minute, within the cost confirmed at start. `.searches.refresh` (input `{ searchId }` or `{ runId
}`) fetches what the provider has found sooner; it is a paid step within the same maximum. "Search in LinkedIn" as a
choice on this search form is not available (deferred); LinkedIn is its own tool.

## Choosing the provider per search

Several providers can be connected at once (Settings, Tools & integrations, or `tools.connect`). `b2b_databases.count`
takes an optional `providerId` (`prospeo`, `lusha`, ...; or `<toolId>/<providerId>` for another tool's provider): the
count then runs at that connected provider only, with no fallback, and a provider that is not connected answers
`tool_inactive`. Without `providerId` the tool's default connection answers, falling back to the others in order. The
provider that actually answered is stored on the search (`provider` in the view), `search.start` fetches at that same
provider (never a different one), and every result row records it too (`provider` in `results.list`'s `results`;
migration `0002_result_provider.sql`; rows saved before it show their search's provider). A provider that cannot size an
audience (RocketReach, Apify, or one answering "count not available") stores the most a fetch may take (`maxRecordsPerRun`),
marked `exact: false`, without a paid call.

## Recommended option and why

Recommended: **LeadOcean** (`leadocean`). Largest free start with API access of the choices here: 1,000 records.

**LeadOcean.** It covers people and company search in one place. Counting is free, and each person fetched uses one
record of the plan.

Alternatives, all built and none recommended (nine people-search options in all, counting the three Apify
presets; Hunter is a tenth for one company website):

- **Apollo** (`apollo`). Your own key only: Apollo's terms do not allow giving other people access through your
  key. A search uses no Apollo credits (free plan up to 600 searches a day, paid plans up to 50,000), and returns
  first names, titles and company names only: no last name, email, LinkedIn URL, website or phone. Such a person
  cannot be saved to Contacts, because nothing identifies them. Use Apollo to see who is there, and another provider
  to fetch people.
  Apollo keys are scoped: when you create the key (Settings, Integrations, API Keys), select
  `api/v1/mixed_people/api_search` or turn on "Set as master key". A key without it signs in but gets 403 on
  search, and Connect says so. Apollo also requires a free account to be registered with a work email address.
- **People Data Labs** (`people-data-labs`). Licensed data. One credit per person returned, about $0.28 on its Pro
  plan, so 100 people cost about $28. A count uses one credit.
- **Prospeo** (`prospeo`, same key as the enrichment tool's Prospeo). Many filters; one credit per page of up to
  25 people, so sizing an audience uses one credit; a page repeated within 30 days is free.
- **Icypeas** (`icypeas`, same key as the enrichment tool's Icypeas). Counting is free; 0.02 credit
  per person. It has no seniority or
  department filter: a search that asks for one is refused before anything is sent.
- **Lusha** (`lusha`, API v3). At most one credit per person returned, about $0.12; a count is one smallest page (up
  to 10 credits), and its total is not always exact.
- **RocketReach** (`rocketreach`). Searching uses no lookup credits on RocketReach API plans, but RocketReach
  cannot count an audience first: the count shows the most a fetch may take.
- **Apify** (`apify`), three named presets chosen in the settings (`apifyPreset`; never a free Actor id):
  - **Leads Scraper** (`leads-scraper`, default, peakydev/leads-scraper-ppe): people with work emails, about $1.70 per
    1,000, at least 100 people per search.
  - **Leads Finder** (`leads-finder`, code_crafter/leads-finder): people with work emails, about $2 per 1,000, $0.50 at
    the least. It asks for full access to your Apify account, so Apify refuses it until you approve it once in the
    Apify Console; the refusal shows the link. Leads Scraper needs no approval at Apify, which is why it is the default.
  - **LinkedIn profile search** (`linkedin-profiles`, harvestapi/linkedin-profile-search): public profiles, no
    LinkedIn login and no emails, about $8 per 1,000.
  An Actor run cannot be counted, so the number shown is the most the run will fetch, and the table says so. Each
  run is started with its own limit (what the search may cost at most, never above $25), which Apify keeps, and stops
  after 15 minutes. An install saved before presets keeps its `apifyActorId` only when it names one of these Actors;
  otherwise it gets the default.
- **Hunter** (`hunter`). Domain search only: it lists the people it knows at one company website, so the search
  needs exactly one company domain and no other filter. Counting is free; one credit per 10 people. A free plan shows
  the first 10 people.
- **Companies House** (`companies-house`) and **GLEIF** (`gleif`): company registers, not people searches
  (see the note above); declared but not usable as the search provider.

## How to get the key

1. Create an account with the provider and copy its API key:
   - LeadOcean: <https://leadocean.io> (key: <https://app.leadocean.io/keys>)
   - People Data Labs: <https://dashboard.peopledatalabs.com/signup> (key: <https://dashboard.peopledatalabs.com/api-keys>)
   - Apollo: <https://app.apollo.io/#/signup> (key: <https://developer.apollo.io/#/keys>)
   - Hunter: <https://hunter.io/users/sign_up> (key: <https://hunter.io/api-keys>)
   - Apify: <https://console.apify.com/sign-up> (key: <https://console.apify.com/settings/integrations>)
   - Prospeo: <https://prospeo.io/sign-up> (key: <https://app.prospeo.io/api>)
   - Icypeas: <https://app.icypeas.com/create-account> (key: <https://app.icypeas.com/bo/api>)
   - Lusha: <https://auth.lusha.com/signup> (key: <https://dashboard.lusha.com/api/manage-api-keys>)
   - RocketReach: <https://rocketreach.co/signup> (key: <https://rocketreach.co/account?section=nav_gen_api>)
   - Companies House (company register, no action uses it yet): <https://developer.company-information.service.gov.uk/get-started>
     (key: <https://developer.company-information.service.gov.uk/manage-applications>).
   - GLEIF (no key needed, no action uses it yet): <https://www.gleif.org/en/lei-data/gleif-api>.
2. Give the key to the tool through the one-time link your assistant gives you, or in Settings, Tools & integrations.
   Never paste a key into a chat. Without a key the tool shows "needs a key" and
   its actions answer `needs_key` naming the provider and its sign-up link. It never falls back to a
   paid alternative.

Prices: each provider's price is in `tool.json` with the sum behind it (read on 2026-12-25), and the page shows the most
a search can cost before it starts. Apify is paid in money. LeadOcean, People Data Labs, Prospeo, Icypeas, Lusha and
Hunter are paid out of your plan's credits: the dollars shown are what those credits cost on the dearest normal plan.
Apollo, RocketReach and the registers charge nothing for a search. Where the provider says what a call really took
(LeadOcean, Prospeo, Lusha, Hunter, Apify), that is what is written down. If your plan is cheaper or dearer, set your own
price per person (`estimatedCostPerRecordUsd`, saved for one connection); left empty, the list price counts.

## Limits

- At most `maxRecordsPerRun` records per search (default 500, up to 5000) and 500 people per save
  call, 50 per reveal.
- A search whose cost passes twice the estimate is stopped and keeps what it fetched.
- Spend is also capped by the tool's per-run cost limit and your workspace budget.
- Hunter takes one company domain per search; Apify and RocketReach counts are upper bounds; Icypeas refuses
  seniority and department filters; Prospeo serves at most 25,000 people per query, RocketReach 10,000.

## Risks

- **Personal data.** You are saving named people from a third party to Contacts. The save form asks you to
  confirm your right to contact them and a lawful basis (`{ attest: true, lawfulBasis }`), and stores them with each person. Check the
  rules for the countries you target.
- **Cost.** Records are billed per person returned. Confirm the count, lower `limit`, and keep the cost
  estimate close to your plan's real price.
- **Apollo** terms: use only your own key, for your own CRM.

## Vendor references

Read 2026-12-25.

- **LeadOcean**: <https://api.leadocean.io/openapi.json>, <https://api.leadocean.io/llms-full.txt>,
  <https://leadocean.io/docs/search>. `POST https://api.leadocean.io/v1/people/search` with the filters at the top level
  of the body, up to 100 per page, next page by `cursor`; `count: true` with `limit: 1` counts for free;
  `GET /v1/account` (free, the key check); header `x-api-key`. `meta.credits` is what an answer billed, and
  `meta.unsupportedFilters` names filters that were not applied (the search is then refused). Errors 400, 401, 402
  (free records used up), 403 (the key lacks the right, or the account is suspended), 429 with `Retry-After`, 503.
- **People Data Labs**: <https://docs.peopledatalabs.com/docs/reference-person-search-api>,
  <https://docs.peopledatalabs.com/docs/errors>. `POST https://api.peopledatalabs.com/v5/person/search`; header
  `X-Api-Key`. Countries go by name (`location_country`). 404 means nobody matches and costs nothing; 402 means the
  plan's credits are used up; 429.
- **Hunter**: <https://hunter.io/api-documentation/v2>. `GET https://api.hunter.io/v2/email-count` (free) and
  `/domain-search`; header `X-API-KEY`; `X-Credits-Used` in the answer is the real cost. 401 wrong key, 403 too many
  requests, 429 the plan is used up.
- **Apollo**: <https://docs.apollo.io/reference/people-api-search>, <https://docs.apollo.io/reference/rate-limits>.
  `POST https://api.apollo.io/api/v1/mixed_people/api_search`, header `x-api-key`, filters as query parameters
  (`name[]`), up to 100 per page and 500 pages; `total_entries` and `people`. 0 credits. Errors 401, 403, 422,
  429 (with `retry-after`). Rate limits per minute/hour/day: Free 50/200/600; Basic and Professional
  200/400/2,000; Organization 200/600/6,000; search on paid plans up to 50,000 a day. Smallest call: one search,
  `per_page=1`, 0 credits. Key check (1.6.1): `GET /api/v1/auth/health` answers 200
  `{"healthy":true,"is_logged_in":false}` for any key, a wrong one or none (seen 2026-12-10), so the check
  requires `is_logged_in: true`; a 403 from search is `ENDPOINT_ACCESS_DENIED` (key scope or plan,
  <https://docs.apollo.io/docs/create-api-key>), a 401 is `API_KEY_INVALID`.
- **Prospeo**: <https://prospeo.io/api-docs/search-person>, <https://prospeo.io/api-docs/filters-documentation>,
  <https://prospeo.io/api-docs/rate-limits>, <https://prospeo.io/api-docs/authentication>.
  `POST https://api.prospeo.io/search-person` (`{ page, filters }`, 25 per page), `GET /account-information`
  (free, the key check); header `X-KEY`. Errors are HTTP 400 with `error_code` (`INVALID_API_KEY`, `NO_RESULTS`,
  `INSUFFICIENT_CREDITS`, `INVALID_FILTERS`, ...) and 429. Smallest call: the free account check, then one page
  (1 credit).
- **Icypeas**: <https://api-doc.icypeas.com/reference/find-people>, <https://api-doc.icypeas.com/openapi.json>,
  <https://api-doc.icypeas.com/rate-limits>. `POST https://app.icypeas.com/api/find-people/count` (free) and
  `/find-people` (token paging, size 1-200); header `Authorization: <key>` (no scheme). Validation and credit
  errors are HTTP 200 `success: false`; 401; 429. Rate limits 30/s (search), 10/s (count). Smallest call: the free
  count, then one person (0.02 credit).
- **Lusha**: <https://docs.lusha.com/api-reference/prospecting/prospecting-contacts.md>,
  <https://docs.lusha.com/api-reference/account/usage.md>. `POST https://api.lusha.com/v3/contacts/prospecting`
  (page 0-1000, size 10-100), `GET /v3/account/usage` (key check); header `api_key`. Errors 400, 401, 402
  (credits), 403 (account or V3 not enabled), 429. 25 requests a second. Smallest call: one page of 10 (up to 10
  credits).
- **RocketReach**: <https://docs.rocketreach.co/reference/people-search-api>,
  <https://docs.rocketreach.co/reference/rate-limits>. `POST https://api.rocketreach.co/api/v2/person/search`
  (`start` 1-10,000, `page_size` 1-100), `GET /api/v2/account/` (key check); header `Api-Key`. No total in the
  answer. Errors 400, 401, 403, 429 and 503 with `Retry-After`. Smallest call: the account check, then one search
  with `page_size: 1` (plan search quota, no lookup credits).
- **Apify presets**: <https://apify.com/code_crafter/leads-finder>, <https://apify.com/peakydev/leads-scraper-ppe>,
  <https://apify.com/harvestapi/linkedin-profile-search>; input schemas from
  `https://api.apify.com/v2/acts/<actor>/builds/default`. Apify API v2, `Authorization: Bearer`, run, status,
  dataset and abort calls; errors `{ error: { type, message } }`, 429 throttled. Smallest calls: Leads Finder limit
  1 about $0.022, with a limit of at least $0.50; Leads Scraper about $0.18 (100-lead minimum); LinkedIn profiles limit
  1 about $0.104; the key check (`GET /users/me`) is free.
