# LinkedIn sourcing

Finds people from public, logged-out LinkedIn data, in two ways:

- **Profile search**: people from public profiles (name, title, company, country and the profile URL), as a source
  for the people search.
- **People who engaged with a post**: the people who commented on, or reacted to, one or more LinkedIn posts, with
  the comment text or the reaction. An assistant runs it through `prospect`; the web app shows only the settings
  (Settings, Tools & integrations).

It does not log in to LinkedIn, so it never needs, stores or asks for a LinkedIn cookie, session or password.

Tool id `linkedin-sourcing`, kind `connector`, provides `people.search@1` and `post.engagers@1`, risk `medium`, source
rights `provider_licensed` (the data comes from a licensed provider run, not from your account).

## What it does

### Profile search

- It registers as a people-search source (`people.search@1`): `linkedin_sourcing.source.describe` returns the source
  entry (id `linkedin`, label, rights, provider). It takes part in `people.search@1` like any other provider (see
  Limits). It has no search form of its own: "Search in LinkedIn" as a choice on the B2B directory search is deferred
  by owner decision.
- It searches by job title, country and search words. Any other filter (company website, industry, seniority,
  department, company size) is refused with a sentence that says so, before anything is paid.
- Search results carry a LinkedIn profile URL; profiles without one are dropped. Contact details
  (email, phone) are never returned: use the enrichment step for those.
- One setup form (settings): most profiles per search (default 100, at most 1000), the Apify Actor id,
  the Bright Data dataset id (empty: Bright Data's own LinkedIn people dataset) and the cost limit of one post search.

### People who engaged with a post

Source `post-engagers` of the `prospect` tool ("People who engaged with a post"; mode `search`, results are people,
capability `post.engagers@1`).

1. **Filters**: one or more post links (`linkedin.com/posts/…` or `linkedin.com/feed/update/urn:li:activity:…`, at
   most 50; tracking parameters are removed; profile, company and comment links are refused), who to find
   (`comments`, `reactions` or `both`), the most people per kind (default 100, at most 5,000, split over the posts),
   "also read each profile" (Apify only: the standard profile link and current company, costs more), the cost limit
   (`maxCostUsd`, default the `maxCostUsdPerRun` setting, 5 USD; at most 25 USD) and, optionally, which connection to
   use (`providerId`: `apify` or `harvestapi`).
2. **Price first** (`linkedin_sourcing.engagers.estimate`, read, free, calls no provider): the most people the search
   returns, the estimated cost and the cost limit. An assistant tells the person this before it starts a search.
3. **Search** (`linkedin_sourcing.engagers.search`, effects `write`, `spend`): starts one provider job per kind (two
   for `both`). It goes through the approval gate like every paid action: its ticket carries the same estimate
   (`estimateCost`). The cost limit is split over the jobs; on Apify it is each run's `maxTotalChargeUsd`. When an
   approved ticket carries a budget (`approvedMaxMicros`), the limit is never above it.
4. **Fetch** (`linkedin_sourcing.engagers.refresh`, `write`, `spend`): pages the people found so far into the tool's
   tables. A search whose cost passes its limit is cancelled at the provider, marked `stopped_cost_cap` and keeps
   the people already fetched (`stoppedAtBudget: true` when the approved budget stopped it).
5. **Results** (`linkedin_sourcing.engagers.results`, `linkedin_sourcing.engagers.runs`): one row per person, kind
   and post: name, headline, company (with profile details), what they did ("Commented" or "Reacted (like)"), the
   comment, the post and the profile link. The post's own author, company pages and comments without text are left
   out.
6. **Save** (`linkedin_sourcing.engagers.save`, `write`, calls no provider): saves the chosen people to Contacts
   through `people.create` with the source record (`provider_licensed`), the attestation (`{ attest: true, lawfulBasis }`)
   and the engagement. Core matches people on the LinkedIn profile URL, so a person already in
   Contacts is not added again (`created: false`), and saving the same rows again calls nothing. The comment or
   reaction is kept on the person (`post_engagement`, `post_comment`, `post_reaction`, `post_url`, readable by
   personalization) and as an "Engaged with a post" timeline entry, once per person, kind and post.

## The recommended option: Apify

Recommended: **Apify** (`apify`). Runs a public-profile Actor on your own Apify account; pay per run, no LinkedIn login needed.

Apify runs a public-profile search Actor on your own Apify account, so you pay Apify per run and need
no LinkedIn login. The default Actor id is `harvestapi/linkedin-profile-search`; it is a setting
because Actors change. It costs $0.10 for each page of up to 25 profiles ($4 per 1,000), and every run is sent with
exactly that as its charge limit. Another Actor has a price of its own, so its runs are sent with a 25 USD limit. A
search never fetches more than the "most profiles" setting.

For post engagers Apify runs two named presets (no free Actor id): `post-comments`
(`harvestapi/linkedin-post-comments`) and `post-reactions` (`harvestapi/linkedin-post-reactions`). Both are "No
cookies or account required" Actors. About $2 per 1,000 comments or reactions, $0.001 for a post with none, and $0.002
more per person with profile details (prices read 2026-12-25; paid Apify plans are cheaper).

Alternatives (built, never recommended; nothing switches to them on its own: with no Apify key the tool is
`needs_key` and its actions say so, naming Apify and its signup page):

- **Bright Data** (`bright-data`), profile search only: its ready dataset of public LinkedIn people. It needs an API
  key (https://brightdata.com/cp/start) and money on the account: $2.50 per 1,000 people found, nothing when nobody
  matches. Every search is sent with the most people it may return. Bright Data offers no list of the people who
  commented on or reacted to a post (counts only), so it is not an option for post engagers.
- **HarvestAPI** (`harvestapi`), post engagers only: HarvestAPI's own API (https://harvestapi.io/). Say it plainly:
  HarvestAPI also publishes the two Apify presets, so this is the **same data** through a second account and
  connection path (useful without an Apify account, or when Apify is down), not a second data source. It cannot read
  profiles (no profile details: no company, and reaction rows keep LinkedIn's member-id profile links). One request
  reads 50 to 100 people and costs $0.004 on the Free and Starter plans, less on larger ones (read 2026-12-25). The
  estimate counts the requests a search needs, and the search stops at its cost limit.

Your spend limits count a search on Apify or Bright Data at the most it can cost, from the moment it starts; what you
pay can be less, and your account there shows it. HarvestAPI names no cost in its answers, so each request counts $0.004.

## How to get the key

Create an Apify account (<https://console.apify.com/sign-up>), open Settings, Integrations
(<https://console.apify.com/settings/integrations>), and copy the API token. For Bright Data use the link above and
create a key under Account settings (<https://brightdata.com/cp/setting/users>). For HarvestAPI sign up at <https://harvestapi.io/> and create a key under API keys
(<https://harvestapi.io/admin/api-keys>). Enter keys through the one-time secure link or the key field under
Settings, Tools & integrations; never paste them into chat. One key per vendor: an Apify key saved for another tool is
used here too.

## Limits

- Public data only. A profile that is not public to a logged-out visitor is simply not found.
- An Apify run cannot be counted for free: the "count" is the most the run may fetch, not an exact number. The same
  holds for post engagers: the estimate is an upper bound.
- Two tools provide `people.search@1` (this one and B2B databases). Core resolves a capability per
  workspace in provider order with fallback, so a per-search "LinkedIn" choice on the B2B search form would need a
  way to route one search to this tool. That choice is deferred (owner decision); nothing of it is built.
- Post engagers: at most 50 posts and 5,000 people per kind per search; LinkedIn stops loading reactions after about
  1,200 per post. Replies to comments are not read. Reaction rows without profile details carry member-id profile
  links (`/in/ACoAA…`), which do not match the same person saved under their usual profile link.
- Bright Data takes 5 searches a minute and 120 an hour, and has no way to stop a search that has started.
- The requests follow the vendors' documentation. See Vendor references.

## Risks

- LinkedIn's terms restrict scraping. Public-data collection is the provider's service and your
  responsibility: collect only what you need, keep it to B2B outreach, and honour removal requests.
- People you save to Contacts need the attestation `{ attest: true, lawfulBasis }` (the save step asks for it).
- Someone who reacted to a post did not ask to be contacted: mention the post plainly and keep it relevant.
- A provider can change its output format; the tool drops rows it cannot map instead of guessing.

## Vendor references

Read 2026-12-08; prices, the profile search and Bright Data read again 2026-12-25.

### Apify (presets `post-comments`, `post-reactions`)

- API: `https://api.apify.com/v2`, header `Authorization: Bearer <token>`, through the SDK's `bindApifyPreset`. Calls:
  `POST /v2/actors/harvestapi~linkedin-post-comments/runs?maxTotalChargeUsd=<cap>&timeout=900` (and
  `~linkedin-post-reactions`), `GET /v2/actor-runs/<id>`, `GET /v2/datasets/<id>/items?offset&limit`,
  `POST /v2/actor-runs/<id>/abort`. Egress `api.apify.com`. Errors `{ error: { type, message } }`; 401/403
  `auth_expired`, 402 `quota_exhausted`, 429 `throttled`, 5xx `unavailable`.
- https://apify.com/harvestapi/linkedin-post-comments (build 0.0.39): input `posts`, `maxItems` (per post; 0 = all),
  `postedLimit`, `scrapeReplies`, `profileScraperMode` (`short` | `main`). Row: `type: "comment"`, `id`,
  `linkedinUrl` (comment URL), `commentary`, `createdAt`, `actor { id, name, linkedinUrl, position, author }`,
  `postId`.
- https://apify.com/harvestapi/linkedin-post-reactions (build 0.0.51): input `posts`, `maxItems`,
  `reactionTypeFilter`, `profileScraperMode`. Row: `id`, `reactionType`, `actor { id, name, linkedinUrl, position }`,
  `postId`.
- Pricing (pay per event, FREE/BRONZE/SILVER, effective 2026-11-22): $0.002 per comment or reaction, $0.002 per main
  profile, $0.004 per full profile, $0.001 per post with no result.
- Smallest paid call: one public post, `limit: 1`, one kind, short mode: $0.002 (or $0.001 with none).
- https://apify.com/harvestapi/linkedin-profile-search: input `profileScraperMode: "Short"`, `currentJobTitles`,
  `locations` (names, not codes), `searchQuery`, `maxItems`, `startPage`, `takePages`. $0.10 per search page of up to 25
  profiles, which is also the smallest charge limit it takes. Companies can be given only as LinkedIn company links.

### HarvestAPI direct (`harvestapi`)

- https://docs.harvestapi.io/llms.txt, https://docs.harvestapi.io/linkedin-api-reference/post/post-comments.md,
  https://docs.harvestapi.io/linkedin-api-reference/post/post-reactions.md,
  https://docs.harvestapi.io/platform-api-reference/account/my-api-user.md, https://docs.harvestapi.io/guides/concurrency.md.
- Base `https://api.harvestapi.io`, header `X-API-Key: <key>`. Egress `api.harvestapi.io`.
- `GET /linkedin/post-comments?post=<url>&sortBy=date&page=<n>` and `GET /linkedin/post-reactions?post=<url>&page=<n>`:
  `{ elements: [...], pagination: { totalPages, totalElements, pageNumber, pageSize, paginationToken, hasNextPage } }`;
  elements as in the Apify rows. `GET /users/my-api-user` for the health check.
- Errors: documented 400 `{ error, message }`. No per-minute limit; concurrency per plan (free 1 … Business 40), queue
  of 10 per account.
- Price: the plans on https://harvestapi.io/ ("50-100 items per page/request"): $0.004 per request on Free and Starter,
  $0.0032 on Basic, $0.0023 on Pro, $0.002 on Business.
- Smallest paid call: one `GET /linkedin/post-reactions?post=<public post>&page=1`, $0.004.

### Bright Data (profile search; not used for post engagers)

- https://docs.brightdata.com/api-reference/marketplace-dataset-api/filter-dataset, `…/filter-syntax`,
  `…/get-snapshot-meta`, `…/download-the-file-by-snapshot_id`. Base `https://api.brightdata.com/datasets`, header
  `Authorization: Bearer <key>`, egress `api.brightdata.com`.
- `POST /filter` with `dataset_id`, `records_limit` and `filter` answers `{ snapshot_id }`; `GET /snapshots/<id>` answers
  `status` (`scheduled`, `building`, `ready`, `failed`), `dataset_size` and `cost`;
  `GET /snapshots/<id>/download?format=json` answers the records. `GET /list` is the free key check.
- Errors: 400 wrong filter, 401 key, 402 not enough funds, 422 nobody matches, 429 too many searches. The unit of `cost`
  is not documented: it is read as dollars and never above the price of the records.
- Price: $2.50 per 1,000 records (https://brightdata.com/pricing/datasets). Its LinkedIn people scrapers take profile
  links only, so they cannot find people by job title.
- https://docs.brightdata.com/api-reference/scrapers/social-media-apis/linkedin/posts: one record per post with
  `num_likes`, `num_comments` and a few `top_visible_comments`; no list of the people who reacted or commented.
