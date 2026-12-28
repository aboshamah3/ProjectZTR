# Payments and invoices

## What it does

Creates a payment link for a deal, sends it once a person approves the message, and marks the deal won when the
person pays.

- `payments.create_link` (`{ personId, amount, currency, description, dealId? }`, amount in minor units,
  e.g. cents) creates the link with the active provider, never with another connected one, and stores it (`tool_payments.payment_link`). It puts the
  amount on the person's deal (the one given, else their newest open one, else a new one in the first stage),
  so the **pipeline card shows the amount**. Creating a link costs nothing and sends nothing (effects: `write`).
- `payments.send_link` (`{ linkId, conversationId }` for an email reply in an inbox conversation, or
  `{ linkId, channel }` for WhatsApp, Telegram or LinkedIn) is the outbound step (effects: `write`, `outbound`). It
  never sends on its own: it drafts the message through core's dispatch route (`inbox.reply.draft` or
  `dispatch.channel.create`), where the policy gate runs and a person approves the message before it goes out.
- When the person pays, the payment is stored once (`tool_payments.invoice`), the link becomes `paid`, the
  deal moves to the pipeline's **Won** stage once, and the tool emits `payments.paid`
  (`{ linkId, provider, personId, dealId, amountMinor, currency }`). A deal that is already won is
  left alone; if the link's deal was deleted, a won one is created with the amount.
- `payments.mark_paid` (`{ linkId }`) records a payment that did not arrive as a signed webhook (Paddle, PayPal, a
  bank transfer); marking it twice records it once. A Stripe link is refused with `conflict`
  "Stripe reports payments itself": Stripe's signed webhook marks it paid.
- `payments.list` (`{ personId?, dealId?, limit? }`) lists links and whether they are paid, all, one person's or one
  deal's (a deal's details in the web app use `dealId`); `payments.status` counts open links and payments in the last 30
  days.

In the web app, a deal's details list its payment links and whether each is paid, and the tool's status line is under
Settings, Tools & integrations. An assistant reads one person's links with `payments.list` and a `personId`. The amount
on a deal's card is the deal's own value, set by `payments.create_link`.

Webhooks are idempotent: a payment is keyed by the provider's payment id (Stripe's checkout session id), its status
only moves forward (pending, then failed or paid; never back from paid), and the link's open-to-paid change is
what wins the deal. So a webhook delivered twice, a retried delivery, an older "pending" event arriving after
"paid", or a second payment of the same link wins the deal exactly once.

## Recommended option and why

Recommended: **Stripe** (`stripe`). No monthly fee, cards and local payment methods, and signed webhooks that mark the deal won on payment.

**Stripe** (`stripe`) is recommended: no monthly fee, cards and many local payment methods on a hosted page, and
signed webhooks (`Stripe-Signature`), which core checks before the tool sees them. Each link is a one-off price
and a Stripe Payment Link limited to one completed payment.

Alternatives (built, not recommended):

- **Paddle** (`paddle`): Paddle Billing acts as merchant of record (it handles sales tax). A link is a Paddle
  transaction; Paddle needs a default payment link set under Checkout settings. A key made in Paddle's test account
  (`pdl_sdbx_…`) works too and makes test links. Core has no verifier for Paddle's webhook signature yet, so record Paddle payments with `payments.mark_paid`.
- **PayPal** (`paypal`): a PayPal invoice shared by link (PayPal sends no email). PayPal webhooks are verified by an
  API call, which core does not do, so record PayPal payments with `payments.mark_paid`.

Without a key for the chosen provider the tool is `needs_key` and `payments.create_link` answers `needs_key`
with the provider's sign-up link; it never switches to another provider on its own.

## How to get the key

Never paste a key into a chat: ProjectZTR gives you a one-time secure link to enter it.

- **Stripe**: sign up at <https://dashboard.stripe.com/register>, then Developers → API keys. A restricted key
  with write access to Products, Prices and Payment Links is enough. A test key makes test links: nobody can pay with
  real money through them. Enter
  it through the secure link. Webhook: Developers → Webhooks → add an endpoint
  `<ZTR_BASE_URL>/in/<workspace id>/payments.stripe` for `checkout.session.completed`,
  `checkout.session.async_payment_succeeded` and `checkout.session.async_payment_failed`; store its signing secret
  (`whsec_…`) as the credential `payments.webhook.payments.stripe`.
- **Paddle**: sign up at <https://login.paddle.com/signup>, then Developer tools → Authentication → API keys. Set a
  default payment link under Checkout → Checkout settings. The key needs write access to transactions. Paddle ends a key
  after 90 days unless you choose another date (at most a year): make a new one then.
- **PayPal**: sign up for a business account at <https://www.paypal.com/bizsignup/>, then on
  developer.paypal.com, on the Live side, create an app with Invoicing switched on. Enter its client ID and its secret
  in the two fields. Keys of a Sandbox (test) app are refused.

The endpoints and fields the tool uses (Stripe `POST /v1/prices`, `POST /v1/payment_links`, `GET /v1/payment_links`,
checkout session events; Paddle `POST /transactions`, `GET /event-types`; PayPal `POST /v1/oauth2/token`,
`POST /v2/invoicing/invoices`, `POST /v2/invoicing/invoices/{id}/send`) follow the vendors' own documentation, read on
2026-12-25.

## Limits

- One link per call (`payments.create_link` is not idempotent: calling it twice makes two links). Amounts from 1 to
  99,999,999 minor units; descriptions up to 500 characters. `payments.list` returns at most 200 rows.
- Stripe links accept one completed payment. Only Stripe payments are marked paid automatically; Paddle and PayPal
  need `payments.mark_paid` until core verifies their webhooks. `payments.mark_paid` refuses a Stripe link.
- The won move needs a stage of kind `won` in the pipeline (core's default pipeline has **Won**).
- Refunds and disputes are not tracked: a refunded payment stays paid here.
- PayPal takes only whole amounts in HUF, JPY and TWD, and 25 currencies in all. Stripe and Paddle refuse very small
  amounts (Stripe: below about 0.50 USD or EUR).
- Prices: each provider keeps a fee of every payment, none asks a monthly fee: see the provider site. Creating a link is free; the tool reports one
  `request` unit per API call to the budget breaker with no cost.

## Risks

- **Money and sending.** The tool never sends a message itself and never spends: sending a link is an outbound
  dispatch that a person approves, and agents cannot approve it.
- **Forged webhooks.** Core refuses a Stripe delivery without a valid, fresh `Stripe-Signature` before it is
  stored; a payment for a link this workspace did not create is ignored.
- **Wrong deal.** The amount is written to the person's newest open deal unless you pass `dealId`;
  pass it when the person has several deals.
- **Hostile text.** Descriptions and ids are stored as data (parameterised SQL) and never rendered as HTML by the
  tool; links must be https.
- **Privacy.** A person's payment links are in their data export and deleted (with their invoices) when they are
  erased; when a person is deleted the link is kept without the person.
