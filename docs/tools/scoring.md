# Scoring

## What it does

Gives every person two numbers from 0 to 100. The opened row of a contact on the Contacts page shows the fit as
**Score**. An assistant reads both numbers with `scoring.get` (one person) or `scoring.list` (several), and the reasons
behind them with `scoring.breakdown`:

- **Fit**: how well the person matches who you want to sell to. Plain rules run on your own server: a target job
  title, a company and title on file, a reachable (ideally verified) email, a target country, and overlap with the
  "who we help" text of your offer. A person matching your exclusions (your offer's exclusions or the words you list
  in settings) scores 0. Optionally an AI rubric also rates the person against your offer; fit is then 60% rules and
  40% rubric.
- **Intent**: how ready they look to buy. It comes from buying signals (a reply, a pricing-page visit, and so on)
  that lose half their weight every 30 days (a setting). It is kept apart from fit so you can see both.

A score is recomputed whenever a person is created or updated, when they send a form, when a signal is recorded, and
on demand (`scoring.score_person`). After a CSV import everyone without a score yet is scored, 50 people at a time in
the background, so a large import takes a few minutes. If Scoring is paused meanwhile, or a batch fails 10 times,
the rest is scored after the next import. Automatic scores use the rules only and cost nothing.

## Estimated fit before you save

Before you save prospects, an assistant can estimate how well they fit. It calls
`scoring.estimate_fit` (a read action, 1 to 200 candidates, no AI, nothing stored) with each result's facts
(`title`, `company`, `domain`, `industry`, `country`). It uses the same rules as the fit part of
`scoring.score_person`, so the same facts give the same number. When a fact the rules need is missing (the
industry, and the country when you set target countries), the estimate is `null` and the missing facts are listed;
it is never a guess. The estimate is only an estimate: after a person is saved their real score is
computed and may differ. It works only while Scoring is installed.

## Recommended option and why

Recommended: **Built-in** (`builtin`). Rules run on your own server with no key; AI scoring is optional.

The only option is the built-in one: it needs no account and no key, runs on your server, and gives the same fit
for the same person and inputs every time. There is nothing to sign up for. The AI rubric is off by default and uses
the AI key you already connected for the rest of ProjectZTR; it is never used for anything else.

## How to get a key

None for the rules. For the optional AI rubric, connect your AI key once with `ai.configure` (or in the setup
wizard), then turn on "Also score with AI against my offer" in the tool settings. Without an AI key the rubric is
skipped and the result says `ai_not_configured`; nothing falls back to another paid service.

## Feeding intent signals

Other tools (the `intent-signals` tool, or your own) record a signal in one of two ways:

- run the action `scoring.signals.record` with `{ personId, kind, weight (1-100), detail?, observedAt? }`, or
- emit the event `signal.recorded` with the same payload.

A signal older than 90 days stops counting toward intent, whatever its weight and half-life setting.

## Limits

- At most 500 signals are read per person; the AI rubric is capped at 400 output tokens per person.
- The rubric re-runs only when the person's facts or your offer changed, so repeated updates do not cost money.
- Tool limits: 500 people and 1 USD of AI spend per run (see the install screen).
- Prices: see your AI provider's site.

## Risks

- A score is a ranking aid, not a decision. Excluded people are scored 0 but nothing is deleted or blocked.
- Person data (name-free: title, company, domain, industry, country and an email-status word) is sent to your AI
  provider only when the rubric is on; email addresses are never sent.
- Scores and signals are stored per workspace and removed when a person is erased.
