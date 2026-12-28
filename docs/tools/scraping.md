# Scraping engine

## What it does

Reads public web pages and keeps what it found: the page title, the main text (menus, scripts and footers are
stripped) and the links on the page. Other tools use it through the `page.fetch@1` capability, for example to
research a prospect's company before writing to them. You can use it directly too:

- `scraping.fetch` with `{ url, render?, maxAgeHours?, providerId? }` fetches one page. A copy fetched less than
  `maxAgeHours` ago (default 24, `0` to always fetch) is returned from the cache without fetching again. `providerId`
  (`builtin`, `firecrawl` or `apify`) reads the page with that connection only, for example when the built-in reader
  found an empty page.
- `scraping.fetch_person_website` with `{ personId }` fetches the home page of the website of the person's company
  (the domain on their primary company).
- `scraping.website` with `{ personId }` shows the last fetched copy of that website. It never fetches. The
  answer has the page, its title, a short excerpt of the text, the HTTP status, the number of links, which option
  fetched it and when. The web app does not show it.

Before a page is fetched the action says what it can cost: nothing for a kept copy or the built-in reader, else the
price of one page. A fetch announced as free stays free: it is never passed on to a paid connection. The text of a page
is not turned into contacts; it is for research and for writing messages.

The last copy of each URL is kept per workspace in the tool's own table (`tool_scraping.page_cache`).

## Recommended option and why

Recommended: **Built-in (plain HTTP)** (`builtin`). Free, no key needed: reads plain web pages, honours robots.txt and refuses private addresses.

**Built-in (plain HTTP)** is recommended: it is free, needs no account and no key, and runs on your server. It
reads ordinary web pages over HTTP or HTTPS with Mozilla Readability. It does not run a browser, so pages that
only show their content after JavaScript runs come back mostly empty; asking the built-in option to render
(`render: true`) is refused with `invalid_input` instead of returning a half-empty page.

Two alternatives are available for pages that need a browser. Both use your own account and key, and both cost
money per page on the vendor's plan:

- **Firecrawl** (`firecrawl`): renders the page on Firecrawl's servers and returns it as Markdown with its links. One
  page is one credit; a PDF costs one more credit for each page read, at most 10 pages. 1,000 credits a month are free.
- **Apify Website Content Crawler** (`apify`): runs the `apify/website-content-crawler` actor for one page; with
  `render: true` it uses a browser crawler, otherwise a plain HTTP one. Apify bills the computer time of the run: at most
  about $0.05 a page, because a run is stopped after 90 seconds.

Choosing an alternative is always explicit. If you pick one and its key is missing, the tool is `needs_key` and
its actions answer `needs_key` with the sign-up link; it never switches to another paid option on its own.

## How to get a key

None for the built-in option. For an alternative, create an account and an API key with the vendor, then enter it
through the secure link ProjectZTR gives you (never paste a key into a chat):

- Firecrawl: sign up at <https://www.firecrawl.dev/signin/signup>, then copy the API key from
  <https://www.firecrawl.dev/app/api-keys>.
- Apify: sign up at <https://console.apify.com/sign-up>, then copy the personal API token from Settings,
  API & Integrations.

## Limits

- One page per call; no crawling of a whole site.
- Built-in: at most 5 redirects, 2 MB of page body and 20 seconds per request; HTML and plain text only (a PDF or
  an image is refused). Text is capped at 100,000 characters and links at 200 per page.
- A site that answers 429 makes the call fail with `throttled` and the wait the site asked for (`retryAfterMs`).
- Tool limits: 200 pages per run, 2,000 per day (see the install screen).
- Firecrawl gets 45 seconds for a page. Apify starts a run for every page, so it is slow: up to two minutes.
- Prices (read 2026-12-25): the tool counts the credits Firecrawl says a page used, and records the cost Apify names
  after the run. A run that found nothing still costs what Apify charges for it.

## Risks

- **Server-side request forgery.** A page URL, or a redirect it answers with, could point at your own server or
  private network. The tool refuses private, loopback, link-local, carrier-grade NAT, multicast and cloud
  metadata addresses (IPv4 and IPv6, including IPv4-mapped forms), names such as `localhost` or `*.internal`, URLs
  with credentials and every scheme but http and https. Redirects are followed one hop at a time and every hop is
  checked again before it is requested; core's egress layer then checks the address each name resolves to and
  connects only to that address.
- **Site rules.** The built-in option reads `robots.txt` of every site it visits (redirect targets included) and
  does not fetch a page the rules disallow for `ProjectZTR-Scraper` or for all crawlers. A `robots.txt` that cannot
  be read because of a server error is treated as "disallow everything", as RFC 9309 says. A missing one (404)
  allows everything. The Apify option asks the actor to respect `robots.txt` as well; Firecrawl applies its own
  policy.
- **Terms and data.** Only fetch pages you are allowed to read. The cache stores public page text, not personal
  data of the people in your CRM; it is scoped to the workspace by row-level security.
- With Firecrawl or Apify, the URL you fetch is sent to that vendor.
