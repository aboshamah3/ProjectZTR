# LinkedIn outreach

## What it does

Keeps a daily list of LinkedIn steps (send an invite, send a message, follow up, visit a profile) for the
people you work with. You do each step yourself in LinkedIn and tick it off. Nothing is sent from your
account by the recommended option.

- Tasks live in `tool_linkedin_outreach.task`, one row per step, tied to a person of this workspace. Deleting
  or erasing a person deletes their tasks; a privacy export includes them.
- Actions: `linkedin_outreach.task_add` (`{ personId, kind, dueAt?, note? }`), `linkedin_outreach.task_complete`
  (`{ taskId, outcome: done | skipped }`), `linkedin_outreach.tasks_due` (open tasks due now) and
  `linkedin_outreach.tasks_list` (the queue). Events: `linkedin_outreach.task_added`, `linkedin_outreach.task_completed`.
- Other tools can add tasks through the `task.queue@1` capability (`enqueue`, `complete`).
- In the web app, tasks that are due stand on the Dashboard under **Needs your review**, with **Done** and **Skip**.
  There is no page with the whole queue: an assistant reads it with `campaign` (`tasks`, `tasks_due`), adds a task with
  `task_add` and ticks it off with `task_complete`.

With an automated option (below) the tool also sends connection invites: `linkedin_outreach.invite`
(`{ personId, note, purpose? }`) asks the core to send one. The core checks the person's LinkedIn permission and
suppression (the outbound gate), then waits for a person to approve that one message. Only after the approval
does the core call the provider. The tool never sends on its own.

## Recommended option and why

Recommended: **Manual task list** (`manual`). No account risk: you send each invite yourself from a daily list, nothing automates your LinkedIn account.

**Manual task list** (`manual`) is recommended. It needs no key and puts your LinkedIn account at no risk:
LinkedIn's user agreement does not allow automation tools, and accounts that use them can be restricted.

Alternatives (built, not recommended; both are marked `risk: high`):

- **Unipile** (`unipile`): sends the invite through your LinkedIn account connected to Unipile.
  ZTR stores a person's public LinkedIn address, so it first asks Unipile for LinkedIn's own id of that person
  (one profile visit). Somebody you are already connected with, or already invited, is not invited again.
- **HeyReach** (`heyreach`): adds the person as a lead to one of your HeyReach campaigns; the campaign sends the
  invite. Use `{ztr_note}` in the campaign's invite text so the approved note is used. A campaign that has finished
  starts again with the new lead. A paused, cancelled, failed or draft campaign is refused, because it sends nothing.

Before an automated option can be chosen, a person signed in to the web app must acknowledge its risk
(`tools.acknowledge_risk`, `{ id: "linkedin-outreach", providerId: "unipile" | "heyreach" }`). Until then
`tools.configure` refuses it (`forbidden`, `details.reason: "risk_ack_required"`) and the core never uses it.
An agent, an API key or a tool cannot acknowledge for you.

Without a key for the chosen automated option the tool is `needs_key` and names that option and its sign-up
page. It never switches to another option on its own.

## How to get the key

- Unipile: sign up at https://dashboardv2.unipile.com/register, connect your LinkedIn account, then create an API key in
  the Unipile dashboard. Copy the id of the LinkedIn account (it starts with `acc_`) into the tool settings
  (`unipileAccountId`). An account made before Unipile v2 has an id without `acc_`: also enter its API host ("DSN", for
  example `api8.unipile.com:13851`, `unipileDsn`).
- HeyReach: sign up at https://www.heyreach.io/ and create an API key under Integrations. Once the key is saved,
  choose the LinkedIn sender account and then one of its campaigns from HeyReach's own lists in the tool settings
  (`heyreachAccountId`, `heyreachCampaignId`; `tools.options` with `resource` `accounts` or `campaigns`, both free
  reads). Before each invite the tool checks that the saved campaign is run by the saved account and is
  running; if HeyReach cannot be reached, the invite is refused. The connection's check also says when your LinkedIn
  account is signed out at HeyReach.

Store the key with the secure link the setup gives you (never paste it into a chat).

## Limits

- At most **20 invites a day** (UTC). With the manual list, invite tasks beyond 20 done today are held back
  until tomorrow and cannot be marked done. With an automated option, the 21st invite of the day is refused
  before anything is sent (`quota_exhausted`, `details.reason: "daily_invite_cap"`) and the message waits for
  review. The `dailyInviteCap` setting can lower the limit for automated sends, never raise it.
- An invite note is at most 300 characters. LinkedIn itself allows a free account about 5 invites with a note a month,
  of at most 200 characters; a paid account 300 characters, 80 to 100 invites a day and about 200 a week (figures of
  Unipile, 2026-12-25). HeyReach names about 100 invites a week for one account and waits until the next day when a
  limit is reached. When LinkedIn refuses an invite because of its limit, nothing is sent and the message waits for review.
- When the answer to an invite is lost, ZTR does not send it again: the message waits for a person, who looks at the
  sent invitations on LinkedIn. It counts for the daily limit.
- Every automated message needs its own human approval; auto-send limits never approve LinkedIn messages.
- A person needs a LinkedIn contact point (their profile address, `linkedin.com/in/…`) and a recorded LinkedIn permission for the
  purpose before anything is sent.
- Automated sends cover connection invites only; messages to existing connections are manual tasks.
- Prices on 2026-12-25: Unipile EUR 49 a month with up to 10 accounts (7-day trial); HeyReach $79 a month for each
  sender (14-day trial). Neither charges per invite.

## Risks

- LinkedIn may restrict or ban an account that uses an automation tool. This is the reason the automated options
  need an explicit acknowledgement from a person, and why the manual list is recommended. An acknowledgement never
  replaces a missing right: permission and suppression still apply to every message.
- Both connections follow the vendors' API references as of 2026-12-25. Send one invite to somebody you know first,
  and look on LinkedIn that it went out.
