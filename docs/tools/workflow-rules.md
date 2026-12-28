# Workflow rules

## What it does

In the settings of this tool (Settings, Tools & integrations) you see the rules, the webhook endpoints (with "Send
test") and the deliveries, and add a rule or an endpoint. An assistant does the same with `setup` (`rules`, `save_rule`,
`webhooks`, `save_webhook`, `test_webhook`, `deliveries`). A rule says: *when this happens, and the event matches these
conditions, do this one thing.*

- **When** (trigger): a CRM event (`person.created`, `person.updated`, `reply.received`, `enquiry.received`,
  `deal.created`, `deal.moved`, `deal.won`, `enrollment.created`, `enrollment.completed`,
  `enrollment.exited`, `message.bounced`, `import.completed`) or `webhook.in`, a signed webhook from another tool.
- **Only if** (conditions, optional, all must hold): a field of the event (`personId`, `data.stage`, ...) compared with
  `eq`, `neq`, `exists`, `contains` or `in`.
- **Then**: **webhook**: post the event, signed, to one of your outgoing endpoints (Zapier, Make, n8n, your own
  server). That is the only thing a rule can do.
- **Not supported: running actions.** `workflow_rules.rules.save` refuses `actionType: run_action` with
  `invalid_input` (`reason: not_supported`). A rule runs as the tool's own system identity, which holds no
  permissions, so core refuses any action it tries before an approval could even be created; rules therefore
  cannot write, send or spend. A `run_action` rule stored by an earlier build is recorded as `refused`
  (`not_supported`) whenever it fires, and nothing runs. Running actions from rules needs a core feature (a rule
  acting for a named human, or a tool asking for an approval) that does not exist yet. To act on an event
  today, point a webhook rule at a tool you control and let it call ProjectZTR's API with its own key, through
  the normal approval gate.
- Each rule runs at most `maxRunsPerHour` times an hour (default 60), which stops a rule from looping.

Actions: `workflow_rules.rules.list|save|delete`, `workflow_rules.endpoints.list|save|delete|test`,
`workflow_rules.deliveries.list`. Events it emits: `workflow_rules.fired`, `workflow_rules.delivered`,
`workflow_rules.delivery_failed`.

### Incoming webhooks

Send `POST <your ProjectZTR address>/in/<workspace id>/workflow-rules.in` with a JSON body
`{ "event": "deal.signed", "data": { ... } }` and the header `X-Webhook-Signature: sha256=<hex HMAC-SHA256 of the
raw body>` (also accepted: `X-Signature-256`, `X-Hub-Signature-256`). Core checks the signature with the credential
`workflow-rules.webhook.workflow-rules.in` before anything is stored; unsigned or wrongly signed calls are refused.
Rules with the trigger `webhook.in` then see `{ event, data }` (for example condition `event eq deal.signed`).

### Outgoing webhooks

An endpoint is an `https://` URL on a public host. Each delivery is a `POST` with the JSON body
`{ "id", "event", "createdAt", "data" }` and these headers:

- `X-Webhook-Signature: sha256=<hex HMAC-SHA256 of the raw body>` (what ProjectZTR's own incoming check accepts);
- `X-ZTR-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` (check `t` is recent to stop replays);
- `X-ZTR-Event`, `X-ZTR-Delivery` / `Webhook-Id` (use it to ignore duplicates), `X-ZTR-Attempt`.

The signing secret is the credential `workflow-rules.out.<endpoint id>` (the endpoints table shows the name and
whether it is set). **Nothing is sent until it is set**; deliveries wait and retry.

Delivery rules: a 2xx answer is delivered. 408, 425, 429 and 5xx answers, timeouts (10 s) and network errors are
retried with exponential backoff: 1, 2, 4, 8, 16, 32, 64 minutes (a longer `Retry-After` wins, at most 6 hours), 8
attempts in all, then the delivery is marked failed. A redirect, any other 4xx, or a target that is not a public
address fails at once and is never retried.

## Recommended option and why

Recommended: **Built-in** (`builtin`). Runs inside ProjectZTR: no key, no extra service, signed and retried webhooks.

**Built-in**: no account, no key, no extra service to run. Rules, signing, retries and the delivery log all run inside
ProjectZTR, and any tool that accepts a webhook can receive them. The tool never switches to another option on its
own.

The alternative **Activepieces (your own instance)** is built but not recommended: it adds a second service you have
to run. Its API keys come with Activepieces Cloud (also the free plan) or a paid edition on your own server; a free
(community) server has none, so send to its flow webhook address with the built-in option instead. With it chosen, deliveries may only go to your Activepieces address (its flow webhook triggers, for example
`https://ap.example.com/api/v1/webhooks/<flow id>`), where you build longer automations. Sidecar options are not
built.

## How to get a key

- Built-in: no key. For each outgoing endpoint, pick a long random secret, give it to the receiving tool, and enter
  it in ProjectZTR through the secure link (`secrets.request_link` with credential name `workflow-rules.out.<endpoint
  id>`, kind `api_key`). For incoming webhooks do the same with the credential
  `workflow-rules.webhook.workflow-rules.in`. Never paste a secret into chat or a tool argument.
- Activepieces: run Activepieces yourself (https://www.activepieces.com/), set the tool setting
  `activepiecesUrl` (for example `https://ap.example.com`), and add an Activepieces API key (Platform Admin, Developers,
  API Keys) through the secure link;
  the health check calls `GET <activepiecesUrl>/api/v1/projects?limit=1`. Without the key the tool is `needs_key`
  for Activepieces and sends nothing; it does not fall back to anything else.

## Limits

- One action per rule, up to 20 conditions, and at most 200 enabled rules per trigger are evaluated.
- A delivery run handles at most 20 due deliveries a minute per workspace (the job runs every minute).
- Only the events listed above can be triggers; a rule sees the event's own payload (mostly ids), not the full
  person record.
- Outgoing URLs must be `https://` on a public host: never `localhost`, internal names, private, link-local, CGNAT or
  cloud-metadata addresses. Core's egress checks every connection again after DNS and connects only to the checked
  address, so a name that later resolves to a private address (DNS rebinding) is refused too.
- Cost: none from ProjectZTR. On Activepieces Cloud each delivery starts a flow run, which uses the plan's credits
  (free plan: 1,000 a month; read 2026-12-25).

## Risks

- **Data leaves your server.** A webhook rule sends the event payload (ids such as `personId`, stage names, the
  incoming `data`) to the receiver you chose. Only add endpoints you control or trust. Deliveries are kept in the
  tool's log; they are included in a person's data export and deleted when the person is erased.
- **Webhooks pile up.** A rule on a busy trigger sends one webhook per matching event. Keep conditions tight and
  `maxRunsPerHour` low.
- **Receivers must verify.** Anyone who learns an endpoint URL can post to it; the receiver should check
  `X-ZTR-Signature` (and its timestamp) before trusting a request.
- The tool is `risk: medium` because it can move data to third-party URLs; it cannot send messages to people or
  spend money by itself.
