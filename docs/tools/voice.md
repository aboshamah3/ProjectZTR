# Voice

## What it does

Places AI phone calls to people who agreed to be called, and keeps the result and the transcript on the person.

- **Calling.** `voice.call` (`{ personId, purpose, script, onBehalfOf?, contactPointId?, maxCostMicros? }`) never
  dials by itself. It puts the AI disclosure line first in the script and asks core for a call
  (`dispatch.channel.create`, channel `voice`). Core runs the outbound gate, a human approves the call (it is an
  `outbound` and `spend` action), core runs the gate again and only then hands the script to this tool's transport
  (capability `message.send@1`), which asks the provider to place the call. Every call needs a human approval;
  auto-send limits never auto-approve voice.
- **AI disclosure first.** Every script starts with
  `Hello, this is an automated call from an AI assistant[ on behalf of <onBehalfOf>].` `voice.call` adds it (once,
  even if your script already has it), and every transport refuses a script whose first line is not that line, before
  any network call, so an edited draft cannot drop it. Retell receives it as the dynamic variable `{{disclosure}}`;
  Vapi receives it as the assistant's first message, so it is spoken first.
- **Permission.** The gate needs a live voice grant for the person and purpose (`permission.record` with
  `channel: "voice"`, or `voice.consent.record`). When an assistant or a key records the grant, it waits until a person
  approves it, in every approval mode; a withdrawal never waits. An email or WhatsApp grant on the same person does not
  count. Cold B2B outreach under legitimate interest is email-only: there are no cold calls.
- **Quiet hours.** The gate's `quiet_hours` rule uses the person's timezone (the workspace's when the person has
  none; default 20:00-08:00). A call queued inside quiet hours is deferred to the end of the window, not dropped, and
  the rule runs again just before the call is placed.
- **Results.** Retell's webhook (`voice.retell`, signed with `x-retell-signature`, checked by core before the tool
  sees it) records the call once (`tool_voice.voice_call`: state, duration, cost, reason) and its transcript
  (`tool_voice.voice_transcript`), linked to the person of the voice dispatch (else the person holding that number).
  It emits `voice.call.ended` (ids and state only) once per call. `voice.calls.refresh` reads the result of calls
  still open from the provider (Vapi, or a missed Retell webhook); open calls older than 7 days are dropped.
- **`voice.call@1`.** Serves call status only. Its `start` refuses: a call starts only from an approved dispatch.

The web app has no page for calls. An assistant reads one person's calls, newest first and with the transcript, with
`voice.calls.list`, and all of them with `inbox` `threads` and the channel `calls`.

## Recommended option and why

Recommended: **Retell AI** (`retell`). Signed call webhooks with transcript and cost, so every result is recorded without polling.

**Retell AI** (`retell`) is recommended: it signs its call webhooks with a scheme core verifies, and the webhook
carries the transcript and the cost, so every result is recorded without polling.

Alternative (built, not recommended):

- **Vapi** (`vapi`): the disclosure is sent as the assistant's first message. Vapi's webhooks are not signed with a
  scheme core verifies, so they are not accepted; run `voice.calls.refresh` to record results.

Nothing falls back to an alternative: without a key for the provider you chose, the tool is `needs_key` and names
the provider and where to get the key.

## How to get the key

Retell:

1. Sign up at <https://dashboard.retellai.com>, create an agent, and buy or import a phone number bound to it.
2. In the agent, set the begin message to `{{disclosure}}` and make the prompt follow `{{script}}` (the whole
   approved script is also in `{{full_script}}`). Without this the agent does not speak the disclosure first.
3. In ProjectZTR, open the tool's setup and use the secure link to enter the Retell API key (never paste it in a
   chat). Set **Calling number** (`fromNumber`), and optionally **Agent id** (`retellAgentId`).
4. In Retell, set the agent's webhook URL to `<your ZTR URL>/in/<workspace id>/voice.retell`. Retell signs webhooks
   with your API key: store the same key as the credential `voice.webhook.voice.retell` (core checks each POST's
   `x-retell-signature` with it).

Vapi:

1. Sign up at <https://dashboard.vapi.ai>, create an assistant and a phone number.
2. Enter the private API key through the secure link and set `vapiAssistantId` and `vapiPhoneNumberId`.

## Limits

- One outbound call per approved dispatch; a retry of the same dispatch never dials twice. When the
  provider's answer to a create-call is unclear (timeout, connection reset, 5xx, malformed body, or a
  success without a call id) the send ends `outcome_unknown`: core holds the dispatch for human review
  and never redials. Only a definite refusal (bad key, rate limit, invalid input, missing setting) may
  be retried.
- A call lasts at most 10 minutes. The limit is sent with every call (Retell `max_call_duration_ms`, Vapi
  `maxDurationSeconds`) and wins over a longer one in your agent or assistant; Retell's own default is 1 hour.
- Retell needs its agent configured as above; the tool cannot check the agent's prompt.
- When a person asks a Retell agent not to call again, Retell can mark that person in its own contact list, but
  ProjectZTR does not hear of it. Read the transcript and record the withdrawal yourself (`permission.record`).
- Recordings are not stored; only the transcript, state, duration and cost the provider reports.
- With Vapi (or before the Retell webhook is set up) results appear only after `voice.calls.refresh`.
- Prices (read 2026-12-25). ProjectZTR sets aside the most a normal call can cost before it dials:
  - Retell: $0.07 to $0.44 a minute, so $4.40 for 10 minutes. Its dearest AI model ($0.64 a minute) or a call to a
    far country (up to $0.80 a minute) can cost more: choose the model with care. $10 of free credit.
  - Vapi: $0.05 a minute, plus the model, the voice, the listening and the line, together at most about $0.143, so
    $1.50 for 10 minutes. $5 of free credit. With no credit left, Vapi places no more calls.
  - The real cost arrives with the call's result and is stored with the call. The spending limits count the amount
    set aside, not the smaller real cost.

## Risks

- AI calls are regulated in many countries (consent, disclosure, calling hours, do-not-call lists). The gate enforces
  per-channel opt-in, suppression and quiet hours, and the disclosure line is always first; check the rules for the
  countries you call.
- The API key can place calls that cost money. It is stored write-only and used only by the transport, after a human
  approved the call.
- Transcripts are personal data. They are stored in this workspace only, exported with the person and deleted with
  them (with their open-call entries).
