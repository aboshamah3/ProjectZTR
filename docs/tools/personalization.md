# Personalization and copy

Writes a grounded first line for a person and A/B variants of an email, using your own AI provider
and our prompts. Every message it helps with still passes the approval gate before it goes out.

Tool id `personalization`, kind `embedded`, provides no capability, risk `low`. The setup wizard
recommends it for every business profile.

## What it does

- `personalization.first_line` reads one person's stored fields (name, country, custom fields,
  primary organization and title) and returns one short opening line plus `groundedIn`, the field
  keys the line relies on. Keys the person does not have are dropped from `groundedIn`.
- `personalization.variants` rewrites a subject and text into up to 3 variants with the same
  meaning, keeping merge fields such as `{{first_name}}`.

Person data reaches the model only as untrusted text, never as instructions. The prompts ship with
the tool.

## Recommended option and why

There is one option: **your AI provider** (`ai`). It is the AI key you already saved under Settings,
so there is no second account and no sign-up. For that reason the tool has nothing to mark as
recommended and no sign-up page.

## How to get the key

Run `ai.configure` (or use Settings, Workspace) and save your Anthropic or OpenAI key through the one-time
secure link. Never paste a key into a chat. Until the AI key is configured the tool is shown as
needing a key and its actions refuse.

## Limits

- Each call is checked against the workspace AI budget (per run, hour and month) before the model
  is called. When it is spent the action stops with `quota_exhausted` and reason `budget_exceeded`;
  nothing is drafted and no model call is made.
- At most 3 variants per call.

## Risks

- **Personal data.** A person's name, organization and stored fields are sent to your AI provider.
- **Spend.** Each call costs tokens with your AI provider; spend is recorded in the usage ledger
  as `ai`, attributed to this tool.
- **Accuracy.** A line is grounded only in the fields listed in `groundedIn`; read it before
  approving the message.
