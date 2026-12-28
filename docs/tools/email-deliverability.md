# Email deliverability

Warms up your mailboxes and watches how they are doing. If a mailbox bounces or draws complaints
too often, the tool automatically halves how many emails it may send per day and keeps an
alert open until things recover.

Tool id `email-deliverability`, kind `hybrid`, provides `mailbox.warmup@1`, risk `medium`.

## What it does

- **Warm-up.** `deliverability.warmup.start` and `.stop` switch the warm-up provider on or off for
  a mailbox. Warm-up means the provider's own network sends and replies to mail from your mailbox
  to build its reputation. You connect the mailbox inside the provider's dashboard first; this
  tool never gives the provider your mailbox password. Starting warm-up counts as outbound
  activity, so agents need approval for it.
- **Status per mailbox** (Settings, Tools & integrations, in the settings of this tool; for an assistant
  `deliverability.status`): DNS (MX, SPF, DMARC, from the mailbox check),
  blocklists and warm-up state (from the provider), sent count, bounce rate and complaint rate over
  the last 7 days, and the daily cap.
- **The cap rule.** Over the trailing 7 days, a **bounce rate over 5%** or a **complaint rate over 0.3%** halves that
  mailbox's daily cap (rounded down, never below 1) and opens an alert. The web app does not show the alert, only the
  lower cap; an assistant reads it with `deliverability.alerts` (which mailbox, why, the old and the new cap). It
  happens once per problem: it does not halve again on every check. A mailbox needs at least 20 sends in the window
  (setting `minSends`) so a few bounces on a new mailbox do not trigger it. The cap is **not raised automatically** when
  rates recover: the alert closes, and a person raises the cap when they are ready, at the mailbox under Settings, Tools
  & integrations.
- **When it checks.** On every hard bounce and complaint event, and on demand with `deliverability.refresh`. Daily
  counts are stored in the tool's own tables.

How the cap is lowered: the tool asks core with the event `deliverability.cap_lower_requested`.
Core's cap hook (`apps/core/src/email/cap-guard.ts`) applies it only when the event comes from this
tool, the tool is installed, and the new cap is lower than the current one. The tool cannot
raise a cap or send mail. Sending always stays with core's dispatcher and policy gate.

Actions: `deliverability.status`, `deliverability.alerts` (read), `deliverability.refresh`,
`deliverability.warmup.stop` (write), `deliverability.warmup.start` (write, outbound).

## Recommended option and why

Recommended: **MailReach** (`mailreach`). Warm-up plus inbox-placement scoring in one tool.

**MailReach** (`mailreach`): warm-up and inbox-placement scoring in one tool, with an API.
Alternative, built but not recommended: **Warmup Inbox** (`warmup-inbox`). Nothing falls back to the
alternative by itself: with no key for MailReach the tool shows "needs a key" and its actions
say so, naming MailReach and its sign-up page.

## How to get the key

1. Sign up at https://www.mailreach.co/ (Warmup Inbox: https://app.warmupinbox.com/signup).
2. Connect your mailbox inside their dashboard, with the same address as in ZTR, and switch warm-up on for it.
3. Copy the API key: at MailReach in the settings of your project, at Warmup Inbox on
   https://app.warmupinbox.com/account/api-key.
4. In ProjectZTR, install the tool and send the key with a secure link
   (`secrets_request_link`); never paste it into chat.

Prices (read on the providers' pages on 2026-12-25; billed there every month, ZTR adds nothing):

| | MailReach | Warmup Inbox |
|---|---|---|
| One mailbox a month | $19.50 | $19 (Basic), $59 (Pro), $99 (Max) |
| To try it | no free warm-up | free plan with 15 emails a week; 7-day trial |

Neither provider is called without your key.

## Limits

- The rule counts what core's delivery events record (accepted, bounced, complained). Soft bounces
  that were not recorded are not counted; complaints arrive only if a provider feed or the
  mailbox reports them.
- Blocklist status comes only from the warm-up provider's report. If it does not give one, the
  column shows `unknown`.
- MailReach reports blocklists only for domains it watches; a domain it does not watch stays `unknown`.
- Starting warm-up resumes a mailbox that is paused. At MailReach an account that never had warm-up switched on must
  be switched on there once. At Warmup Inbox a start takes one free place of your plan, and a pause gives it back.
- Warm-up states: `warming`, `paused`, `off` (not switched on at the provider), `signed out` or `needs attention` (the
  provider cannot use the mailbox), `stopped` (by the provider), `not connected` (the provider does not have this address).
- Halving the cap reduces sending until you raise it again by hand.

## Risks

- Both connections follow the vendors' API references as of 2026-12-25. After the first start, look in the provider's
  dashboard that the mailbox is warming.
- Warm-up sends real mail from your mailbox through the provider. Keep your daily cap in mind and
  stop it if the mailbox is used for other things.
