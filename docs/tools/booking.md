# Meeting booking

## What it does

Gives each person a link to book a meeting with you. When they book, the tool:

- stores the meeting once (`tool_booking.booking`, with its history in `tool_booking.booking_event`), even when the
  provider delivers the same booking webhook twice;
- ends the person's live campaign enrollments (`campaigns.unenroll`, reason `meeting booked`), so no further
  follow-up is sent;
- moves **one** deal, the one the meeting is for, to the **Meeting booked** pipeline stage (`deals.move`, only
  forward: a deal already at or past that stage is not moved). Which deal, in this order:
  1. our deal reference in the webhook, only where the provider returns it (today neither Cal.com nor Calendly
     does, so this step is off);
  2. the deal of the most recent unexpired link handed out to the person **for a deal** (`booking.link` with a
     `dealId`; a link handed out without one names no deal and never hides a deal's link);
  3. the person's only open deal.

  Steps 1 and 2 count a deal only while it is open: a link for a deal that was won or lost since falls through to
  step 3. A rescheduled meeting stays with the deal its first booking was for, while that deal is open. A person with
  no deal at all gets one created in Meeting booked. A person with several open deals and nothing naming one: no
  deal moves, the meeting is stored with "needs a deal", the tool emits `booking.needs_deal`, and the Dashboard
  lists the meeting under **Needs your review** with the open deals to pick from (`booking.assign_deal`). An assistant
  finds it with `report` `decisions`.
- emits `booking.booked` (`{ bookingId, provider, personId, dealId, startsAt, endsAt }`); a cancellation marks the
  meeting cancelled and emits `booking.cancelled` (a cancelled meeting never moves a deal back). A reschedule cancels
  the old meeting and books the new one, with the same deal, in whichever order the service reports the two.

Actions:

- `booking.link` (`{ personId, dealId?, providerId? }` → `{ url, provider }`, the link to send). It comes from the
  active booking service, or from the connected one named in `providerId` (`cal-com`, `calendly`,
  `builtin-freebusy`); no other one steps in. A **write**: it stores the link handed out
  (person, deal when given, provider) for 30 days, so a booking made through it can be matched to its deal. A deal
  that is not the person's is refused (`not_found`). Over MCP it goes through `propose_action`, not
  `run_read_action`; it never bills (the provider call that builds the link is free).
- `booking.list` (meetings, newest first: all, one person's, or one deal's with `dealId`), `booking.status`
  (meetings booked in the last 30 days) and `booking.record` (record a meeting agreed outside a provider; recording
  it twice books it once; the deal is found as above).
- `booking.pending_deals` (read: meetings waiting for a deal, one row per meeting and candidate open deal) and
  `booking.assign_deal` (`{ bookingId, dealId }`, a write: the deal a waiting meeting is for; moves it to Meeting
  booked, only forward, and takes it off the Dashboard's list; a deal of another person is `not_found`).

In the web app: the tool's status line (Settings, Tools & integrations), the item on the Dashboard above, and the
meetings in a deal's details (a meeting still waiting for its deal shows on none of them). An assistant reads one
person's meetings with `booking.list` and a `personId`.

The person is found from the id carried in the link (Cal.com `metadata[ztrPersonId]`, Calendly `utm_content`). An
id that is not a person of this workspace is ignored, and the attendee's email address is tried instead; a meeting
whose person is not found is still stored, without touching any campaign or stage.

## Recommended option and why

Recommended: **Cal.com** (`cal-com`). Free for one user with signed booking webhooks; people pick a time without back-and-forth.

**Cal.com** (`cal-com`) is recommended: it has a free plan for one user, people pick a time on its page
without back-and-forth, and it signs every webhook (HMAC-SHA256), which core checks before the tool sees it.

Alternatives (built, not recommended):

- **Calendly** (`calendly`): the same flow with a Calendly personal access token; webhooks are checked with
  Calendly's signed timestamp scheme. Webhooks work on every Calendly plan, also the free one, but Calendly has no
  page to add one: it takes a call to its API (see below).
- **Your Google or Microsoft calendar** (`builtin-freebusy`): no booking service. The tool reads your busy times
  from the calendar's private iCal address and `booking.link` gives a `mailto:` link that offers the person your
  next free slots; when you agree a time, record it with `booking.record`. See Limits.

Without a key for the chosen provider the tool is `needs_key` and its actions answer `needs_key` with the
provider's sign-up link; it never switches to another provider on its own.

## How to get the key

Never paste a key into a chat: ProjectZTR gives you a one-time secure link to enter it.

- **Cal.com**: sign up at <https://app.cal.com/signup>, choose a username, then Settings → Developer → API keys →
  create a key (it starts with `cal_`). Enter it through the secure link. Optional setting `calComEventSlug`: the event type to link to (the last part of its
  link, e.g. `30min`); without it the link opens your Cal.com profile with all event types.
  Webhook: in Cal.com Settings → Developer → Webhooks, add `<ZTR_BASE_URL>/in/<workspace id>/booking.cal-com`
  for Booking created, rescheduled and cancelled, with a secret; store the same secret as the credential
  `booking.webhook.booking.cal-com`.
- **Calendly**: sign up at <https://calendly.com/signup>, then Integrations → API and webhooks → create a personal
  access token with the scope `users:read`. That is enough for the link. For booked meetings to arrive by
  themselves, somebody technical makes a webhook subscription with one call to Calendly's API
  (`POST https://api.calendly.com/webhook_subscriptions`, events `invitee.created` and `invitee.canceled`, address
  `<ZTR_BASE_URL>/in/<workspace id>/booking.calendly`, and a `signing_key` of your own; the token for that call needs
  `webhooks:write` and `scheduled_events:read`), and stores the same signing key as the credential
  `booking.webhook.booking.calendly`. Without the signing key Calendly does not sign and the delivery is refused.
  Without a webhook, record a meeting with `booking.record`. Optional setting `calendlyEventSlug`.
- **Your calendar**: Google Calendar → Settings → your calendar → Integrate calendar → "Secret address in iCal format"
  (<https://support.google.com/calendar/answer/37648>); Outlook → Settings → Calendar → Shared calendars → Publish
  a calendar ("Can view when I'm busy") → ICS link (a company can switch publishing off). Enter the address through the secure link (it is a secret:
  anyone with it can read the feed). Set `builtinReplyTo` (the address people write to) and, if needed, the
  working hours, meeting length and days ahead.

The Cal.com and Calendly endpoints the tool uses (`api.cal.com/v2/me`, `api.calendly.com/users/me`) and the fields of
their webhooks follow the vendors' own documentation, read on 2026-12-25.

## Limits

- One meeting per provider booking id; `booking.list` returns at most 200 rows.
- Built-in option: times are offered and read in UTC (events with a time zone or floating times are read as UTC),
  recurring events are not expanded, all-day events block the whole day, and nothing is written to your calendar.
  It offers up to six slots, Monday to Friday, within the working hours you set.
- The stage move needs a stage named "Meeting booked" (core's default pipeline has one); if it was renamed, the
  meeting is still stored and the campaign still ends, but no stage moves.
- The Cal.com link is `cal.com/<username>`: a Cal.com organization with a web address of its own is not used yet. An event
  type name that does not exist at Cal.com or Calendly gives a link that does not open: try the link once.
- Prices: Cal.com is free for one user, Calendly has a free plan; see the provider site. The tool reports one `request` unit per API call to
  the budget breaker with no cost; the built-in option is free.

## Risks

- **Forged webhooks.** Core refuses a delivery without a valid signature before it is stored. Cal.com signs in
  `x-cal-signature-256`, Calendly in `Calendly-Webhook-Signature`; core checks both.
- **Hostile text.** Names, titles and ids from a webhook are stored as data (parameterised SQL) and are never
  rendered as HTML by the tool; the tool has no public page.
- **Wrong person.** The person id in a link can be edited by whoever has the link; an id from another workspace is
  ignored (row-level security plus composite `(workspace_id, id)` foreign keys), but an edited id of another person
  in your own workspace would be credited with the meeting. Check the person's meetings (`booking.list`) if something
  looks off.
- **Privacy.** A person's meetings are included in their data export and deleted when they are erased; when a person
  is deleted the meeting is kept without the person.
