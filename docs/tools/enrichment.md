# Enrichment waterfall

Finds a work email for each person, and a job title and phone number when it can. It tries the
cheapest sources first and stops when it has an email address that has been checked.

Tool id `enrichment`, kind `connector`, provides `person.enrich@1`, risk `medium`. Recommended in
the setup wizard for every business profile.

## What it does

For each person it runs these steps in order and stops at the first verified email:

1. **Cache.** A result found for the same name, company domain and LinkedIn URL in the last 90
   days (setting `cacheDays`; 0 turns it off) is reused at no cost.
2. **The company website.** When the scraping tool is active, the tool reads the company's
   home, contact, team and about pages and looks for a personal address that matches the person's
   name (shared inboxes like `info@` are ignored). Without the scraping tool this step is skipped.
   You can turn it off with `siteExtraction`. When Firecrawl or Apify reads the pages, up to 4 pages a person are part
   of the price you see before a run.
3. **The chosen provider** (Icypeas unless you picked another one).
4. **The alternatives you switched on**, in the order you listed them. None run unless you add
   them under the tool settings, and each needs its own key.

When the chosen provider is down, too busy or out of credit, another provider you connected answers in
its place. The steps, the saved sources and the result name the provider that really answered, and the
same person is not looked up there twice. A provider whose account is empty is asked once in a bulk
run, not once per person. If nobody is left to ask, the run ends as failed, keeps what it found, and
can be started again after credits were added.

When a step finds an address that is not verified yet and the verification tool is active, the
address is checked with it. A result on a **catch-all domain** (a domain that accepts every
address) is recorded as `unknown`, never `valid`, and the run moves on to the next step.

Each found value is saved with where it came from. For one person, `enrichment.provenance.list`
shows the field, the value, the provider, the status and when it was found. A found email or phone is added to
the person; a verified email is marked `valid` there, a catch-all one `unknown`.

The web app shows only the settings (Settings, Tools & integrations). An assistant does the work:
`enrichment.bulk_preview` says how many of the chosen people need an address or a check and the most a run
can cost, `enrichment.enrich_bulk` runs it, and `enrichment.enrich` looks up one person. With `providerId`,
`enrichment.enrich` asks that connected provider only: no cache, no website and no alternatives.

Actions (also over REST, CLI and MCP): `enrichment.enrich` (one person), `enrichment.enrich_bulk`
(up to 200 people), `enrichment.bulk_preview`, `enrichment.provenance.list`, and
`enrichment.settings.update` (admins, not listed over MCP).

## Recommended option and why

Recommended: **Icypeas** (`icypeas`). Low cost per found email, with a certainty score so catch-all results stay unverified.

**Icypeas.** It returns a certainty score with each address it finds, so results on catch-all
domains are kept apart from verified ones, and it finds addresses from a name and a company domain,
which is what most imported lists have.

The alternatives, all built in and none recommended: Hunter, Prospeo, LeadMagic, Findymail,
FullEnrich and People Data Labs. People Data Labs returns addresses it has not verified; they stay
`unknown` until the verification tool checks them; on its free plan the addresses are hidden, and a match
still costs a credit. Icypeas and FullEnrich search in the background: a lookup waits up to about 40
seconds. When the search takes longer, the step says so, and the next try within a day reads the same
search instead of paying for a new one.

What one lookup can cost at most, on the providers' smallest paid plans (read on 25 December 2026). All of
them sell credits with a plan, so a lookup uses up credits and takes no extra money:

| Provider | Credits | At most |
|---|---|---|
| Icypeas | 1 for an address found | $0.019 |
| Findymail | 1 for an address found | $0.02 |
| Hunter | 1 for an address found | $0.03 |
| Prospeo | 1 for a match | $0.049 |
| LeadMagic | 1 for a work address, 2 for a personal one | $0.05 |
| FullEnrich | 1 for a work address | $0.058 |
| People Data Labs | 1 for a match with a work address | $0.28 |

Nothing found costs nothing. Phone numbers cost ten times as much at Prospeo and FullEnrich, so this tool
does not ask them for one; Hunter and People Data Labs give one along when they have it. Prices change:
see each provider's site.

## How to get the key

1. Create an account with the provider and copy its API key:
   - Icypeas: <https://app.icypeas.com/signup>, then the [API page](https://app.icypeas.com/bo/api).
   - Hunter: <https://hunter.io/users/sign_up>, then [API keys](https://hunter.io/api-keys).
   - Prospeo: <https://prospeo.io/sign-up>, then the [API page](https://app.prospeo.io/api).
   - LeadMagic: <https://app.leadmagic.io/signup> (it asks for a work email address).
   - Findymail: <https://app.findymail.com/register>.
   - FullEnrich: <https://app.fullenrich.com/signup>, then the [API page](https://app.fullenrich.com/app/api).
   - People Data Labs: <https://dashboard.peopledatalabs.com/signup> (it asks for a work email address), then
     [API keys](https://dashboard.peopledatalabs.com/api-keys).
2. In ProjectZTR, choose the provider in the setup wizard or under tools. You get a one-time secure
   link: open it and paste the key there. Never paste a key into a chat.
3. For an alternative, switch it on in the tool settings. Its key is the vendor key
   `vendor.<vendor>` (for example `vendor.hunter`): a key saved once for that vendor serves it in
   every tool, the waterfall included. A key only for the waterfall can still be saved as
   `enrichment.<provider id>` (for example `enrichment.hunter`); it wins over the vendor key. An alternative that is switched on but has no key is skipped and shown as `needs_key`
   in the run's steps.

Until the chosen provider has a key the tool is shown as needing a key, and its
actions answer `needs_key` with the provider's sign-up page. It never switches to a paid
alternative on its own.

## Limits

- Up to 200 people per bulk run (`perRun`).
- Every paid lookup is checked against your spend limits first (per run, day and month). When a
  limit is reached the run stops and keeps what it found so far; the result says `stopped: budget`.
- A provider that is too busy, down or out of credit is recorded for that person, with what to do about
  it, and the next step is tried.
- People who already have a verified email are skipped unless you choose "Enrich again".
- A lookup needs a first and last name with a company domain, or a LinkedIn profile URL. Icypeas
  searches by name and domain only. Somebody without these is passed over at no cost, and is looked up by a later
  run once you add a company or a LinkedIn address.

## Risks

- **Personal data.** The tool sends names, company domains and LinkedIn URLs to the providers you
  choose and stores what they return. Field sources are included in a person's data export and
  deleted when the person is erased.
- **Spend.** Before a run you see the most it can cost: every lookup and check at the price of the dearest
  provider that may answer, and how much of that is money. With Firecrawl or Apify connected for reading websites, up
  to 4 pages of the company website count for each person: credits at Firecrawl, money at Apify. The lookups and checks
  are credits. When the limit of a run has no room for the website, it is left out and the person is still looked up. Afterwards
  `costMicros` says what it cost, in millionths of a dollar. Credits are counted at the price of the
  provider's smallest paid plan; on a larger plan yours cost less.
- **Accuracy.** An `unknown` address may bounce. The gate blocks `invalid` addresses; it does not
  block `unknown` ones, so check your bounce rate before large sends to catch-all domains.
- **Provider terms.** Some providers limit how their data may be stored or reused. Check their terms
  for your use.
