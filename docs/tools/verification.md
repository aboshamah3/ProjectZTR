# Verification

Checks email addresses before you send. An address marked `invalid` is blocked by the policy gate
(reason `invalid_address`).

Tool id `verification`, kind `hybrid`, provides `email.verify@1`, risk `low`. The setup wizard
recommends it for every business profile.

## What it does

- `verification.verify` checks one email contact point, records the result and sets its
  verification state. `verification.verify_list` snapshots a list and checks up to 1000
  addresses, stopping at the budget, at an empty provider account or a provider outage, and reporting
  what it verified, what it cost and why it stopped. With `providerId`, `verification.verify` asks that
  connected provider only.
- When the chosen provider is down, too busy or out of credit, another provider you connected answers in
  its place. The result names the one that answered.
- `verification.results.list` shows past results. `verification.settings.update` saves
  `verifyOnImport` (check new addresses after an import) and `skipRoleAddresses` (no paid call for
  addresses such as `sales@`).
- Statuses are `valid`, `invalid`, `risky` and `unknown`. Catch-all domains are `unknown`, and so is an
  address the provider could not judge (`no_answer`) or whose owner asked Hunter not to be looked up
  (`not_shared`).

## Recommended option and why

Recommended: **MillionVerifier** (`millionverifier`). Lowest cost per check with catch-all detection.

**MillionVerifier** (`millionverifier`): the lowest cost per check, with catch-all detection.

Alternatives: **Hunter** (`hunter`), and the **built-in checks** (`builtin`). The built-in checks
are free and need no key: syntax, MX records, disposable domains and role addresses. They can find
bad addresses but never return `valid`; a good-looking address stays `unknown` (`needs_provider`).

## How to get the key

1. MillionVerifier: <https://app.millionverifier.com/signup>, then copy the key from the
   [API page](https://app.millionverifier.com/api).
   Hunter: <https://hunter.io/users/sign_up>, then [API keys](https://hunter.io/api-keys).
2. In ProjectZTR, choose the provider in the setup wizard or under tools. You get a one-time
   secure link: open it and paste the key there. Never paste a key into a chat.

With a paid provider chosen but no key, the tool is shown as needing a key and its actions
answer `needs_key`, naming the provider and its sign-up page. It never falls back to the built-in
checks on its own; the built-in checks run only when you choose `builtin` as the provider (or for
`skipRoleAddresses`, which only avoids a paid call for role addresses).

## Limits

- Up to 1000 addresses per run (`perRun`), and at most 1000 per import.
- Each paid check is checked against your spend limits first; a batch that hits a limit stops and
  keeps what it verified (`stopped: budget`). When the provider's own account is empty it says
  `stopped: provider_credit`, with what to do.
- A check at Hunter waits up to 45 seconds. When Hunter needs longer, try again a few minutes later: the
  same address is not charged twice.

## Risks

- **Personal data.** Email addresses are sent to the provider you choose and results are stored.
  They are included in a person's data export and deleted when the person is erased.
- **Spend.** Checks use up credits of your account with the provider (prices read on 25 December 2026):
  MillionVerifier 1 credit, $0.0039; Hunter half a credit, about $0.015. An address the provider cannot
  judge is free, and at MillionVerifier a catch-all one too. The built-in checks are free. Before a run you
  see the most it can cost; afterwards `costMicros` says what it cost, in millionths of a dollar.
- **Accuracy.** `unknown` addresses (catch-all, built-in only) may still bounce; the gate blocks
  only `invalid`.
- An address that was once found `invalid` stays blocked until a later check says `valid`; `unknown` or `risky` does not open
  it again. The built-in check never says `valid`, so this needs MillionVerifier or Hunter.
