# Security

What the code enforces today, and what it does not. Nothing here has had an external review.

## Principals and trust tiers

| Principal | `kind` | Authority |
|---|---|---|
| Human in the web app or CLI | `user` (`via` web or cli) | the role's permissions (owner, admin, member); approvals they decide are final |
| API key | `api_key` | lower of the key's role and its creator's current role (refused once the creator leaves the workspace); with role `owner` the approval mode decides what waits (below), otherwise writes, outbound and spend wait for approval |
| OAuth client (MCP) | `oauth_client` | the user's role in the active workspace; same approval rule as keys |
| Operator | any of the above with `operator` | owner only; unlocks setup tools and admin-only actions (required for them from any key or OAuth client, on every transport); for a non-owner principal skips the approval wait for `write`, never for `outbound` or `spend` (the operator scope is not what the approval mode looks at); never decides an action ticket |
| Job or system | `system` | internal workers |
| AI run | `ai_run` | no permissions at all, never operator; used for model calls that read untrusted text |

Roles are owner, admin and member (see `apps/core/src/auth/roles.ts` for the permission strings). API keys
can only be created and managed by the owner.

Registration is closed. The owner and the workspace come from the token-protected first-run claim (or `ztr init`),
which writes them server-side; the instance counts as claimed once an owner membership exists. Better Auth's
`/sign-up/email` succeeds only for an email with a pending, unexpired invitation (`apps/core/src/auth/signup-guard.ts`),
and no signed-in user can create a workspace (`allowUserToCreateOrganization: false`).

## The policy gate

Every send passes `evaluateGate` at enrol, collect and execute time. It refuses with a reason code and a plain
"how to unblock" sentence: `suppressed`, `invalid_address`, `no_permission`, `quiet_hours` (deferred, not dropped),
`frequency_cap`, `account_cap`, `account_unhealthy`, `dns_failed`, `budget_exhausted`, `erased`, `window_closed`,
`not_initiated`. Cold B2B email without recorded permission is allowed to business contacts of every country. **ZTR has
no rules by country**: whoever sends is responsible for the law where they send. Hours and messages per person are a
rule of each sending tool (`sending_rule`): 08:00 to 20:00 when nobody set the hours, no message limit until somebody
sets one. A stricter rule works at once; a looser one waits for a person's yes. Unsubscribe links are signed tokens; an
unsubscribe adds a suppression that only an admin can lift. Spend is metered, and a spending limit that somebody switched
on stops runs.

**Transport preflight (non-email channels).** A caller that sends on a non-email channel passes the resolved
transport to the gate as `transport: { channel, preflight }` (`GateQuery` in `apps/core/src/gate/gate.ts`;
`Transport.preflight` in `@ztr/sdk`). The gate calls `preflight({ to, personId })` and blocks with the reason it
returns: `window_closed` (WhatsApp: more than 24 hours since the person's last message) or `not_initiated` (a
Telegram bot the person never messaged first). It fails closed: a preflight that throws, or answers anything
else, blocks with `window_closed`. Email transports never preflight.

**Owner mail.** Email notifications to the owner are not outreach to a person, so they do not pass `evaluateGate`;
they go through `sendOwnerMail` in `apps/core/src/dispatch/send.ts`, still the only file that calls a transport's
`send`, and the only one that calls `sendToOwner`. It runs the gate's mailbox-level checks under the same
`channel_account` row lock as a dispatch reservation: a paused, disconnected or unhealthy mailbox (`account_unhealthy`), failing DNS (`dns_failed`) and a full daily cap
(`account_cap`) refuse it, and a sent notification counts toward that mailbox's daily cap. It reaches one kind of
address only: the current sign-in address of an owner of that workspace. The address is read from the database when
the mail is sent, first before a place under the daily cap is taken and again by the mailbox transport before it
connects, whatever the caller or the stored destination says. Anything else is refused (`not_owner_address`): a member
or admin, a connected mailbox, a contact, an owner of another workspace, or an owner who has left, lost the role or
changed their address. Owner mail has its own entry (`sendToOwner`); the normal `send` refuses every recipient who is
not a contact and has no switch to skip that. It carries no unsubscribe link and no postal address, creates no contact,
and does not look at or change a contact with the same address. The test mail (`mailboxes.send_test`,
`email/test-send.ts`) uses the same functions and the same check.

## Approval, and what an agent cannot do

Agents cannot decide a ticket except an owner assistant through the MCP `approve` tool ("Approving in chat" below),
open or widen an auto-send limit (`auto_send_limits.open` needs a person signed in to
the web app; no key, OAuth client or chat setting grants it), read credential values, or change
`agentMayApproveOutbound` (the action refuses unless `via` is web; the setting is no longer read).

The approval mode (`apps/core/src/registry/approval.ts` `approvalRequirement`) applies to an
owner assistant only: an API key or OAuth client whose role is `owner`. A person in the web app or CLI never waits;
every other principal (a member or admin key, a tool's job, a user over MCP) keeps `needsApproval`, and the existing
exemptions (conditional no-spend, a dispatch ticket's cost, the sequencer host, subscribers, granted jobs) are
unchanged. For an owner assistant, in order: (1) with the spending limit on, a paid action whose estimate is more than what is left today
(UTC day) or this month is refused `budget_exceeded`, with no ticket, in every mode and before any launch question;
(2) a launch submit asks unless the mode is `within_limits` and the launch's recipient count (handed to the gate by
the launch's own check, from locked launch facts) is within `maxRecipients`; without those facts it asks; (3) one of
the six single-message actions (`SINGLE_MESSAGE_ACTIONS`, matched by id and by the tool that serves it) asks only in
`ask_every`; (4) any other outbound action always asks (warmup start, held-message release, VoyCiv campaign
operations); (5) a paid action without an estimate always asks, and so does a purchase of a domain or a mailbox (see
below); its ticket carries no maximum (`preview.cost: null`, with a
`costNote`). When a person approves it in the web app or the local CLI, it runs with no per-run maximum, still bounded
by the spending limit, when one is on, and the reservation each provider or AI call makes; approved in chat by an assistant (or
decided by any API key, OAuth client or MCP user) it does not start (`conflict`, `reason: 'no_maximum'`). With an
estimate that fits, it runs except in `ask_every`; (6) a write or admin action runs, unless it records a permission
grant (next paragraph). A paid
`tools.check` (`deep: true`) still asks in every mode. What the mode lets run is still bounded: the execution budget
(the estimate) travels with the run and every billable attempt reserves its money first (against the spending limit too, when one is on), so the
mode decides who is asked, never how much may be spent. The policy gate re-checks every message at send time.

**Permission grants.** A grant is what the send gate trusts, so an assistant cannot make one on its own word. A direct
call of `permission.record` with `kind: "grant"`, or of `voice.consent.record`, by any key, OAuth client or MCP user
raises a ticket in every approval mode (`preview.reason: "permission_grant"`). The ticket's title names the person, the
channel, the purpose and the evidence the assistant gave. A withdrawal never waits for anyone. A CSV import
(`import.csv.start`) with the lawful basis `consent` follows the same rule, because it records a grant for every new
email address in the file: started by anyone but a person in the web app or the local CLI, it waits for a person in
every approval mode, and nothing is imported before the yes. Its ticket gives the number of rows, the number of
different email addresses in them (one row can hold many; it is the most the yes can record consent for)
and the assistant's statement. When the file cannot be read to the end, the ticket says so and counts the
addresses before the break, because the import still saves rows from that part. An import with any other basis does not
wait under this rule; the approval mode's usual rules apply. One limit: a ticket shows what the assistant claims, it
does not prove it.

**Buying domains and mailboxes.** A domain is not refunded, and the provider charges a mailbox again at every renewal,
outside ZTR's limits. So `mailbox_providers.domains.buy` and `mailbox_providers.mailboxes.buy` raise a ticket in
every approval mode, also when the estimate fits the spending limit (`PURCHASE_ACTIONS` in `registry/approval.ts`: a fixed list
of action id and tool id, so no other tool can claim one; `preview.reason: "purchase"`). An estimate over the spending limit is
refused first, with no ticket, and the message says that a person raises the limit in Settings. A person in the web app
or the local CLI needs no ticket for their own purchase, but the spending limit, when on, counts for them too. A purchase
is always a call of its own: another action cannot make it, whoever started that action (`forbidden`,
`reason: "purchase_nested"`), and cannot approve its ticket either: `approvals.decide` called by another action is
refused for every ticket (`reason: "decision_nested"`). A ticket whose estimate says that nothing can be bought now
(`preview.cost.buysNothing`: too little balance, a price above `maxUsd`, billing that is not monthly) has a maximum of $0,
and a yes to it never buys, also when the reason is gone by then (`conflict`, `reason: "ticket_buys_nothing"`). Asking again
closes a waiting ticket whose price is out of date and raises a new one.

The router (`tools/router.ts`) holds the second line for `mailbox.provision@1`. Only the tool that provides it, or core,
may use it, and it never falls back to another provider. The buying methods (`PURCHASE_METHODS`) are served only to
those two actions: the executor tells the router that the call is one of them, and nothing else can. Every other paid
action, of the same tool or of another tool that provides the capability, a job, and core itself get `forbidden`
(`reason: "purchase_only"`), in every mode and also when a person started them. The buying methods run only under an
execution budget (the approved ticket's maximum, or the estimate of a person's own click); without a price nothing is
bought. Each item reserves at most what is left of that budget, never the declared worst case, and the provider is told
that amount as the most the item may cost, so a price that rose after the yes buys nothing. The real cost settles the reservation. After an
error the whole reservation counts as spent, unless the provider says that nothing was charged. The spending limit counts
a purchase like any other money. A purchase is recognised by a mark that the router alone writes on the reservation and
the ledger row (a run id that starts with `purchase:`; `usage.reserve` refuses one), not by the tool id.

What these limits do not hold: **renewals**. The provider charges a bought mailbox again every month, and a kept domain
every year, from the account the person has there. ZTR makes no such call, so no limit sees or stops it. The ticket and
the web page say the monthly amount before the purchase. It ends when the mailbox is cancelled, in the open card of the
provider, with `mailbox_providers.mailboxes.cancel` or at the provider; uninstalling the tool or deleting its key cancels
nothing. ZTR never adds money to a balance. An order whose answer was lost is never sent again and counts as spent; only
the provider's own list settles it.

**The password of a bought mailbox.** `mailboxes.connect_bought` asks the provider for it (`credentials` of
`mailbox.provision@1`), stores it encrypted as `smtp_imap`, bound to the mail servers that came with it, and then runs
the same rules and checks as `mailboxes.connect` (`email/connect.ts`). Only this action gets an answer from
`credentials`: the router refuses every tool, the one that provides it included. (A tool's own code holds its
provider's key, so this stops a request through core, not a malicious tool.) The password is in no output, event, ticket
or log. When the provider call fails, only its error code goes further, never its text; a mail server's error text that
repeats the password is replaced. It works while assistants may not enter keys, because nobody types one. It never takes
over a mailbox that was connected in another way, and repeating it does not undo a pause. A Microsoft mailbox is refused
with a pointer to the Microsoft sign-in.

Limits (`limits.get`, `limits.update`): the approval mode, `chatApprovals`, the spending limit (a switch,
`workspace_settings.spending_limit_enabled`, off for a new workspace, and `ai_budget.perDayMicros` / `perMonthMicros`;
UTC day) and the launch recipient limit. The limit counts money, not credits, and no renewal a provider charges by
itself. An assistant may switch it on, lower an amount or tighten the mode. Loosening anything (the limit off, a higher
amount, a looser mode, chat approvals on, a higher mailbox cap, a looser rule of a sending tool) needs a person: limits
need a signed-in web session (`kind: 'user'`, `via: 'web'`), and a looser sending rule from anywhere else waits on an
approval ticket. An API key over REST or the CLI client is never a person, whatever it sends; a refused limit is
`forbidden` with `{ field, hint }`, never a ticket.

Two local commands write the database directly with `DATABASE_URL`, so an assistant with a shell on the server could
run them. `ztr limits set` therefore only tightens: one looser value refuses the whole call (exit 1, nothing written)
and prints the address of the Settings page. `ztr token create --operator` needs a terminal on stdin and stdout and
the workspace name typed in exactly, else it exits 1 and creates no key; a key it creates shows on the Dashboard
(Recent activity: the key's name and the time, never the key). These checks stop an accident, not an attacker:
**someone with root on the server, or anyone else who can run commands in the core container or read `deploy/.env`,
can still change the database**, and so the limits and keys. They can also imitate a terminal. Give an assistant a
shell on the server only if you would trust it with that.

`limits.update` locks the settings row (`select … for update`), so two concurrent changes are serialized and the second
is judged against what the first stored. An approval is bound to a hash of what was
proposed, so an edited input needs a new ticket. An auto-send limit (standing auto-approval) always names one campaign: `auto_send_limits.open` stores
the campaign version and a hash of that version's step templates and the auto-send limit's own caps, and only the campaign
dispatcher (core's system principal sending an enrolment's step) can claim it, and only while the campaign's version
and copy still match. Inbox replies, free drafts, AI drafts and anything an agent writes never ride an auto-send limit;
an auto-send limit without a campaign, version or template hash matches nothing. A human edit of an AI draft creates a fresh approval without the
AI's grounding. The requester of a ticket cannot decide it, with one exception: a person in the
web app who holds `approvals:decide` may approve a message ticket (`kind: 'dispatch'`) they wrote or edited
themselves. Other keys, OAuth clients, MCP and CLI sessions never decide their own tickets; the owner assistant's
chat decision (below) is the one exception.

**Erasing a person cleans the approval tickets too** (`apps/core/src/privacy/approvals.ts`). A ticket keeps the input,
the preview and the result of its action, so it can hold a name, an address, evidence or a message. A ticket about the
erased person alone keeps only ids and core's own facts; if it was still waiting, it is closed (`void`, reason
`person_erased`) and nothing runs. A ticket about several people loses this person's text and, if it was waiting, is
closed when its input had to change; a waiting CSV import loses the person's rows instead and must be read again before
it can be approved. The erasure receipt counts the tickets cleaned and closed. Not found, and so not cleaned: a ticket
that names the person only by name or by a tool's own row id. Erasures finished before this step existed are not redone.

### Approving in chat

`assertDecisionAuthority` (`apps/core/src/registry/approval.ts`) is the single check of who may decide a ticket.
A person keeps the rules above. An owner assistant (`kind` `api_key` or `oauth_client`, `role === 'owner'`) may
decide a ticket only when all three hold: the workspace's `chatApprovals` is on, the call came from the MCP `approve`
tool (`ExecuteOpts.chatDecision`, set by that tool's handler only and never carried into nested calls), and the
`bindingHash` it sends equals the ticket's. For it this rule replaces "a requester may not decide" and "no key decides
a paid dispatch". `approvals.decide` through `propose_action`, REST, the CLI client or a nested call is `forbidden`
(hint "use the approve tool"); every other key or OAuth client is `forbidden` as before, and `approvals.decide`
itself never raises a ticket. Under the ticket's row lock the decision re-checks expiry, the binding, a launch's
current content hash and that the ticket's maximum still fits the spending limit (`budget_exceeded` otherwise);
an identical repeat returns the stored result. The approved action runs under the ticket's maximum
(`budget.source: 'approved'`). `agentMayApproveOutbound` is no longer read (its column stays).

**Accepted risk (owner decision).** The `bindingHash` proves the assistant read this
ticket, not that a person agreed: on the argument path nothing technical stops an assistant from approving without
asking. Where the client supports MCP elicitation (2026-07-28 revision) the question is asked in the client's own
confirmation box, which the model cannot answer, but that is also only as trustworthy as the client. The spending limit (when on),
the launch recipient limit and the send-time policy gate bound the damage; the owner can switch `chatApprovals` off,
and only a person switches it on again.

### Campaign launches: what one approval binds

A campaign is sent through a launch (`campaigns.launches.create` → `review` → `submit`). Review renders every
message once and stores it; submit raises one ticket (`outbound` + `spend`, with the maximum cost) for the whole
launch. The approval binds:

- the recipients: the people included at review (a list target is snapshotted at create; people added to the list
  later are not in the launch);
- every message's content: the launch `contentHash` (`computeLaunchHash`, `apps/core/src/campaigns/review.ts`)
  covers the campaign and version, the senders, the limits and each stored message's own content hash per recipient
  and step, so the copy sent is the copy reviewed;
- the senders: at most one per channel, a mailbox's accounts or a tool and its accounts;
- the limits: `maxPerDay`, `maxTotal` and `maxCostMicros`. They are applied, not only shown: submit (and the check
  before a ticket is raised) is refused with `conflict`, `reason: 'over_max_total'` (details `ready`, `maxTotal`) when
  the ready messages of included recipients exceed `maxTotal`, and `reason: 'over_max_cost'` (details `maxCost`,
  `maxCostMicros`) when the launch's maximum cost exceeds `maxCostMicros`; review lists both under `overLimits`. The
  launch's auto-send limit then allows exactly the ready messages approved (never more than `maxTotal`).

Only a person decides a launch ticket (`assertOutboundAuthority` in `apps/core/src/registry/approval.ts`). A key or
OAuth client deciding it gets `forbidden`, and `approve: true` on `campaigns.launches.submit` is accepted only from
a person in the web app or CLI who holds `approvals:decide`; from a key it is `forbidden`. An owner assistant may
approve the submit's ticket in chat (above). Submit is refused with `conflict` while any message is flagged (for example
`missing_variable:<name>`) or when the launch changed since review. Deciding the ticket re-checks the content hash
and voids the ticket if it no longer matches.

On approval, the recipients are enrolled under one auto-send limit bound to that launch and its content hash. A
dispatch rides it only when a stored `ready` message of the same launch, recipient, step and hash exists
(`dispatch/create.ts`); it carries `approved_by_launch_id`. Before sending, `dispatch/send.ts` checks the launch
again: a cancelled or finished launch cancels the dispatch; any other mismatch (a paused launch, a changed message)
voids the launch approval for that message and leaves it waiting for its own ticket. The policy gate
(`evaluateGate`) runs again for every message at send time: a recipient who became ineligible after approval
(unsubscribed, bounced, a tool's message limit) is skipped for that step and reported (`campaign_launch.recipient_skipped`),
never sent. With a sequencing tool as sender (VoyCiv), core starts the tool's campaign with the frozen copy inside
the person's approval; no tool job grant is added.

Needs a new launch and a new approval: adding a recipient, or changing a step, a sender or a limit. Reviewing again
replaces the stored messages and voids a pending ticket. Needs no new approval: pausing, resuming (the same frozen
messages), cancelling, and removing a recipient. Known gap: activating a new campaign version closes open auto-send
limits of older versions, including a running launch's; that launch's remaining messages then each wait for their
own ticket. WhatsApp template steps do not send template variables yet.

## Injection boundary

Models that read inbound text (reply classification, drafting from a thread) run through `runStructured` in
`@ztr/ai`: it has no tool, `stopWhen` or provider-tool options, so the model can only return an object that
passes the schema. Inbound text is wrapped as labelled untrusted blocks, and the system prompt says to treat them
as data. The principal is `ai_run`, with no permissions. Drafts also get a deterministic lint (length, spam
phrases, link count, caps, unsubscribe hint) that is advice only; a human approves every AI draft.

## Secrets

Credentials are sealed with AES-256-GCM using a per-workspace key derived from `ZTR_SECRET_KEY`, fresh nonce each
time. They are write-only: no action, tool or log returns a value. Event payloads, logs and MCP output pass a
redactor that replaces values under keys matching key, token, secret or password, and known secret strings.
A signed-in person enters them in the web app: the Connect dialog outside Settings and the
inline key field in Settings, both of which call `credentials.set` from the browser session (the value is held only in
component state, never in the query cache, URL, toast or log). A connected assistant may also save a key the person
gives it (`tools.connect`, `ai.configure`, `credentials.set`; workspace setting `secretEntry: direct`, the default): the
handler registers the value for redaction before anything else runs (`apps/core/src/credentials/entry.ts`), these actions
carry only the `admin` effect so no approval ticket ever stores their input, and action input is not written to events
or idempotency records. A person can switch that off in Settings, Sending & approvals (`secure_link`): over MCP the
same calls are then refused and the agent asks the person through a one-time link (`secrets.request_link`,
`/s/<token>`). Only the web app can switch it back on. When a value is
stored, the broker also stores a masked display hint in `credential.hint` (`apps/core/src/credentials/hint.ts`): first 4
and last 4 characters of a value of 20 or more characters, the last 4 of one of 12 to 19, nothing of a shorter one,
and one hint per string field of an object value. `credentials.list` returns that hint, never the value; rows stored
before hints existed have none and show fully masked. On a one-time link (and the same rule in the web app's
`credentialPayload`) the server decides which fields stay readable: only the
names in `SECRET_LINK_META_FIELDS` (`apps/core/src/credentials/secret-link.ts`: `provider` and `model` for an AI key,
`client_id` and `tenant_id` for an OAuth client) go to `meta`; every other field is encrypted with the value, whatever
`secret` flag the requester set (that flag only masks the input). Postgres has two roles: `ztr_owner` for migrations
and tool installs, `ztr_app` for the running core, with row-level security by workspace.

## Tools

The list of first-party tools, or modules (address, version and SHA-256 of each), ships inside the core image
(`file:///app/registry/index.json`, the default `ZTR_REGISTRY_URL`) and is trusted without a signature: whoever can
change the list in the image can change core's own code there too. The packages themselves are in the image too, or are
downloaded one by one from the releases of the `projectztr-modules` repository when a tool is installed; which of the two
is decided when the image is built. Any other
registry, in particular a remote `https://` one, is verified with Ed25519 (`index.json.sig`) against
`ZTR_REGISTRY_PUBKEYS`; installing from it unsigned or wrongly signed is refused (browsing is fine), except another
local `file://` registry with `ZTR_DEV_TRUST_LOCAL_REGISTRY=1` outside production and with no keys set. A
signature that does not verify is refused everywhere, the bundled index included, while keys are set. Packages are checked by SHA-256 and by
a strict archive scan (no absolute paths, `..`, links, devices; size and entry limits) before extraction.

**Where a package comes from.** A trusted index may name an absolute https address for a package. Core first looks
for `packages/<id>-<version>.tgz` beside a local index and uses it when its SHA-256 is the one in the index;
otherwise it downloads the address in the index, and only for the tool that was asked for. A package download
(`fetchPackage` in `apps/core/src/tools/fetch.ts`) follows at most 3 redirects. Every hop must be https, is resolved
once, refused when any of its addresses is private, loopback, link-local or metadata, and connects only to the
address that was checked. One time limit (45 s) covers all hops and the body, and one size limit (50 MB) the file;
bodies of redirects are not read. The index and signature of a `ZTR_REGISTRY_URL` are fetched without following
redirects; the newer public list below follows at most 3. The checksum
is compared before anything is unpacked. The folder of an installed version records the checksum of its package
(`.package-sha256`) and is reused for another workspace only when that equals the index's; otherwise the checked
package replaces it, and a failed install puts the old folder back. A replacement that adds an effect or an egress
host to files another workspace may run is refused: that workspace's own upgrade brings it, with its re-approval. The record says which package a folder came
from; it does not detect files changed later on the data volume. An install, an upgrade and `latestVersion` take the
newest version whose `coreApi` fits this core.

**The newer list of modules.** An image that downloads its modules also says where the newest public list is
(`registry/live.json`). Core asks for it about once a day under the switch for update checks, and when the owner presses
**Look for a new version now**: signature first, then the list, over https to checked public addresses, with at most 3
redirects each, 45 s for both, 4 KB and 5 MB. The request carries the program name `ProjectZTR` and nothing about the
installation. A list is taken only when one of the two keys in `apps/core/src/tools/list-keys.ts` signed exactly its
bytes, it has a number higher than the list in use, and every package in it is on the same server as the list. It is kept
on the data volume and its signature is checked again each time it is read. An image with every package inside, and a
server with its own `ZTR_REGISTRY_URL`, never look and never use a kept list. Code: `tools/live-list.ts`.

**What a signature proves, and what it does not.** It proves that somebody with one of the two private keys signed this
list, and that not one byte of it changed since. It does not prove that the code in a module is safe or was reviewed, that
the list is the newest one (an older signed list keeps its signature; only its number tells, so a server refuses one with
a lower number than it has), or anything about new versions of ZTR itself (see [Updates of ZTR](#updates-of-ztr)).

**There is no public key in ZTR yet.** `LIST_KEYS` in `apps/core/src/tools/list-keys.ts` is empty until the first release
of the modules, so no signature fits and ZTR accepts no list from outside. What follows describes how it works after that.

**The two keys.** The owner of the project holds both private keys. The first belongs in the protected environment
`release` of the `projectztr-modules` repository on GitHub, where signing waits for the owner's approval and only for
version tags; that protection is a setting there, not something in the code. The second stays offline, away from GitHub and from any server.
Every ZTR carries both public halves and accepts either. A public key only checks signatures and is no secret: it cannot
sign anything, so it may stand in the code.

- **The first key is lost.** Sign the next list of modules with the second one; installed ZTRs take it. Only after that
  release, change `list-keys.ts`: the next ZTR brings a new pair, made of the second key (now the one that signs, in
  GitHub) and a new one to keep offline.
- **A key is stolen.** Remove it from GitHub, sign with the other one, and publish a ZTR whose new pair is that other key
  and a fresh one, without the stolen key. Tell people to update: until they do, their ZTR still trusts it, and whoever has the key can offer it a
  module if they can also put a list where ZTR looks.

**Who may update a module.** A new version is new code in the server program. A person signed in to the web app, and the
owner's operator key over REST (which the terminal command uses), update at once. An update asked for over MCP, also by
the owner or with the operator key, raises an approval in every approval mode. It names the module, both versions and the
new effects and hosts, and the yes counts only for that installed version and that package: if either changed, it has to
be asked again. If a newer version appears between the question and the update, the call is refused and nothing is
installed. Ordinary API keys, member keys, jobs and tools are refused. Installing a module needs no such approval,
and the usual rules for new permissions and risk acknowledgement apply.

**New permissions of an update.** While a module waits for them, none of its actions, checks, test calls, lists or
background results run. Only the two that may update at once can allow them, with a call that names every one
(`allowNewPermissions` of `tools.connect` or `tools.configure`; the web app sends the names it shows beside Connect). A call
that leaves one out is refused, and so is one made by another action. Saving settings or a key keeps the module waiting.
Only the same two can uninstall it meanwhile, because an install afterwards would bring it back without the pause.
This covers a module that already waits. **It does not cover one that does not wait:** an assistant can uninstall such a
module and install it again, both without a question. It then has the newest version with everything that version asks for,
without that pause, and nobody was asked (SR-47).
Two things still run, because they only protect people: what a module marks as only stopping messages (`restrictOnly`), and the
privacy functions.

Provider HTTP goes through an egress fetch that allows only hosts the manifest declares, over https, never a
private, loopback, link-local or metadata address, without following redirects.

**Tool credentials are bound to their install.** A tool provider uses exactly one credential name,
`tool.<toolId>.<providerId>` (`toolCredentialName` in `apps/core/src/tools/lifecycle.ts`). `tools.configure`
refuses any other name with `forbidden` before a check runs, and every provider path (health check, capability call,
message transport) refuses to decrypt a name that is not the derived one. For a provider with a `baseUrlSetting`,
only a person (`kind: 'user'`) may change that setting while a key is saved; any other principal gets `forbidden`
and re-enters the key for the new address through `secrets.request_link`.

**Paused tools and stops.** The scheduled health check pauses a tool only after 3 consecutive failed checks,
re-checks a tool it paused on every run and reactivates it when the check passes; a tool a person paused stays
paused. While a tool is paused, core still runs the subscribers and background jobs it marked `restrictOnly`
(`restrictOnly()` in `@ztr/sdk`): handlers that only stop, remove, withdraw or suppress. VoyCiv marks its stop
subscribers and its removal job, so an opt-out received while it is paused still reaches the sequencer once the
tool can reach it again (the removal job retries). The executor refuses every action of a paused tool with
`tool_inactive`, with one exception: a read the tool marked `storedDataOnly` (every effect `read`;
today only the Inbox `threads`/`messages` reads of WhatsApp, Telegram and Voice) still runs so stored threads stay
readable. During that run core refuses `ctx.capability`, `ctx.secrets`, `ctx.enqueue`, `ctx.emit` and any nested
action that is not read-only, so it reaches no provider and changes nothing. Writes, sends, outbound and spend actions
of a paused tool stay refused for people and keys alike, and an incompatible tool, one waiting for re-approval, one
not configured or one waiting for a key is not widened. The approval gate is unchanged.

**Public egress (`public:*`).** A provider may declare the exact egress token `public:*` (`PUBLIC_EGRESS` in
`@ztr/sdk`); no other `public:` form is accepted. Its `ctx.fetch` then reaches any public host over http or https
(`publicEgressFetch` in `apps/core/src/tools/egress.ts`). Every hop is resolved and refused when any address is
private, loopback, link-local, CGNAT, multicast, reserved or a metadata address (`isBlockedAddress`), and the
connection goes to the checked address (no second DNS lookup, so DNS rebinding cannot switch it). Redirects are
followed manually, at most 5, each re-checked; `Authorization`, `Cookie` and `X-Api-Key` are dropped when a
redirect changes origin. The manifest allows it only on a provider with `mode: "code"` or one that declares
`baseUrlSetting` (the tool setting holding a user-configured base URL, such as a self-hosted Umami or Twenty);
never on a sidecar. Used by scraping, analytics, outgoing-webhook and self-hosted CRM tools.

**Webhook signature schemes.** A manifest's `webhooks[].verify` is one of `hmac-sha256`, `hub-signature-256`
(Meta), `stripe-signature`, `telegram-secret-token`, `calendly-signature`, `retell-signature` and `svix`
(Standard Webhooks headers accepted too); `apps/core/src/ingress/webhooks.ts` registers one verifier each. All
compare with `timingSafeEqual` over the exact raw body, refuse a missing secret or header, and enforce a
timestamp tolerance where the scheme signs one (Stripe, Retell and Svix 5 minutes, Calendly 3 minutes). The
endpoint secret is the credential `<toolId>.webhook.<slug>`.

**Public tool pages (`GET /p/:slug`).** A tool entry may export `renderPage(ctx, { key, viewId })`. The slug
is `<toolId>.<workspaceId>.<key>` (`toolPageSlug` in `@ztr/sdk`); the key is the tool's own random page key
(16-128 base64url characters) and is the only thing guarding the page, so it must be unguessable. Core answers 404
for a malformed slug, an unknown tool or workspace, a tool that is not active there, or a `null` render; a
throwing renderer gives a generic 500. Pages are served with `script-src 'none'` (no scripts at all, remote or
inline), `frame-ancestors 'none'`, `form-action 'self'` and `no-store`. `viewId` is a random per-browser-session
id in the `ztr_pv` cookie (HttpOnly, SameSite=Lax, path `/p/`), for counting views, not tied to a person.
Caddy routes `/p/*` to core.

## Updates of ZTR

An update replaces the code of the whole installation, so whoever starts one decides what runs there. How it looks for
the person is in [updates.md](updates.md).

**Who can start one.** Only the workspace owner, signed in to the web app, with a call of their own
(`OWNER_IN_PERSON_ACTIONS` in `apps/core/src/registry/execute.ts`: `system.update.install`, and also
`system.update.check` and `system.update.settings`). Every key, the owner's operator key too, every assistant, the CLI,
admins, members, tools, jobs and core itself are refused before anything else is looked at. No approval ticket is made,
and one that is there anyway starts nothing. An assistant may read the state (`system.update.get`); the release notes
in it reach it marked as text from outside. Core cannot tell the owner from somebody who uses the owner's signed-in
browser. Anyone who may use Docker or change the folder of ZTR on the server can update it there.

**What the host accepts from the container.** No container gets the Docker socket. Core can only leave one file,
`request.json`, in `deploy/update/request`: an id, a version number and a time. It is never a command, a path or an
address. systemd on the host starts `deploy/updater.sh`, which trusts nothing in that file. It must be a regular file of
at most 1 KB with exactly these three fields, not older than 15 minutes, and name a version that is newer than the one
the host itself knows to be installed and that is a release (a tag `v<version>`) in the repository of the account in
`ZTR_IMAGE_ADDRESS`. That address and the clone's `origin` are read on the host and must agree. One fixed command of
the service runs as root: it moves the file, unread, to a folder no container sees. The rest runs as the user who
installed ZTR.

So somebody who controls core can start an update to a real, newer release without the owner's click, and can hold up
updates. They cannot choose other code, an older version, or a command.

**Why a release is trusted.** Because it comes from the project's GitHub account, over an encrypted connection: the code is the tag in its
`ProjectZTR` repository, the images are the ones it published on `ghcr.io`. There is no other check: neither tags nor
images are verified against a signature. **Whoever controls that account can change every installation that presses
Install**, or that runs `deploy/upgrade.sh`, and an update runs with the rights of a user who may use Docker, which is as
good as root. A new release is never installed without somebody asking for it on that installation.

**What the check tells others.** The daily check asks `api.github.com` for the public release list, and, where the modules
are downloaded, asks GitHub for [the newer list of modules](#tools). Each request has the program name
`ProjectZTR` and nothing about the installation: no version, id or cookie. The answer is limited in size and time, comes from a checked
public address, and is shown as plain text. The owner can switch the check off.

## Not yet enforced

- **Tool code runs in the core process.** The manifest declares effects and egress, and the host enforces egress
  for provider fetches and approval for actions, but a tool's own JavaScript is not sandboxed. Treat tools as
  trusted code until the signing key and review process exist.
- **No production registry key.** `ZTR_REGISTRY_PUBKEYS` is empty; that is intended with the bundled registry and
  only needs a key once a remote registry is used.
- **A tool can read every key that is saved in the workspace**, not only its own, because its code runs inside core.
- **Container hardening is basic.** Non-root users, internal networks and memory limits are set in the images and the
  compose file. The containers may still write to their own file system, and no Linux capabilities are taken away.
- **Backups are not encrypted.** A backup holds your contacts and messages in plain form, and the `.env` file beside it
  holds the key to the saved passwords. Keep both away from shared storage, and apart from each other.
- **Mail servers in your own network are allowed**, because some people run their own. So an owner or admin who connects a
  mailbox can find out which addresses and ports answer inside the network of the server.
- **Paid checks after an import run without a question.** With **Verify on import** switched on in the verification tool,
  each CSV import may check up to 1,000 new addresses with the paid service you connected. Only the spending limit stops
  it, and that is off until you switch it on.
- **The spending limit is not exact.** When a service does not say what a call cost, ZTR counts the list price or the most
  the call may cost, so the figure can be too high. It can be too low as well: an AI call that failed after the model
  answered may not be counted, and a phone call with Retell's dearest model or to a far country can cost more than the $4.40
  held for it. After a crash a page of search results may be paid for twice. Set a limit in your account at the service too.
- **No external security review.**
- **ZTR has no rules by country.** Whoever sends is responsible for the law where they send.
- **Sidecar provider mode** is in the manifest and SDK, no sidecar tool ships yet.
- The installer's owner options pass the owner password as a command-line argument inside the core container (SR-31). The
  setup link, the normal way, does not.

These are the points that matter most to somebody who runs ZTR, not every known weakness. A number such as SR-31 on this
page is our own reference. Questions go to the address in [SECURITY.md](../SECURITY.md).

## Rate limits and health signal

- **`/api/auth/*`** (Better Auth): core counts three things, each with its own counter of 10 requests per minute per
  client IP: sign-in (`/api/auth/sign-in/*`), client registration (`/api/auth/oauth2/register`) and the token endpoint
  (`/api/auth/oauth2/token`). So an assistant that refreshes its token does not use up a person's sign-ins. Session
  reads and the other `/api/auth/*` calls are not counted by core: every page load makes some.
  Better Auth's own limiter (on in production: 3 per 10 s on sign-in, sign-up and password routes, 100 per 10 s
  elsewhere) keys on the same client IP: core resolves it through `ZTR_TRUSTED_PROXIES` and always overwrites
  the `x-ztr-client-ip` header Better Auth reads, so a client cannot set it and users behind one edge hop do not
  share a bucket (SR-1). IPv6 addresses are grouped per /64.
- **Claiming the instance** (`POST /api/v1/system/claim`, the first-run page): its own limit of 10 attempts per minute
  per client IP, right or wrong, so the setup token cannot be guessed at speed. The token is checked before the
  password is hashed, so without it nobody can make core do that slow work.
- **A new password for the owner** (`POST /api/v1/system/reset-password`) has the same limit and the same check, counted on
  its own. The link comes only from `./ztr reset-password` on the server: no page, API key or assistant can make one. It
  works once, for an hour, and a newer one replaces it; only its hash is stored. Using it ends every session of the owner,
  also of a sign-in with the old password that is under way, and writes the event `owner.password_reset`. API keys and
  connected assistants stay; remove those in Settings.
- Public POST bodies are capped while they stream in, so a chunked request without `Content-Length` is cut off
  too (SR-10): `/in/*` at 1 MiB (`400 invalid_input`), `/f/*`, `/u/*` and `/s/*` at 64 KiB (`413`).
- The in-memory counters hold at most 50,000 keys each; when full, keys of earlier windows are dropped once per
  window and then the oldest keys, so the cost of a hit stays bounded (SR-11).
- **`/s/:token`** (one-time secret links, GET and POST): at most 5 requests per minute per link token, whatever
  the client address. The token is hashed for the counter key and never kept.
- Over the limit, core answers `429` with `Retry-After: <seconds until the window resets>` and
  `{"error":{"code":"throttled",…}}`.
- The counters are in-memory fixed windows (`apps/core/src/http/limits.ts`): one core instance only, reset on
  restart. Enquiry forms (`/f`) and webhooks (`/in`) keep the Postgres-backed per-workspace limiter
  (`apps/core/src/ingress/rate-limit.ts`).
- **Client IP** (`apps/core/src/http/client-ip.ts`, also used by the form limiter): core reads
  `X-Forwarded-For` right to left and takes the first address that is not in `ZTR_TRUSTED_PROXIES`.
  Caddy keeps a client-sent `X-Forwarded-For` only from peers in the same `ZTR_TRUSTED_PROXIES`
  (`deploy/Caddyfile`), and always appends its own peer.
  - Direct mode: `ZTR_TRUSTED_PROXIES` is empty for Caddy and core. Caddy replaces any client-sent value, so the
    key is the real peer address and a client cannot pick its bucket.
  - Behind-proxy mode (`deploy/docker-compose.behind-proxy.yml`): Caddy and core both get
    `ZTR_TRUSTED_PROXIES=private_ranges`. Core skips the edge proxy's private address (the same for every
    user) and keys on the address the edge saw. If the edge itself sits behind another proxy or CDN, the edge
    must forward that hop's `X-Forwarded-For` (trust it there), and `ZTR_TRUSTED_PROXIES` in `deploy/.env` must
    list that hop's ranges too (`private_ranges <CIDR> …`). Otherwise every user arriving through the same
    CDN node shares one bucket.
  - `X-Real-IP` is not read (any client can send it).
- **`/healthz`** (core; also the container healthcheck) returns `200 {"status":"ok","db":true}` when healthy, and
  `503 {"status":"degraded","db":true,"reason":"job_stuck: <queue>"}` while a pg-boss job has been `active`
  for more than 15 minutes. If the job table cannot be read, the reason is `jobs_unreadable`. If the database is
  unreachable: `503 {"status":"degraded","db":false}`.

## Backups

`deploy/backup.sh` (`./ztr backup`) runs `pg_dump` (custom format, compressed) inside the postgres container, using the
role and database from the container's own environment, and writes `ztr-<UTC timestamp>.dump` (mode 0600) to
`deploy/backups` (mode 0700) or to `--dest`. It keeps the newest 14 (`--keep`) and writes through a `.tmp` file, so a
failure leaves nothing partial. Beside each dump it copies `deploy/.env` to `ztr-<UTC timestamp>.env` (mode 0600, never
inside the dump, never printed) and prints that path: the file holds `ZTR_SECRET_KEY`, without which the dump's
credentials, suppression fingerprints and unsubscribe links are unusable. Store those files apart from the dumps, and
both on another machine too: the default folder is on the disk ZTR runs on. Nothing makes a backup every day by itself;
`deploy/upgrade.sh` makes one before each update. Dumps hold customer data and sealed credentials: keep them off shared
storage.

`deploy/restore.sh <file>` (`./ztr restore`) puts one back. It loads the dump beside the live data first, so a broken file
changes nothing, and removes the live data only when ZTR is healthy with the restored data. When the `.env` file beside
the dump holds another key than `deploy/.env` (a backup from another server), it takes `ZTR_SECRET_KEY` and
`BETTER_AUTH_SECRET` from it; the passwords and the address of the installation stay. Files of installed tools are not in
a backup: on a new server every tool is paused ("tool files are missing") until `tools.upgrade` or `tools.install` fetches
its files again, from the same trusted registry and with the same checksum check as a first install; Settings, Workspace,
Updates and modules does it for all of them. The tool keeps its data, settings and keys. When its package is not
exactly the one the backup knew, what the old one was allowed to do cannot be compared, so it waits for re-approval.

On first boot core stores a check value of `ZTR_SECRET_KEY` (an HMAC of a fixed constant under a derived key, table
`instance_key_check`); on every later boot, and after a restore, a different key makes core refuse to start with a message
naming `ZTR_SECRET_KEY` and this section, instead of silently losing every suppression and credential. The way out is the
key from the `ztr-<timestamp>.env` that was saved with the dump: restore with that file beside it.
