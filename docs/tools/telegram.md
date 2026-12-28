# Telegram

## What it does

Lets you reply on Telegram, through your own Telegram bot, to people who wrote to that bot first, and shows their
messages.

- **Who the bot can write to.** Telegram lets a bot message a person only after that person opened the bot and
  pressed **Start** or wrote to it. The tool keeps that rule: each private chat that wrote to the bot is recorded
  (`tool_telegram.telegram_chat`), and the transport's `preflight` (asked by the gate when a message is queued and
  again just before it is sent) answers `not_initiated` for any other chat, so the gate blocks the message. A person
  who blocks the bot closes the chat again (Telegram's `my_chat_member` update, or a `403` when sending); writing to
  the bot again reopens it.
- **Sending.** `telegram.send` (`{ personId, purpose, text }`) never talks to Telegram itself. It asks core for a
  message (`dispatch.channel.create`, channel `telegram`). Core runs the outbound gate when the message is made and
  again just before it is sent, and only then hands it to this tool's transport (capability `message.send@1`). Who is
  asked first depends on the approval mode: the owner's assistant sends a single message without a separate question,
  unless the mode is `ask_every`; every other key waits for a person's yes. Auto-send limits never auto-approve
  Telegram. Messages are sent as plain text (no markup), at most 4,096 characters.
- **Permission.** The gate also needs a live Telegram grant for the person and purpose (`permission.record` with
  `channel: "telegram"`). When an assistant or a key records the grant, it waits until a person approves it, in every
  approval mode; a withdrawal never waits. A grant on another channel does not count. Cold B2B outreach under legitimate interest is
  email-only: there is no cold Telegram, and a bot cannot reach a stranger anyway.
- **Linking a chat to a person.** A Telegram chat carries no email or phone number, so the tool cannot match it
  to a person on its own. `telegram.chats.link` (`{ chatId, personId }`) ties a chat that wrote first to a person:
  it adds the person's Telegram contact point (kind `platform_id`, platform `telegram`), which is the recipient the
  gate resolves for that person. A chat that never wrote cannot be linked; a chat already linked to someone else is a
  `conflict`.
- **Inbound.** Telegram's webhook (`telegram.bot`, checked by core with the `X-Telegram-Bot-Api-Secret-Token`
  header before the tool sees it) stores each private-chat message once, threaded per chat
  (`tool_telegram.telegram_message`), and links it to the person of that chat when the chat is linked. It emits
  `telegram.message.received` (ids only). Group chats, channels and messages from other bots are ignored.

In the web app, under Settings, Tools & integrations: the status line (how many people wrote to the bot, how many are
linked to a person, how many blocked it). An assistant reads the chats with `inbox` `threads` and the channel `telegram`
(newest first, with whether the bot may still reply), and one person's messages with `telegram.messages.list`.

## Recommended option and why

Recommended: **Telegram bot** (`bot`). Telegram's official Bot API: free, a token from @BotFather, and no risk to a personal account.

**Telegram bot** (`bot`) is recommended: it is Telegram's official Bot API, it is free, the key is a token from
@BotFather, and it cannot get a personal Telegram account banned. The tool calls the Bot API with grammY's API
client, whose requests go through the egress-checked fetch (host `api.telegram.org` only).

No alternative provider is built; the manifest lists only `bot`. A **user account via mtcute** option was considered (`mtcute-user`, would be `risk: high`). It would send from a
personal Telegram account, which can reach people who never wrote to you and is exactly what Telegram bans accounts
for. mtcute speaks Telegram's MTProto protocol over raw TCP or WebSocket connections, which cannot go through the
egress-checked fetch every provider must use, so it is not built. If it is ever built, it will be a high-risk
provider that a person in the workspace must acknowledge in the web app before it can be chosen
(`tools.acknowledge_risk`, a core rule; agents cannot do it).

Nothing falls back to an alternative: without a bot token the tool is `needs_key` and names the provider and
where to get the key.

## How to get the key

1. In Telegram, open @BotFather (<https://t.me/BotFather>; the steps are in
   <https://core.telegram.org/bots/tutorial>), send `/newbot`, pick a name and a username ending in `bot`. BotFather
   answers with the bot token (`<digits>:<letters>`).
2. In ProjectZTR, open the tool's setup and use the secure link to enter the token (never paste it in a chat).
   The tool's health check calls `getMe` to confirm the token.
3. Choose a webhook secret (1 to 256 characters: letters, digits, `_` and `-`) and store it with a secure link as the
   credential `telegram.webhook.telegram.bot`. Core accepts a webhook POST only when its
   `X-Telegram-Bot-Api-Secret-Token` header equals it, and only while the tool is active.
4. Point the bot at the webhook with Telegram's `setWebhook`, from your own computer (the token is in the URL, so
   do not run this anywhere it is logged or shared):
   `https://api.telegram.org/bot<token>/setWebhook` with `url=<your ZTR URL>/in/<workspace id>/telegram.bot`,
   `secret_token=<the webhook secret>` and `allowed_updates=["message","my_chat_member"]`. The tool does not
   call `setWebhook` itself: tool actions cannot read the webhook secret.
5. Share the bot link (`https://t.me/<bot username>`). Once someone writes to it, they appear in the Telegram inbox;
   link the chat to their person with `telegram.chats.link`, record their Telegram permission, then send.

## Limits

- The bot can only message people who wrote to it first and have not blocked it (Telegram's rule).
- Until the webhook is set, no message arrives, so no chat is open and every send is blocked, never sent by mistake.
- Private chats only. Inbound media are stored as a placeholder (`[photo]`, `[voice]` …, plus the caption), not
  downloaded. Edited messages are not tracked.
- Telegram allows about one message a second in one chat and about 30 a second in all; above that it answers `429`
  with a wait time, and core tries again after it. The Bot API is free (read 2026-12-25), so nothing counts against your limits;
  the tool reports one usage unit per message with no cost.
- One bot per workspace.

## Risks

- The bot token can send messages as your bot. It is stored write-only and used only by the transport, after the
  gate let the message through. If it leaks, revoke it in @BotFather (`/revoke`) and store the new one.
- People can block or report a bot that sends unwanted messages. Write only to people who asked to hear from you
  there; the gate enforces the Telegram opt-in per person and purpose.
- Inbound message text, names and usernames are personal data. They are stored in this workspace only, exported
  with the person and deleted with them (with the chat's open-chat entry). Chats not linked to a person are not
  covered by a person's erasure until they are linked; they stay until the tool is uninstalled with its data.
