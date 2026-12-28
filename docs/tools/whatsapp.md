# WhatsApp

## What it does

Sends WhatsApp messages to people who agreed to hear from you on WhatsApp, and shows their replies.

- **Sending.** `whatsapp.send` (`{ personId, purpose, text }` or `{ personId, purpose, template: { name, language } }`)
  never talks to WhatsApp itself. It asks core for a message (`dispatch.channel.create`, channel `whatsapp`). Core
  runs the outbound gate when the message is made and again just before it is sent, and only then hands it to this
  tool's transport (capability `message.send@1`). Who is asked first depends on the approval mode: the owner's assistant
  sends a single message without a separate question, when its price fits the spending limits, unless the mode is
  `ask_every`; every other key waits for a person's yes. Auto-send limits never auto-approve WhatsApp.
- **Permission.** The gate needs a live WhatsApp grant for the person and purpose
  (`permission.record` with `channel: "whatsapp"`). When an assistant or a key records the grant, it waits until a
  person approves it, in every approval mode; a withdrawal never waits. An email grant, or a voice grant on the same phone number, does
  not count. A WhatsApp withdrawal suppresses the number on WhatsApp only and cancels only queued WhatsApp messages.
  Cold B2B outreach under legitimate interest is email-only: there is no cold WhatsApp.
- **24-hour window.** WhatsApp allows free-form messages only within 24 hours after the contact last wrote to you.
  The transport's `preflight` (asked by the gate when the message is queued and again just before it is sent)
  answers `window_closed` outside that window, so the gate blocks the message. Outside the window only an approved
  message template may be sent: core hands the preflight the message text, and a template message
  (`template:<name>:<language>`, which `whatsapp.send` builds only for a template Meta approved) passes. It still
  needs the WhatsApp grant, and the approval mode applies like to any other message.
- **Inbound.** Meta's webhook (`whatsapp.meta-cloud`, signed with `x-hub-signature-256`, checked by core before the
  tool sees it) stores each message once, threaded per contact (`tool_whatsapp.whatsapp_message`,
  `tool_whatsapp.whatsapp_contact`), links it to the person holding that phone number, and moves the contact's window
  start. It emits `whatsapp.message.received` (ids only). When Meta accepted a message and then could not deliver
  it (for example: the number has no WhatsApp), the same webhook says so: the person's timeline shows "WhatsApp
  message not delivered" with the reason, and a reply sent from the Inbox shows as failed. Template review results from Meta
  (`message_template_status_update`) update the template's status.
- **Templates.** `whatsapp.templates.save` records a template you created in Meta's WhatsApp Manager (name,
  language, text); it starts as `pending` until Meta's webhook says `approved` or `rejected`. Twilio and 360dialog
  send no such message here: when their page shows the template as approved, save it with `status: "approved"`.

In the web app, under Settings, Tools & integrations, in the settings of this tool: the status line (the number and how
many templates are approved, pending or rejected) and **Message templates** (each template and its status). An assistant
reads the conversations with `inbox` `threads` and the channel `whatsapp` (newest first, with whether a free reply is
still possible), and one person's messages with `whatsapp.messages.list`.

## Recommended option and why

Recommended: **Meta WhatsApp Cloud API** (`meta-cloud`). Meta's own API: no middleman fee, signed webhooks, and template approval status sent to you.

**Meta WhatsApp Cloud API** (`meta-cloud`) is recommended: it is Meta's own API, so there is no middleman fee on top
of Meta's prices, its webhooks are signed with a scheme core verifies, and it reports template approval status.

Alternatives (built, not recommended):

- **Twilio** (`twilio`): sends approved templates through Twilio's WhatsApp sender. The key is
  `<Account SID>:<Auth Token>`, the sending number goes in the setting `fromNumber`. Make the template in Twilio's
  Content Template Builder and save it here with the same name and language; before each message the tool looks it up
  and sends it only when WhatsApp approved it. Twilio signs webhooks with its own scheme, which core does not verify
  yet, so replies (and therefore an open window) do not arrive through Twilio: free-form messages are always blocked.
- **360dialog** (`dialog360`): a Meta partner hosting the same Cloud API, with its own API key (header
  `D360-API-KEY`). It sends approved templates. Its webhooks are not signed, so they are not accepted; as with
  Twilio, the window stays closed.

Nothing falls back to an alternative: without a key for the provider you chose, the tool is `needs_key` and
names the provider and where to get the key.

## How to get the key

1. Create a Meta developer app with the WhatsApp product: <https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started>.
2. In Business Settings, create a system user with access to the WhatsApp Business Account and generate a
   permanent access token with `whatsapp_business_messaging` and `whatsapp_business_management`.
3. In ProjectZTR, open the tool's setup and use the secure link to enter the token (never paste it in a chat).
4. Set **Phone number id** (`phoneNumberId`) from WhatsApp Manager (the id, not the number).
5. In the Meta app, point the WhatsApp webhook at `<your ZTR URL>/in/<workspace id>/whatsapp.meta-cloud`, subscribe to
   `messages` and `message_template_status_update`. Store the app secret as the credential
   `whatsapp.webhook.whatsapp.meta-cloud` (core checks each POST's `x-hub-signature-256` with it) and a verify token
   of your choice as `whatsapp.webhook.whatsapp.meta-cloud.verify_token`, and enter the same verify token in Meta.
   Core answers Meta's `GET` handshake (`hub.challenge`) only for that token (wrong or missing token: 403).
6. Alternatives: Twilio account and credentials from <https://www.twilio.com/try-twilio>; 360dialog API key from
   <https://app.360dialog.com>.

## Limits

- Free-form messages only within 24 hours of the contact's last message; outside it, only approved templates
  (Meta's rule).
- Until the webhook is subscribed (or with Twilio/360dialog), no inbound message arrives and the window stays
  closed: free-form messages are blocked, never sent by mistake.
- Inbound media are stored as a placeholder (`[image]`, `[audio]` …), not downloaded.
- A person who hides their number behind a WhatsApp username, and whom you did not write to in the last 30 days, can
  reach Meta without a phone number. Such a message has no contact to go to and is not stored here yet.
- When somebody writes "no more messages", ZTR does not record that by itself. Tell your assistant, so that this person is
  not written to again.
- Templates with variables (`{{1}}`) are not sent yet; use a template without variables.
- Prices (read 2026-12-25). Only delivered messages are charged, by country and kind. ProjectZTR sets aside the most one
  message can cost:
  - Meta: marketing up to $0.1597 (the Netherlands), a sign-in code up to $0.16 (Kazakhstan), so $0.16. Since
    2026-10-01 free-form replies are charged as well, after the first 1,000 a month for each number.
  - Twilio: $0.005 a message on top of Meta's price, so $0.165.
  - 360dialog: a plan from 49 euros a month for each number, Meta's price, and 7% on marketing messages, so $0.171.
  - Meta and its partners do not say in the answer what a message cost, so ProjectZTR counts the amount above.

## Risks

- WhatsApp bans numbers that are reported as spam. Send only to people who opted in on WhatsApp, and keep templates
  relevant. The gate enforces opt-in per channel; the number's quality rating is visible in WhatsApp Manager only.
- The access token can send messages from your business number. It is stored write-only and used only by the
  transport, after the gate let the message through.
- Inbound message text is personal data. It is stored in this workspace only, exported with the person and deleted
  with them (with their window entry).
