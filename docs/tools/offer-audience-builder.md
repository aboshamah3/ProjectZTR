# Offer and audience builder

## What it does

Turns your offer and your ideal customer into one **brief** that every AI draft is grounded in. It has no
page in the web app; an assistant works with it:

- `offer_audience_builder.brief.get`: the current brief (who you help, their problem, the outcome, proof you can
  mention, your offer, the next step, tone, who never to target, and the audience: roles, industries, company size,
  countries);
- `.brief.save` saves a brief, and `.interview.next` is an interview that writes it for you by asking up to 8 questions;
- `.brief.versions` lists the versions, and `.grounding.list` the drafts written from the brief with the version each
  one used.

The brief is **versioned**. Saving never overwrites: each save (`.brief.save` or a finished interview) is the next
version (`brief:v1`, `brief:v2`, ...). The offer part of the newest version is what core uses to ground drafts
(`offer:<id>` in a draft's reasons). When a draft is written, the tool records which brief version that offer was, so
you can still see "written from brief v2" after the brief changes. Other tools read the current brief and its version
with `offer_audience_builder.brief.get`; the event `offer_brief.saved` announces each new version.

Actions: `offer_audience_builder.brief.get`, `.brief.save`, `.interview.next`, `.brief.versions`,
`.grounding.list`.

## Recommended option and why

Recommended: **Built-in** (`builtin`). Runs on your own AI key; no extra account or cost beyond your AI usage.

There is one option, the built-in one (`builtin`). It needs no account of its own: the interview runs on the AI key
you already connected for ProjectZTR, through core's offer interview, so spend counts against your AI budget and
nothing is sent anywhere else. Without an AI key the tool shows as needing a key and its actions say so; it never
switches to another service. (Core's setup wizard still offers its fixed six-question form without an AI key.)

## How to get the key

Connect your AI key once with `ai.configure` (or in the setup wizard). There is no separate key or sign-up for
this tool and no price of its own; the interview costs a few model calls, billed by your AI provider.

## Limits

- The interview asks at most 8 questions, then summarises. Answers are limited to 5,000 characters.
- Lists (proof, exclusions, roles, industries, countries) hold at most 20 to 50 items, one per line or comma-separated.
- Audience fields are not asked by the interview; a finished interview keeps the audience of the previous version.
  Fill them in with `offer_audience_builder.brief.save`, which takes the whole brief.
- Only drafts written after the tool is installed are linked to a version, and only when their offer was saved by
  this tool (an offer created by the plain setup interview has no brief version).

## Risks

- The brief is sent to your AI provider as part of every draft, so do not put secrets or customer data in it.
- Drafts quote your proof points: only list claims you can back up. Exclusions are advice to the model and to scoring,
  not a guarantee; the send gate and your approval step remain the control.
- Saving a version writes a new `final` offer in core, which is what drafts and scoring read from then on. Older
  versions stay in the tool's version list but are not used again unless you save them as a new version.
