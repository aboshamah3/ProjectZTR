# Tool authoring

A tool is a package that adds a capability (verification, personalization, a data source) to ProjectZTR. It declares
what it provides, which providers it can use, what actions it exposes, and what its panels show. Core reads the
manifest, runs the migrations, loads the entry, and the web app renders the panels from data. Tools never ship
UI code.

## Where tools live

ProjectZTR has two repositories. The program is in **ProjectZTR**; the tools are in **`projectztr-modules`**, one folder per
tool. To work on a tool, the repository `projectztr-modules` goes into the folder `tools/` inside ProjectZTR: all paths and
commands below assume that, because a tool is built with the shared packages (`@ztr/sdk`, `@ztr/db`, ...) and runs in core.

```sh
pnpm tools:checkout                      # tools/ at the commit this version of ProjectZTR names
git -C tools switch -c my-change         # a branch for your work
pnpm install && pnpm tools:build
```

Run `pnpm tools:checkout` again after you updated ProjectZTR. It moves `tools/` only when nothing can be lost: it stops
at uncommitted changes and at commits that are on no branch. For a fork, give its address: `pnpm tools:checkout <address>`.
A change in a tool is a pull request to `projectztr-modules`; its `docs/tools/<id>.md` page and its entries in `registry/`
are one to ProjectZTR.

How a tool reaches a user:

1. A release of `projectztr-modules` carries the new packages and a signed list of every version released so far, each
   with its address and SHA-256 (`pnpm tools:release`).
2. A running ZTR that downloads its modules finds that list by itself, about once a day. A newer version of an installed
   module appears on its Updates card and is installed when a person says so. No new ProjectZTR is needed.
3. A release of ProjectZTR takes over one such list as its own (`pnpm tools:pin`, `registry/pinned/`): what a new
   installation starts with.
4. When somebody installs or updates the tool, core downloads that one package and checks it against the list.

**A released version never changes.** A changed tool, or a change in a shared package that is part of its bundle, needs a
new version number, or the release stops. Core keeps the installed folder of a version, checks its package against the
checksum in the list, and older installations and restored backups look for their version at the address it had first.

**What an older ZTR sees.** An entry in the list describes the newest version of the tool. A version for another tool API
(`coreApi`) than that one carries its own description in `meta`: name, summary, what it provides, providers and category,
without logos. A ZTR that can only run that older version shows this description, not the newest one's.

An image can also hold every package, for use without internet (`ZTR_TOOLS=bundled`); while the tools have no published
release, every build does. Such a build, and a server with its own list, does not look for a newer one. Details: [registry/README.md](../registry/README.md) and
[install.md](install.md#tools-inside-or-downloaded).

## Our pick

`recommended` and `recommendedReason` say two different things. `recommended` is the default at install. A
`recommendedReason` marks our pick on the Tools page: the line is shown with "Our pick" and must be true and name
quality or cost. A shown group has at most one pick (VoyCiv is part of the Cold Email module, `sequencers`, and
shown in its group), and a group with a single card shows none. For a new tool, say in the pull request which pick it
has, or that it has none. A tool's recommended section in `docs/tools/<id>.md` states the reason word for word.

## Start a tool: the generator

```sh
node scripts/new-tool.mjs <id> [--name "<Name>"] [--provider <id> --mode code|api] [--capability <cap>]
pnpm install --offline --no-frozen-lockfile     # adds the new package to pnpm-lock.yaml
pnpm --filter @ztr/tool-<id> typecheck
```

It copies `tools/_template/` to `tools/<id>/` and fills in the placeholders. It refuses an id that does not
match `^[a-z][a-z0-9-]{1,40}$` and a directory that already exists.

- `--provider <id>` sets the id of the single provider (default `builtin`). Use the id pinned in
  `registry/recommended.json`, so that the scaffold and the catalogue agree from the start.
- `--mode code` (the default) gives a `code` provider with no key and no egress. `--mode api` (needs
  `--provider`) gives an `api` provider: `auth.type: api_key`, placeholder `egress` and `signupUrl` in
  `tool.json`, `kind: connector`, and a `jsonApi` client in `src/provider.ts`. Replace `API_BASE`, the auth scheme, the
  egress host and the sign-up URL with the vendor's.
- `--capability <name@major>` goes into `provides`. Implement it under the provider's `capabilities` with the
  signature from `packages/sdk/src/capabilities.ts`.
- `--name` sets the display name (default: the id in sentence case).

The scaffold holds `package.json` (`@ztr/tool-<id>`), `tsconfig.json`, `tsup.config.ts`,
`LICENSE`, `NOTICE`, `tool.json` (one provider, marked `recommended`), `settings.schema.json`,
`src/index.ts` (an example `<id>.ping` read action, with `-` replaced by `_` because action ids allow no
`-`), `src/provider.ts`, `DONE.md` and a `.draft` marker. `tools/_template` itself is
not a workspace package (`'!tools/_template'` in `pnpm-workspace.yaml`), so turbo, typecheck and the build
never see it.

## Draft marker

A tool directory that holds a `.draft` file is not published: `registry/build.mjs` skips it (and every
directory whose name starts with `_`), so it stays `status: planned` from its `registry/planned.json` entry.
Delete `.draft` when every box in `DONE.md` is ticked; the next `pnpm tools:build` then packs it, and the
tool's entry should leave `planned.json`.

## Tool definition of done

Every new tool (the generator puts this list into its folder as a checklist, `DONE.md`):

1. `tools/<id>/tool.json` validates; one provider is `recommended`; `signupUrl` set for every `api` provider.
2. Each provider implements `check` and the tool's capability; every network call goes through `ctx.fetch`
   (egress-checked) and reports `ctx.usage`.
3. Actions declared with correct effects; `spend` and `outbound` actions respect budgets and the gate.
4. Tool tables have `workspace_id`, forced RLS and the standard policy; otherwise core refuses to
   install the tool (see [Trying a tool](#trying-a-tool)).
5. Panels declared for every place where the tool shows something.
6. Each provider answers in plain words when the service refuses the key (401), says "too many requests" (429, with
   `Retry-After`), cannot be reached, or sends something that cannot be read. No message repeats the key.
7. `pnpm tools:build` publishes `registry/packages/<id>-<version>.tgz`; the entry leaves `registry/planned.json`;
   `STARTER_SETS` and `TOOL_REASONS` updated if the row says so.
8. `docs/tools/<id>.md`: what it does, the recommended option and why, how to get the key, limits, risks.

**What a check costs.** `check` runs when a key is saved, when somebody asks, and every 15 minutes for every active
connection, so it must be free: ask for an account, a balance or a list, never for a search. Only when the vendor has
nothing free, set `checkCost: { maxMicros, basis? }` beside `check`. Core then leaves a working connection out of the
check every 15 minutes, and counts each check that passes or runs out of time as money spent: what it reported with
`ctx.usage`, or `maxMicros` when it reported nothing. Brave Search in `tools/research-agent` is the example.

**Test call (`probe`, optional).** Besides `check` (does the key sign in), a provider may declare
`probe: { cost, run }` (`ProviderProbe` in `@ztr/sdk`): one small real request that proves the key can do real
work, run after a passing check. `cost` is `'free'` or `{ maxMicros, basis? }`. Declare `'free'` only when the
call never bills; a free probe runs on every connect and every `tools.check`. A paid probe runs only from
`tools.check` with `deep: true`, behind the spend gate (a key or agent gets `approval_required` with `maxMicros`
on the ticket; operator keys included), and reports its real cost with `ctx.usage`. Keep it to the smallest
billable unit and set `maxMicros` to that unit's most. Details for callers:
[mcp.md](mcp.md).

## Provider helpers

- **`jsonApi(ctx, { base, auth, headers?, timeoutMs?, label? })`** (`@ztr/sdk`): typed `get`/`post`/`put`/
  `patch`/`delete` over `ctx.fetch`. `auth` is `bearer`, `header` (`name`, optional `prefix`), `basic`, `query`
  (`name`) or `none`; the key comes from `ctx.secret()` (missing key: `needs_key`). Errors are mapped once for
  every vendor: 401/403 `invalid_credentials`, 429 `throttled` with `details.retryAfterMs` from `Retry-After`,
  5xx, network failures and malformed JSON `unavailable`, 404 `not_found`, other 4xx `invalid_input`. Messages
  never carry the key, the URL or the response body. Use it for every `api` provider instead of raw `fetch`.
- **`apifyCapability(actorId, mapInput, mapItem, options?)`** (`@ztr/sdk/providers/apify`): an async
  capability (`start`/`status`/`cancel`) bound to one Apify Actor, built on `createApifyCapability`. Every call
  goes through `ctx.fetch`; `mapItem` returns `null` to drop an item. Declare the Apify API host in `egress`.
- Report every billable call with `ctx.usage({ costMicros, units?, unit? })`, so budgets and the breaker see it.

## Public egress and webhook verifiers

Both are added by the PE0-D work (gate, ingress and egress); see `docs/security.md` and the manifest schema
for the exact rules.

- **`"public:*"`** as a provider `egress` entry (that exact token) lets `ctx.fetch` reach any public http or
  https host. Every hop, redirects included (at most 5), is re-checked against the private, loopback,
  link-local and cloud-metadata blocks, and the connection goes to the checked address. It is allowed only for
  a `mode: code` provider or a tool with a user-configured base-URL setting. Otherwise list exact hosts.
- **`webhooks[].verify`** names how core verifies an inbound webhook before it stores the receipt and emits
  `webhook.received`: `hmac-sha256` (generic), `hub-signature-256` (Meta), `stripe-signature`,
  `telegram-secret-token`, `calendly-signature`, `retell-signature` and `svix`. Comparison is constant-time, with
  a timestamp tolerance where the scheme signs one. A tool never verifies signatures itself.

## Trying a tool

The tests of ProjectZTR and of the tools are not published. They live in our private repository, and we run them for every
change that is sent in. What you can do yourself:

- Build and check: `pnpm tools:build`, then `pnpm --filter @ztr/tool-<id> typecheck`.
- Run it: build a ZTR with your tool inside, `ZTR_TOOLS=bundled ./install.sh --build --address localhost`, install the tool
  in Settings, Tools & integrations, and connect it with your own key. Delete the `.draft` marker first, or the build
  leaves the tool out. Use a ZTR that holds nothing you need.
- Never put a key into the source, also not a made-up one that looks real: the checks on GitHub search for them.
- Migrations: core applies `migrations/*.sql` into the schema `tool_<id>` and refuses the install when a table breaks the
  rules: a `workspace_id text not null` column, row-level security enabled and forced, exactly one policy for `ztr_app`,
  the standard tenant policy, `workspace_id` in every unique index, and nothing outside the tool's schema. Core's event
  trigger `ztr_force_rls` enables and forces row-level security on any `tool_*` table with a `workspace_id` by itself.

## Package layout

A package is a gzip tar named `<id>-<version>.tgz`. Its root may hold only:

```
tool.json            the manifest, validated with ManifestV1 from @ztr/sdk
dist/index.js          the entry named in the manifest
settings.schema.json   optional JSON Schema for settings, referenced from the manifest
migrations/NNNN_*.sql  optional SQL, applied into the tool's own schema
prompts/*.md           optional prompt files
LICENSE, NOTICE
```

Source tools live in `tools/<id>/` (TypeScript built with tsup). `pnpm tools:build` builds them, runs
`ztr tool pack` into `registry/packages/` and writes `registry/index.json` (see `registry/README.md`).
Keep `metafile: true` in `tsup.config.ts`: from it the build writes every bundled npm package, with its licence
text, below your own words in the packed `NOTICE`. It stops on a package without a licence text, or with a
licence that `pnpm licences:check` refuses (`registry/notices.mjs`).
Core installs from the registry into `ZTR_DATA_DIR/modules/<id>/<version>/` (the directory keeps its pre-rename name). Install, upgrade and uninstall
run under a per-tool advisory lock and roll back (schema, files and rows) on failure.

## Manifest reference

Generated from `packages/sdk/tool.schema.json` (regenerate the schema with `pnpm --filter @ztr/sdk gen:schema`;
the schema comes from `ManifestV1`). `[]` marks array items.

| Field | Type | Required | Notes |
|---|---|---|---|
| `manifestVersion` | const `1` | yes |  |
| `id` | string | yes | pattern `^[a-z][a-z0-9-]{1,40}$` |
| `name` | string | yes | non-empty |
| `summary` | string | yes | non-empty |
| `version` | string | yes | pattern `^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$` |
| `coreApi` | string | yes | non-empty |
| `kind` | `embedded` \| `connector` \| `hybrid` | yes |  |
| `license` | string | yes | non-empty |
| `provides` | array | yes |  |
| `providers` | array | yes | at least 1 |
| `providers[].id` | string | yes | pattern `^[a-z][a-z0-9-]*$` |
| `providers[].name` | string | yes | non-empty |
| `providers[].mode` | `code` \| `api` \| `sidecar` | yes |  |
| `providers[].auth` | object | no |  |
| `providers[].auth.type` | `api_key` \| `none` | yes |  |
| `providers[].auth.credentialSchema` | object | no | fields may carry `x-options`, see [Fields that offer choices](#fields-that-offer-choices) |
| `providers[].egress` | array | yes |  |
| `providers[].image` | string | no | pattern `@sha256:[0-9a-f]{64}$` |
| `providers[].memoryMb` | integer | no |  |
| `providers[].risk` | `low` \| `medium` \| `high` | no |  |
| `providers[].license` | string | no |  |
| `providers[].requires` | array | no |  |
| `providers[].vendor` | string | no | lowercase slug `^[a-z][a-z0-9-]*$`; default: the provider's id. Providers of one vendor share one key (credential `vendor.<vendor>`) |
| `providers[].recommended` | boolean | with several providers, exactly one | the default at install |
| `providers[].recommendedReason` | string | no | marks **our pick** of the tool's Tools page group and is the reason shown with it, at most 120 chars; see [Our pick](#our-pick) |
| `providers[].keyUrl` | https URL | no | direct API-key page of the vendor; the provider card prefers it over `signupUrl` |
| `providers[].bestFor` | string | no | one line for the provider card, at most 120 chars |
| `providers[].priceNote` | string | no | one line for the provider card, at most 120 chars |
| `providers[].tagline` | string | no (every bundled tool declares it) | one plain line on the card, verb first; at most 80 chars, 36 to 44 in our own tools |
| `providers[].pricing` | object | no (every bundled tool declares it) | what each call may cost; see [Prices per provider method](#prices-per-provider-method) |
| `providers[].pricing.default.maxUsd` | number ≥ 0 | yes | the most one call of any method without its own entry may cost, in USD; `0` is free |
| `providers[].pricing.methods.<method>.maxUsd` | number ≥ 0 | no | the most one call of that capability method (`start`, `status`, `count`, `cancel`, …) may cost |
| `providers[].pricing.billing` | `money` \| `credits` \| `none` | no (our own tools on `^2.1.0` declare it) | what the calls are paid with; absent: `money`. `none` needs every price to be 0 |
| `providers[].pricing.note` | string | no | at most 300 chars: where the prices come from (price list, plan) and, in plain words, what is assumed |
| `providers[].filterFields` | array | no | at most 40 property keys of the prospecting filters schema this provider supports; absent: all |
| `entry` | string | yes | non-empty |
| `settings` | object | no |  |
| `settings.$ref` | string | yes |  |
| `migrations` | string | no |  |
| `prompts` | string | no |  |
| `risk` | `low` \| `medium` \| `high` | yes |  |
| `sourceRights` | `user_attested` \| `first_party` \| `provider_licensed` | no |  |
| `limits` | object | no |  |
| `limits.default` | object | yes |  |
| `limits.default.perDay` | integer | no |  |
| `limits.default.perRun` | integer | no |  |
| `limits.default.maxCostUsdPerRun` | number | no |  |
| `events` | object | no |  |
| `events.emits` | array | yes |  |
| `events.consumes` | array | yes |  |
| `events.timeline` | array | no | see [Person timeline](#person-timeline-eventstimeline) |
| `events.timeline[].type` | string | yes | must be in `events.emits`; no duplicates |
| `events.timeline[].title` | string | yes | 1-200 characters; `{{field}}` from the payload |
| `events.timeline[].icon` | string | no | 1-50 characters |
| `events.timeline[].link` | `inbox` \| `campaign` \| `deal` | no |  |
| `webhooks` | array | no |  |
| `webhooks[].slug` | string | yes | non-empty |
| `webhooks[].verify` | const `hmac-sha256` | yes |  |
| `actions` | array | yes |  |
| `actions[].id` | string | yes | non-empty |
| `actions[].title` | string | yes | non-empty |
| `actions[].effects` | array | yes |  |
| `actions[].mcp` | `listed` \| `hidden` | no |  |
| `ui` | array | yes |  |
| `ui[].slot` | a hub slot, see [Panel slots](#panel-slots) | yes |  |
| `ui[].tab` | `{ id, title }` | no | panels with the same `tab.id` in one slot share a tab |
| `ui[].group` | `data` \| `outreach` \| `deals` | no | `person.detail.tabs` only |
| `ui[].warning` | string | no | at most 240 characters |
| `ui[].id` | string | yes | pattern `^[a-z][a-z0-9-]*$` |
| `ui[].title` | string | yes | non-empty |
| `ui[].view` | one of | yes |  |
| `wizard` | object | no |  |
| `wizard.recommendedFor` | array | yes |  |
| `wizard.order` | integer | no |  |

Field notes:

- `kind`: `embedded` (code in the package), `connector` (talks to something outside), `hybrid` (both).
- `provides`: capabilities as `name@major`, for example `email.verify@1`. One provider is active per capability.
- `providers[].mode`: `code` (runs in the tool), `api` (HTTP, needs egress hosts), `sidecar` (a container pinned by
  digest in `image`). `egress` lists the only hosts the provider's `ctx.fetch` may reach.
- `actions[].effects`: `read`, `write`, `outbound`, `spend`, `discloses_pii`, `admin`. Effects drive permissions and
  approvals. `mcp: "hidden"` keeps an action out of MCP listings.
- `ui[].slot`: one of the hub slots in [Panel slots](#panel-slots). `settings.tool` is the settings form of a tool.
  A view is a `table` (data from an action, columns, row actions) or a `form` (submits an action, JSON Schema
  rendered by the generic renderer). Arguments may reference `$context.*` and `$row.*`.
- `providers[].auth.credentialSchema`: the key fields a person is asked for, as a JSON Schema object. The web app
  renders one input per `string` property (the Connect dialog and the Settings key field) and an agent's one-time
  link asks for the same fields. Per property: `title` is the label (else the property name), `description` the help
  line under it, and the object's `required` list marks the required fields (no `required` list: every field is
  required). Every field is treated as a secret (masked input, encrypted, shown later only as a masked hint) unless
  it says `"x-secret": false`, which shows it in clear while typing. Property names become snake case (`apiKey` is
  stored as `api_key`). One field is stored as a plain string; several as an object keyed by those names, which is
  what `ctx.secret()` returns. Without a schema the person is asked for one "API key".
- `webhooks[]`: a slug with `hmac-sha256` verification; core stores the receipt and emits `webhook.received`.
- `risk` and `limits.default` (`perDay`, `perRun`, `maxCostUsdPerRun`) feed the install screen and the budget breaker.

### Prices per provider method

Core checks every provider call against the spend limits before it runs, at the price the provider declares for
that method. Declare it on each provider:

```json
"pricing": {
  "billing": "credits",
  "default": { "maxUsd": 5 },
  "methods": { "count": { "maxUsd": 0.05 }, "start": { "maxUsd": 0 }, "status": { "maxUsd": 5 }, "cancel": { "maxUsd": 0 } },
  "note": "Status reads a page of up to 100 people at $0.05 a record."
}
```

- `maxUsd` is the most **one call** may cost, in USD, not an average. Price the worst case: a poll that reads a page
  of 100 billed records costs 100 records; an async run that the vendor bills when it starts is priced on `start`.
- No method is free by its name. A method without its own entry costs `default`, so `count`, `status` and `cancel`
  are priced unless you declare them `0`. Declare `0` only for a call the vendor does not bill (your own mailbox
  over SMTP, a manual queue, a free public API, a call that only reads state the tool stored).
- `billing` says what the calls are paid with: `money` when the vendor charges each call or takes it from a balance in
  money, `credits` when a call uses up credits or records of a plan that is already paid, `none` when no call costs
  anything (then every price is 0, or the build refuses the manifest). Without it a provider counts as `money`. Read it
  with `providerBilling(manifest, providerId)` from `@ztr/sdk`. `maxUsd` stays in USD for credits too: what they are worth.
- An action that names no provider estimates the tool's default connection. When that one is down and another connection
  would answer, core calls it only if its full declared price fits the estimate; else the call is refused
  (`budget_exceeded`) and nothing is spent. Pass `providerId` to `ctx.capability` when you estimated a certain one.
- An action's `estimateCost` may return `moneyMicros` beside `maxMicros`: the part that is paid in money, `0` when all of
  it is credits. Leave it out when all of it is money.
- A price that is an assumption (the vendor publishes none) says so in `note`, in plain words because people read it
  ("We could not check this price"), and is derived from the tool's own limits (for example: at most 5,000 people, 10
  per request, so 1,000 requests a run).
- Core reads it with `methodMaxMicros(manifest, providerId, method)` from `@ztr/sdk` (micro-USD, or `null` when
  nothing is declared). A manifest without `pricing` (installed before it existed) still loads; core then uses
  `limits.default.maxCostUsdPerRun` for every method. A provider with neither is refused at call time with
  `invalid_input` "provider <id> declares no price", before any network call.
- The price only bounds the check. What is recorded is the cost the provider reports through `ctx.usage` (or the
  result's `costMicros`).
- Two method names are not capability methods. `options` prices the provider's `options.list` (the lists
  `tools.options` reads for a settings or filter field): `tools.options` only makes free calls, so a provider whose
  `options` price (or, without one, its `default`) is above `0` is refused (`forbidden`, reason `options_priced`)
  before it is called. A provider with a paid `default` and free lists declares `"options": { "maxUsd": 0 }`.
  `send` prices one message of a `message.send@1` transport (WhatsApp, Telegram, voice, LinkedIn): core reserves
  that price before every send (`channelPriceMicros` in `apps/core/src/dispatch/channel.ts`) and settles it with what
  the transport reports, else at the price. A transport that declares no price at all is charged core's highest
  per-message estimate for its channel, never zero. A price a caller states can only lower what a ticket shows,
  never what is reserved. Voice prices a call at its maximum length (`MAX_CALL_SECONDS`, 10 minutes).
- A paid test call (`probe` with a cost) reserves its declared maximum before it runs and is settled with what it
  reports, else at that maximum.

### Buying things: `mailbox.provision@1`

`mailbox.provision@1` (`MailboxProvision` in `packages/sdk/src/capabilities.ts`) buys domains and mailboxes. Core treats
it differently from every other capability, because a purchase cannot be taken back and a mailbox is charged again every
month:

- **A person says yes to each purchase, in every approval mode.** Core holds the fixed list of buying actions
  (`PURCHASE_ACTIONS` in `apps/core/src/registry/approval.ts`: action id and tool id). A tool cannot add itself, and
  another action cannot call one (`ctx.run` is `forbidden`, `purchase_nested`) or approve its ticket
  (`decision_nested`). Only the listed actions get `buyDomain` and `buyMailbox`: for every other action, of whichever tool
  and whoever started it, they are `forbidden` (`purchase_only`).
- **Served only to core and to the tool that provides it**, never with a fallback to another provider. `credentials` is
  served to core alone: a tool that asks is refused, and the password never passes through its actions.
- **Prices.** `buyDomain` and `buyMailbox` declare the most one item may cost; every other method, `credentials` included,
  is `0`. Keep the declared price close to the real one: after an unclear error the whole reservation counts as spent.
- **`estimateCost` is required.** It reads the live price. Its `basis` is what the person reads before the yes: what is
  charged now, what comes back every month or year and by whom, and what is not refunded. Without an estimate nothing is
  bought. When the purchase cannot happen now (too little balance, a price above the caller's maximum), return
  `{ maxMicros: 0, buysNothing: true }` with the reason in `basis`: a yes to that ticket never buys, also when the reason
  is gone by then.
- **`maxMicros`** on each call is what core reserved for the item. A provider whose live price is higher buys nothing.
- **`details.charged: false`** on an error gives the reservation back. Set it only when the vendor certainly charged
  nothing.
- **Never twice.** `ctx.store` is saved at once for this capability, also when the action fails later: write the order
  down before the vendor is called, and look in the vendor's own list before you send one again. An item that was bought
  already answers `costMicros: 0`. An order without a clear answer is shown as unclear, not repeated.
- **Never** top up a balance, change a plan or open a payment page.
- **Renewals are charged by the provider, outside the spend limits of ZTR.** Core cannot see them. Say so in the `basis`,
  in the tool's page and in `docs/tools/<id>.md`, with how to stop them, and implement `cancelMailbox`.

The example is `tools/mailbox-providers`. Its part of the Tools page (search, purchase with a total, "Connect to ZTR") is
web code in `settings/tools/components/mailbox-providers/`, because a declared panel has no running total and no button
on some rows only, and may call only its own tool's actions.

## Fields that offer choices

Any JSON Schema a tool ships (its settings schema, a credential schema, a form panel's `view.schema`, a prospecting
filters schema, an action's input) may say where a field's choices come from, so a person picks a value instead of
typing an id. Plain `enum` still works for a short fixed list; `type: "array"` means several may be picked. A field
without an annotation renders as it always has.

`x-options` takes one of three kinds:

| Kind | Fields | Where the choices come from |
|---|---|---|
| `static` | `items: { value, label, description?, disabledReason? }[]` | the list itself (the shared vocabularies in `@ztr/sdk`: `COUNTRIES`, `SENIORITIES`, `DEPARTMENTS`, `EMPLOYEE_RANGES`, `CURRENCIES`) |
| `action` | `action`, `itemsKey`, `valueKey`, `labelKey`, `descriptionKey?`, `args?`, `searchArg?` | a core or tool read action: `output[itemsKey]` is a list of rows, each read with `valueKey` and `labelKey`; `searchArg` names the input key the typed search goes to |
| `provider` | `resource`, `dependsOn?` | the connected provider's own account, through the core action `tools.options` |

Every kind also takes `allowCustom: true`, which lets the person type a value that is not in the list.

An `action` source must name an action whose effects are exactly `read`: the web runs it only when the action
catalogue says so, and otherwise shows "This list is not available." without calling it.

`dependsOn` maps a dependency name sent to the provider to a sibling property of the same schema. The field stays
disabled until that sibling has a value, and is cleared when it changes. The HeyReach settings pick the sender
account first and then a campaign of that account:

```json
{
  "heyreachAccountId": {
    "type": "integer",
    "title": "HeyReach sender account",
    "x-options": { "kind": "provider", "resource": "accounts" }
  },
  "heyreachCampaignId": {
    "type": "integer",
    "title": "HeyReach campaign",
    "x-options": { "kind": "provider", "resource": "campaigns", "dependsOn": { "accountId": "heyreachAccountId" } }
  }
}
```

The provider implements the lists in `options` beside `check`:

```ts
options: {
  resources: ['accounts', 'campaigns'],
  async list(ctx, query) {
    // query: { resource, search?, cursor?, dependencies?: { accountId } }
    return { items: [{ value: 42, label: 'Spring outreach' }], nextCursor: null };
  },
},
```

Rules:

- A provider resource is a free read at the vendor. `options.resources` lists the only resources `tools.options`
  serves; `options.list` never reports usage with a cost and never returns or logs the key.
- One page holds at most 50 items (`OPTIONS_PAGE_MAX`); `nextCursor` is null on the last page.
- Stored values keep their type: an integer id stays an integer.
- `x-context` (a context name such as `"personId"`, without `$context.`) fills a field from the page it is shown
  on, for example the person being viewed; the field is not shown.
- The schemas inside `tool.json` (credential schemas and form panels) are checked when the manifest is parsed;
  `assertSchemaAnnotations` from `@ztr/sdk` applies the same check to a schema file. Refused: an unknown kind, a `resource` that is not a lowercase slug, a
  `dependsOn` that names a missing property, or a `dependsOn` cycle is refused with a sentence naming the field.
  Schemas are walked one nested object level deep, as the renderer draws them. In a zod action input, put the
  annotation in `.meta({ 'x-options': ... })`; it is carried into the JSON Schema.

## Panel slots

A tool adds no navigation entry. The web app has four pages (Dashboard, Contacts, Deals, Settings) and draws only the
slots `settings.tool` and `settings.automations`. The others stay valid in a manifest, but nothing shows them: an
assistant reads their data and runs their actions over MCP. A panel appears only while the tool is installed and shown by
`showsInUi`. The valid values are the `PanelSlot` enum in `packages/sdk/src/panels.ts`.

| Slot | What it is for | Where it renders |
|---|---|---|
| `today.cards` | a card with a number or a short list | not drawn |
| `today.insights` | a longer read-only block, for example a report | not drawn |
| `prospecting.source` | an older form of a prospecting source; new ones use the `prospecting.sources` block, see [Prospecting sources](#prospecting-sources) | not drawn |
| `person.list.columns` | values for a list of people | not drawn |
| `people.bulk_actions` | an action on the selected people | not drawn |
| `person.detail.tabs` | data about one person | not drawn |
| `company.list.columns` | values for a list of companies | not drawn |
| `company.detail.sections` | data about one company | not drawn |
| `campaign.detail.tabs` | data about one campaign | not drawn |
| `outreach.tasks` | a task to do by hand in a campaign step (for example a LinkedIn task) | not drawn |
| `outreach.assets` | an asset to attach to messages | not drawn |
| `inbox.channel` | a channel (WhatsApp, Telegram and so on) | not drawn |
| `deal.detail.sections` | data about one deal | not drawn |
| `settings.tool` | the settings form, a status line or a table of the tool | Settings, Tools & integrations, in the tool's settings |
| `settings.automations` | an automation the owner can switch on | Settings, Tools & integrations, in the tool's settings |

Panel fields:

- `tab` `{ id, title }`: panels in the same slot with the same `tab.id` belong together under `tab.title`. The settings
  dialog makes its own tabs from the panels and does not read it.
- `group`: only on `person.detail.tabs`. It is `data`, `outreach` or `deals`; nothing draws it now.
- `warning`: at most 240 characters. Use it when the option has account or legal risk. It shows next to the option,
  and the option is never hidden.

A manifest that names any other slot does not validate.

## Person timeline (`events.timeline`)

A person has one timeline: core events and the events of every installed tool, newest first, paged
(`people.timeline`). The history of a contact on the Contacts page shows it. An event is on a person's timeline when its payload carries `personId` (a UUID); core files it
under that person when it is written. A tool says how its events read there with `events.timeline`:

```json
"events": {
  "emits": ["verification.checked"],
  "consumes": [],
  "timeline": [{ "type": "verification.checked", "title": "Email checked: {{result}}" }]
}
```

- `type` must be one of `events.emits`, at most once.
- `title` (1-200 characters) may use `{{field}}`: the payload's top-level value, as text. A missing, null or
  non-scalar field renders as nothing, never `undefined` (`renderTimelineTitle` in `@ztr/sdk`). Put the values the
  title needs at the top level of the payload (for example `result`, `score`, `outcome`), not nested.
- `icon` (optional) names an icon; `link` (optional) is `inbox`, `campaign` or `deal`: the entry links there, using
  `conversationId`, `campaignId` or `dealId` from the payload when present.
- An event type without an entry still shows, with a readable fallback built from the tool's name and the event
  type ("Verification: list checked"), never as raw JSON. The same fallback covers events of an uninstalled tool.
- Never put a secret or a message body in a payload: payloads are redacted on write, and the timeline shows titles,
  not payloads.

## Bulk actions on people (`Target`)

An action that works on many people takes a `Target` (`packages/sdk/src/target.ts`, exported from `@ztr/sdk`):
exactly one of

| Target | Who |
|---|---|
| `{ personIds: [...] }` | picked people, 1 to 500 (`TARGET_PERSON_IDS_MAX`) |
| `{ listId }` | a list's current members |
| `{ sourceRun: { toolId, runId } }` | the people one prospecting run saved |
| `{ filter: PersonListFilter }` | everyone matching a `people.list` filter (`q`, `listId`, `stage`, `sourceRun`, `emailStatus`, `minScore`) |

A target with two keys is refused. For everyone who matches, send `{ filter }`, so 5,000 rows
never travel as 5,000 IDs: the action pages the people itself with `people.list` (`targetListInput(target)` gives
the input; add `limit` and follow `nextCursor`). Use it like this:

```ts
import { Target, targetListInput } from '@ztr/sdk';

const Input = z.object({ target: Target, maxMicros: z.number().int().positive() }).strict();
// in the handler
let cursor: string | undefined;
do {
  const page = await ctx.run<unknown, { people: { id: string }[]; nextCursor: string | null }>('people.list', {
    ...targetListInput(input.target),
    limit: 200,
    ...(cursor ? { cursor } : {}),
  });
  for (const p of page.people) await work(p.id);
  cursor = page.nextCursor ?? undefined;
} while (cursor);
```

Rules for a bulk action:

- A paid one declares `spend` with an `estimateCost`. The owner's assistant runs it without a ticket when the
  estimate fits what the daily and monthly limits have left (in the mode `ask_every` it asks; without an estimate it
  always asks); every other key or OAuth client gets `approval_required` with the maximum. An approved run never spends
  past the approved maximum (`ctx.approvedMaxMicros`). There is no path around the gate.
- Record each person's outcome as soon as it is done, so a run that stops (budget, provider down, restart) keeps
  its results and a re-run skips the people already done.
- Report counts an assistant can put into one sentence: selected, found, verified, and where it stopped.
- A bulk action that hands the work to a background job: the job runs as the tool's system principal, which may
  call no core action on its own. Core grants a job more only through its fixed list `TOOL_JOB_GRANTS`
  (`apps/core/src/registry/job-allowlist.ts`, an owner decision per entry; today only `enrichment.bulk`): when the
  listed starting action enqueues the job, core adds a grant (`ztrJobGrant` in the payload: the run's target and
  maximum). The job may then call the listed core actions for the people of that run only (`people.list` with the
  run's target first, then `people.get` / `people.contact_points.add` for the people it returned), and every
  paid step stops at the run's maximum: `usage.check_budget` answers `ok: false, reason: 'approved_max'` and
  `ctx.capability` calls throw `quota_exhausted`. Record a paid call the tool makes itself under the run id
  `<grant id>:<anything>` so it counts.
- A paid call the tool makes itself (not through `ctx.capability`: a key-only provider, or a model call through
  `runStructured`) holds its maximum first and settles once, through core: `ctx.run('usage.reserve', { kind:
  'provider' | 'ai', micros, toolId, provider, runId })` returns `{ ok: true, reservationId, micros }` or
  `{ ok: false, reason, remainingMicros }` (stop before any network call), then `ctx.run('usage.settle', {
  reservationId, costMicros, units })` with what the vendor reported, else the held amount, never zero for a call
  that may have been billed. For `runStructured`, pass both as the `reserve` hook (`RunHooks.reserve`). Both
  actions are hidden and only tool code reaches them; a job lists them in its `TOOL_JOB_GRANTS` entry. A job not on the list, or enqueued any other way, gets no grant.

The Contacts page does not draw `person.list.columns` or `people.bulk_actions` panels. An assistant passes the
`personIds` to the actions behind them itself (for example `scoring.list` or `crm_sync.push`).

## Inbox channels

A tool that carries conversations (WhatsApp, Telegram, calls and so on) declares them in the manifest's optional
`inbox` block. The web app has no inbox page: an assistant reads and answers every channel
with the `inbox` tool, core's email first. The schema is `InboxBlock` in
`packages/sdk/src/inbox.ts`; core lists the channels with `inbox.channels.list`.

```json
"inbox": {
  "channels": [
    {
      "id": "whatsapp",
      "title": "WhatsApp",
      "channel": "whatsapp",
      "readOnly": false,
      "actions": {
        "threads": "whatsapp.inbox.threads",
        "messages": "whatsapp.inbox.messages",
        "reply": "whatsapp.inbox.reply",
        "linkPerson": "whatsapp.inbox.link",
        "unlinkPerson": "whatsapp.inbox.unlink"
      },
      "warning": "First messages must be an approved template and Meta charges per message."
    }
  ]
}
```

Channel fields:

| Field | Meaning |
|---|---|
| `id` | the channel id, unique across the manifest (`^[a-z][a-z0-9-]*$`); `inbox` takes it as `channel` |
| `title` | the channel's name |
| `channel` | `whatsapp`, `telegram`, `voice` or `linkedin` |
| `readOnly` | `true` for a channel nobody answers by text (calls): it has no `reply` action |
| `actions` | the actions below; every one must be declared in the manifest's `actions[]` |
| `warning` | optional, at most 240 characters: account or legal risk; `inbox.channels.list` returns it with the channel |

The manifest does not validate when two channels share an `id`, when a channel names an action the manifest does not
declare, or when a `readOnly` channel has a `reply` action
(`inbox channel "<id>": a read-only channel has no reply action`).

### The channel's actions

| Field | Input | Output |
|---|---|---|
| `threads` (required, read) | `{ status?: 'needs_reply' \| 'all', personId?, cursor? }` | `{ threads: InboxThread[], nextCursor }` |
| `messages` (required, read) | `{ threadId, cursor? }` | `{ thread: InboxThread, messages: InboxMessage[], nextCursor }`, messages oldest first |
| `reply` (optional) | `{ threadId, body }` or `{ threadId, templateId, variables }` | the dispatch result; it may be `approval_required` |
| `linkPerson` (optional) | `{ threadId, personId, confirm?: boolean }` | `{ linked: true }` or `{ needsConfirm: { personIds } }` |
| `unlinkPerson` (optional) | `{ threadId }` | `{ unlinked, contactPointRemoved }`: undoes the link |

`InboxThread` is `{ id, personId, title, preview, lastMessageAt, unread, canReply }` and `InboxMessage` is
`{ id, direction: 'in' | 'out', at, body, state: 'received' | 'draft' | 'waiting_approval' | 'sent' | 'failed', note }`.

Rules every channel follows:

- A thread is identified by the workspace, the channel, the sender account and the provider's thread id. It is never
  matched to a person by name. An unlinked thread has `personId: null`; it changes no enrollment or deal until a person
  links it, and `linkPerson` answers `needsConfirm` when the number or handle matches more than one contact.
- `reply` never sends on its own. It drafts a dispatch through core (`dispatch.channel.create`), where the policy
  gate runs. The approval mode decides whether a person is asked first: an owner's assistant sends a single reply without
  a separate question, unless the mode is `ask_every`; every other key waits for a person's yes.
- Each new inbound message emits the tool's `*.message.received` event exactly once; a provider's retry of the same
  webhook adds no second message.
- While the tool is paused (a failed health check or a person's pause), the stored threads can
  still be read through the channel's own actions, and replies are off. For that, mark the `threads` and
  `messages` actions `storedDataOnly: true`: they must have only the `read` effect and read only the tool's stored rows
  (and core read actions such as `dispatch.get`). Core runs such an action while the tool is paused and refuses, with
  `tool_inactive`, its `ctx.capability`, `ctx.secrets`, `ctx.enqueue`, `ctx.emit` and any `ctx.run` of an action that
  is not read-only. Every other action of a paused tool stays refused. A tool that is not configured, waits for a key,
  is incompatible or waits for re-approval runs none of its actions.

### `canReply`

An assistant replies only when `canReply.ok` is true. Otherwise `canReply.reason` says why not, and the alternative is
what to do instead. Use these reasons where they apply:

| Case | Reason | Alternative |
|---|---|---|
| WhatsApp, more than 24 hours after the contact's last message | `More than 24 hours since their last message. Send an approved template instead.` | Choose a template |
| Any channel, thread not linked to a contact | `This chat is not linked to a contact yet.` | Link contact |
| Email from a sequencing provider and no connected mailbox (core) | `This reply came in through <provider>. Connect a mailbox to answer from here.` | Connect a mailbox |
| Calls (`readOnly`) | `Calls cannot be answered by text. Create a callback task.` | none yet (no core action creates the task) |
| LinkedIn | `LinkedIn replies are handled by hand. Open the task.` | Open the task |

The shipped tools add their own exact reasons, for example WhatsApp `This number belongs to another contact. Link the
thread to that contact to reply.` and Telegram `This person blocked the bot, so it cannot reply.`

### Links in a reply

A reply can carry a booking link (`booking.link { personId, dealId? }` → `{ url }`; a write, since it stores the
link handed out for 30 days so a booking can be matched to its deal, so over MCP it goes through `propose_action`, not
`run_read_action`) and a payment link
(`payments.create_link { personId, amount, currency, description, dealId? }` → `{ linkId, url, …, dealId }`, `amount` in
minor units), each only while its tool is active. The assistant makes the link first and puts it in the text. `dealId`
omitted attaches the person's newest open deal (or a new one);
`dealId: null` attaches none. Pass the deal when it is known, and ask the person when there are several open ones. The
message goes through the same gate as any other reply.

## Campaign steps (`outreach.steps`)

Core runs two step kinds itself, `email` and `wait`. A channel tool adds more by declaring them in the manifest's
optional `outreach.steps[]` block (`OutreachBlock` in `packages/sdk/src/outreach.ts`). The kinds are fixed
(`StepKind`): `whatsapp_template`, `telegram_message`, `linkedin_task`, `call`. Each kind is declared once:

```json
"outreach": {
  "steps": [
    {
      "kind": "whatsapp_template",
      "title": "WhatsApp template",
      "channel": "whatsapp",
      "configSchemaRef": "./settings.schema.json#/$defs/whatsappTemplateStep",
      "eligibility": "whatsapp.steps.eligibility",
      "prepare": "whatsapp.steps.prepare",
      "warning": "The first message must be an approved template. ..."
    }
  ]
}
```

- `channel`: `email`, `whatsapp`, `telegram`, `voice`, `linkedin`, or `task` for a step that only creates work for a
  person.
- `configSchemaRef`: the step's config JSON Schema inside the package, as `<file>#<JSON pointer>`. The campaign
  editor builds the step's form from it.
- `eligibility` and `prepare`: two actions the tool declares in `actions[]`, both read-only, because launch review
  calls them before anything is approved. `eligibility` takes `{ personIds }` (at most 500) and returns
  `{ eligible, ineligible: [{ personId, reason }] }`: an ineligible person skips that step with the reason and
  continues with the next one. `prepare` takes `{ personId, config, variables }` (core's resolved `first_name`,
  `company`, `sender_name`) and returns `{ body, payload, flag }`. `flag` (for example `template_not_approved`,
  `missing_variable:first_name`) blocks the launch until it is fixed; `prepare` never throws for it.
  `fillStepVariables` fills `{{name}}` tokens and lists the missing ones.
- `warning`: the channel rule shown next to the step (at most 400 characters).

Review stores the prepared message; after approval core sends exactly that stored payload, through the channel's
transport for WhatsApp, Telegram and voice, or as a task (`task.queue@1`) for `linkedin_task`. The policy gate runs
again at send time. `campaigns.step_types` lists every declared step with its tool's state; a paused tool's steps
are left out, and a step of a tool that is not active flags every recipient at review (`tool_not_active:<tool>`).
WhatsApp template variables are not sent yet (the transport sends `template:<name>:<lang>` without parameters), so
`whatsapp.steps.prepare` flags a template with `{{n}}` variables as `template_variables_not_supported` and such a
launch cannot be approved; use a template without variables for now.

### Sequencing providers: `SequenceRun.supportedSteps`

A provider of `sequence.run@1` (VoyCiv) sends a whole launch itself. It declares `supportedSteps`, the step kinds
it can run (VoyCiv: `['email', 'wait']`). `campaigns.senders` lists the provider for email with `supports: false`
and a `why` when the campaign has any other kind, and `campaigns.launches.create` refuses it then with
`invalid_input`, before any ticket. Optional `limits: { subjectMax, bodyMax }` makes review flag a longer message
`too_long`; nothing is cut. On approval core calls `start(ctx, input, { idempotencyKey })` once with each
recipient's frozen copy (core passes the launch id as the key); `createCampaign` stays for launches made before
`start` existed. Pausing, resuming and cancelling a launch reach the provider through `campaign_launch.*` events.

## Prospecting sources

A tool that finds new people or companies declares one or more sources in the manifest's optional
`prospecting.sources[]` block. The web app has no prospecting page: an assistant works with every
source through the `prospect` tool, which reads the declaration, so the tool ships no page of its own. The
shapes live in `packages/sdk/src/prospecting.ts`. Core lists the sources of installed tools that `showsInUi` with
the read action `prospecting.sources.list` (each source plus `toolId`, `toolName` and the tool's `state`). A source
of a tool that is `needs_key` is listed with that state and does not work until its key is saved; the other sources keep working.

A source has these fields:

| Field | Notes |
|---|---|
| `id` | pattern `^[a-z][a-z0-9-]*$`, unique inside the tool |
| `title` | the source's name |
| `mode` | `search` (a query you run), `watch` (a standing query) or `feed` (what arrives by itself) |
| `resultKind` | `person`, `company` or `signal` |
| `count` | `free` (counting costs nothing), `metered` (a count uses a record) or `none` (no count step) |
| `actions` | `start`, `runs` and `results` are required; `estimate`, `save` and `refresh` are optional |
| `filtersSchemaRef` | a JSON Schema file name in the package, for the filters form |
| `columns[]` | 1 to 6 of `{ key, label, format? }`; `key` names a `ProspectRow` fact or `title` |
| `warning` | optional, at most 240 characters, shown next to the source |
| `rowActions[]` | optional, at most 3 entries (see below) |

Rules the manifest check enforces: every action a source names must be declared in `actions[]`, a source id is not
declared twice, and a source with `resultKind: 'signal'` has no `save` action (signals attach to contacts you
already have; they are not saved as new ones).

`count` must be honest. Only a provider whose count costs nothing declares
`free`. `prospect` `sources` tells the assistant `estimateIsPaid` from it, so that it can say so before it counts.

### The source's actions

Each action is an ordinary tool action with its own effects. For a `spend` action the gate decides over MCP
whether a person is asked first, as for [bulk actions](#bulk-actions-on-people-target).

| Key | Input | Output |
|---|---|---|
| `estimate` | the filters | `{ count: number \| null, exact: boolean, countCostMicros, fetchMaxMicros, basis }`; `count` is `null` when the provider cannot count, `exact: false` means an upper bound |
| `start` | the filters, plus `confirmedCount` when the tool requires the count to be confirmed | `{ runId }` |
| `runs` | `{}` | `{ runs: { runId, title, state, found, createdAt }[] }`; `state` is `queued`, `running`, `succeeded`, `failed`, `timed_out` or `cancelled` |
| `results` | `{ runId, cursor? }` | `{ rows: ProspectRow[], nextCursor: string \| null }` |
| `save` | `{ runId, resultIds, attestation }` | `SaveOutcome` |
| `refresh` | `{ runId }` | the run; fetches what the provider has found so far |

`refresh` is for a run that collects in the background. An assistant may call it while a run is `queued` or
`running`; it is an ordinary action, so if it can spend it declares `spend`. A run also moves on the server without it:
see [Runs that continue on the server](#runs-that-continue-on-the-server).

A tool may keep older input names or extra output fields next to these (for example b2b-databases also reads
`confirmCount` and `searchId`, and returns `imported` and `counts`).

### Runs that continue on the server

A source whose run collects in the background keeps moving it with a job, under the maximum its start confirmed.
The five bundled sources do this; follow the same pattern:

- **`opensRun` on the start action.** `opensRun: (out) => ({ runId: out.id })`. When the start runs with an execution
  budget, core records the run's authority with that budget's maximum. A free start opens nothing, so its job
  cannot spend.
- **`usesRun` on the refresh action.** `usesRun: (input) => ({ runId: input.runId })` (or `watchId`). A manual
  refresh then spends from the same maximum as the job's ticks.
- **`refreshStep(ctx, id)`.** One bounded step on the caller's transaction: at most one provider page, its rows and
  the new cursor written together. The refresh action loops steps on its own transaction (up to its page limit).
- **The refresh job.** Export `jobs` next to the `ToolDef` (`Object.assign(defineTool(...), { jobs })`) with
  `'<toolId>.refresh': { queue, everyMinutes: 1, singleton: true, handler }`. The handler lists up to 5 running runs
  (least recently moved first) and gives each up to 4 steps, every step in `ctx.withRun(runId, fn)` (core's
  `JobCtx`; cast the handler's ctx, the SDK `ActionCtx` has no `withRun`). Each `withRun` is its own committed
  transaction. Outside `withRun`, or for a run with no authority, every priced call is refused (`budget_exceeded`,
  reason `exec_budget`): leave such a run running with a note, do not stop it. Do not mark the job `restrictOnly`:
  core runs it only while the tool is active, so a paused tool's job does not run.
- **Pages that cost money are marked first.** A page the provider charges for (a priced `status` method in the
  manifest's pricing) is not idempotent. Mark the run fetching, with its cursor, in a step of its own; the next step
  fetches and clears the mark. A fresh mark someone else made means a page is in flight: wait. A mark older than 5
  minutes means a page was paid for and lost: add the page's price to the run's recorded cost, say in the run's
  message that the recorded cost may be higher than the provider charged, and fetch the page again. A free,
  idempotent poll (Apify's) needs no mark. Never promise exactly-once: the records may over-count, never under-count.
- **Stop at budget.** A page refused with `budget_exceeded` or `quota_exhausted` (the run's confirmed maximum, or the
  workspace's daily or monthly cap) stops the run at budget (`stopped_at_budget`; a tool whose status column predates
  it stores `stopped_cost_cap`), with a message that names which limit, and keeps what was fetched.
- **`run.finished` once.** Update the run with a guard (`where status = 'running'`, returning whether a row changed)
  and emit `run.finished` `{ toolId, runId, kind: 'prospecting', found, state }` only when that update moved it out of
  `running`, in the same transaction. `state` is `succeeded`, `failed`, `cancelled` or `stopped_at_budget`.

What must hold: a started run finishes after job ticks alone; it stops at its confirmed maximum and says so; it stops at the daily
cap; a crash between the vendor call and the commit leads to a retry and a recorded cost at least what the vendor
charged; the job is not `restrictOnly`; `run.finished` is emitted once.

### `ProspectRow`

One row of a run's results:

```ts
interface ProspectRow {
  resultId: string;
  kind: 'person' | 'company' | 'signal';
  title: string;
  subtitle: string | null;
  savedAs: { kind: 'person' | 'company'; id: string } | null; // set once the row is saved
  facts: Record<string, string | number | null>;              // what `columns[].key` read
}
```

`facts` also feed the estimated fit (see `scoring.estimate_fit` in `docs/tools/scoring.md`), so use the
keys `title`, `company`, `domain`, `industry` and `country` where the provider has them.

### `SaveOutcome` and `PersonCreateInput.source`

A save returns one entry per selected result, in exactly one of three lists:

```ts
interface SaveOutcome {
  saved: { resultId: string; kind: 'person' | 'company'; id: string; created: boolean }[];
  skipped: { resultId: string; reason: string }[];
  failed: { resultId: string; error: string }[];
}
```

`created: false` means the person or company was already in Contacts: `id` is the existing one and no duplicate is
made. One bad row (a missing name, a suppressed contact) is `skipped` or `failed` with its reason and does not stop
the others; the rows that were saved stay saved. Saving people needs the attestation the source's old import asked
for: `{ attest: true, lawfulBasis: 'consent' | 'legitimate_interest' }`, plus `statement` for
source-google-maps and social-sourcing. The person gives these on every save; an assistant never fills them in itself.

To make a save traceable, the save action passes `source` to the core write action it calls:

- `people.create` (`PersonCreateInput`) takes `source`, and so does `organizations.create` for a company saved
  without a person (a visiting company, a place). Both are `{ toolId, sourceId, runId, resultId, rights }`, with
  `rights` one of `user_attested`, `first_party`, `provider_licensed`. A tool may name only itself as `toolId`;
  otherwise the call is `forbidden`.
- Core records one source record per save. `people.list` and `organizations.list` take
  `sourceRun: { toolId, runId }` and return only what that run saved; the "From this search" chip on Contacts uses it.
- `people.create` needs an email, a phone, a name (`fields.name`) or an organization. `organizations.create` needs a
  name or a domain and returns the existing organization (`created: false`) with the same domain, else the same name.
- `people.create` matches an existing person by email or phone first, then by `fields.linkedin_url` when it is a
  LinkedIn profile URL (`linkedin.com/in/<name>` in any form: host, scheme, query and trailing slash do not matter).
  The profile is kept as a LinkedIn contact point, so saving the same people again adds none.
- A source that finds people through a post (`PeopleSearchItem.engagement`: `{ kind: 'comment' | 'reaction', text?,
  reactionType?, postUrl }`) passes it as `people.create`'s `engagement`. Core keeps it on the person as the fields
  `post_engagement`, `post_comment` (comment text), `post_reaction` and `post_url`, which `people.get` returns and
  personalization reads, and adds one "Engaged with a post" timeline entry per person, kind and post.

### Row actions

`rowActions[]` lists at most 3 things to do with one row. The web app draws no rows, so only an assistant sees them (in
`prospecting.sources.list`). Each is `{ label, action, args? }` (runs one of the
tool's declared actions) or `{ label, href }` (a path starting with one `/`, never an
external or `//` URL), and exactly one of `action` or `href`. In `args` and in `href` the string `$row.resultId` or
`$row.<fact key>` is replaced by that row's value (URL-encoded in `href`). Example: social-sourcing's
"Dismiss" runs `social_sourcing.matches.dismiss`; visitor-identification's "Contacts at this company" opens
`/contacts?q=$row.domain`, the search of the Contacts page.

### Not available yet

A "Search in LinkedIn" choice on another source's search form is deferred by owner decision. There is no
`providerToolId` on estimate or start. `linkedin-sourcing` is its own tool that declares no source here; see
`docs/tools/linkedin-sourcing.md`.

## Tool API versions

Core implements tool API `2.1.0` (`CORE_API` in `apps/core/src/tools/core-api.ts`). A tool says in `coreApi` which
versions it works with. Names from before 2.0.0 are gone:
core knows no old action id, input field, credential name, slot, manifest file or list format.

**From 2.0.0 to 2.1.0.** New are `providers[].pricing.billing` and `moneyMicros` in a cost estimate
([Prices per provider method](#prices-per-provider-method)). Both are optional: without them everything counts as
money, so a tool built for 2.0.0 (`coreApi: "^2.0.0"`) works as before. A tool that uses `billing` declares
`"coreApi": "^2.1.0"`, because a core on 2.0.0 refuses a field it does not know. Since 2.1.0 core drops unknown fields
when it reads an installed tool, a downloaded package or the list of tools, so a later optional field does not stop it.
A wrong value in a known field is still refused, and `ztr tool pack` still refuses unknown fields: there they are
typing mistakes.

**A tool built for another tool API is paused until it is upgraded.** At startup core checks each installed tool's
`coreApi` range against `CORE_API`. A tool whose range does not accept it (for example `^1.0.0`), or whose `tool.json`
cannot be read, is not imported. It is paused in every workspace with the reason
`needs an upgrade for this version of ProjectZTR` (`settings.incompatible: true`, event `tool.paused` with
`code: tool_incompatible`). Core keeps starting and every other tool keeps loading. `tools.upgrade` (or
`ztr tools upgrade --all`) reinstalls the build in the registry and clears the mark. Until then the tool shows no
panels. When its manifest could not be read, the upgrade asks for re-approval.

Privacy hooks keep running meanwhile. For such a paused tool, and for one uninstalled without purge whose files on the
data volume are for another tool API, core fetches the registry's current version at startup (verified as
`tools.upgrade` does), migrates the tool's kept schema to it and wires only its `exportPerson` and
`purgePerson`. "The registry" here is the list that came with the image (or the server's own `ZTR_REGISTRY_URL`), never a
newer public list: this code arrives without anybody's click. When that is not possible (the registry does not have the tool, or it does not load), a
person export lists the tool as `{ notCovered: true, reason }` and an erasure stops at its tool step
(status `running`, retried) for every workspace with rows in the tool's schema, until the tool is upgraded.

## Worked example: `verification`

`tools/verification/tool.json` is a hybrid tool that provides `email.verify@1`.

1. **Providers.** `builtin` (code, no key: syntax, MX, disposable and role checks), `millionverifier` and `hunter`
   (api, `auth.type: api_key`, each with its `egress` host).
2. **Actions.** `verification.verify` and `verification.verify_list` (`write`, `spend`), `verification.results.list`
   (`read`), `verification.settings.update` (`admin`, hidden from MCP). Each is declared in the manifest and
   implemented with `defineAction` (zod input and output) in `src/index.ts`, which exports the tool with
   `defineTool`.
3. **Data.** `migrations/0001_results.sql` creates `tool_verification.result`; actions record each check and set
   the contact point's verification state. The core gate then blocks `invalid` addresses with `invalid_address`.
4. **Panels.** A `person.detail.tabs` table fed by `verification.results.list` with a "Re-verify" row action, and a
   `settings.tool` form bound to `verification.settings.update`.
5. **Wizard.** `wizard.recommendedFor` lists the business types it is suggested to.

To write your own: run `node scripts/new-tool.mjs <id>` (see above), declare providers and actions, implement
them with `defineAction`, work through `DONE.md`, delete `.draft`, run `pnpm tools:build`, and install through
the setup screen or `tools_install`. Provider
calls must use `ctx.fetch` (egress-limited) and read credentials through the broker, never from the environment.
