# Mailbox providers

Buys domains and mailboxes to send from, when you have none for this yet. You see the price first, and
nothing is bought without a person's yes. If you already have a mailbox, connect that one instead: it costs
nothing extra.

Tool id `mailbox-providers`, kind `connector`, provides `mailbox.provision@1`, risk `medium`.

## What it does

- **Account** (`mailbox_providers.status`): your balance at the provider, the price of a mailbox and how often
  it bills.
- **Search** (`mailbox_providers.domains.search`): domains that are for sale, with the price of the first year.
- **Buy** (`mailbox_providers.domains.buy`, `mailbox_providers.mailboxes.buy`): up to 5 items at a time. Every
  purchase names the most it may cost (`maxUsd`). If the price is higher when it runs, nothing is bought.
- **Orders** (`mailbox_providers.orders.list`): what you ordered and its state in words. ZTR looks at the
  provider every 5 minutes for up to 4 days, until a domain is active or a mailbox is ready.
- **Connect** (`mailboxes.connect_bought`): makes a ready mailbox a sending mailbox in ZTR. ZTR gets the
  password from the provider itself and never shows it.
- **Cancel** (`mailbox_providers.mailboxes.cancel`): needs `confirm: true`. See "Cancelling".

With both providers connected, name one with `providerId`; without it the default one is used. A purchase never
moves to the other provider.

**Who says yes.** An assistant gets a question for a person for every purchase, in every approval mode. The
question says what is charged now, what comes back every month, and that a domain is not refunded. Your daily and
monthly spend limits count too, also when you buy in the web app yourself. With the default of $10 a day, a
domain for about $12 is refused until a person raises the daily limit (Settings, Sending & approvals).

**Never bought twice.** ZTR writes an order down before it asks the provider. If the answer is lost, it looks in
the provider's own list first and does not send the order again. An order it cannot settle is shown as "Unclear,
look at your provider". Look at your account there: if the item is there, ZTR finds it by itself; if it is not,
buy it on the provider's site. An unclear order counts as spent for your limits.

## Recommended option and why

Recommended: **InboxKit** (`inboxkit`). Google and Microsoft mailboxes for $3 a month each, with no minimum.
It also sells the domains, and everything can be bought from ZTR.

The alternative is **Mailforge** (`mailforge`): mailboxes on its own mail servers, from 10 mailboxes. You buy the
mailbox slots and the domains on Mailforge's site; ZTR then creates mailboxes in your free slots. Its sending
addresses are shared with other customers.

## How to get the key

**InboxKit**

1. Sign up at https://app.inboxkit.com/signup.
2. Add money to your balance there, and keep billing on monthly.
3. Copy the key at https://app.inboxkit.com/settings/api (Settings, API & MCP).
4. In ZTR: Settings, Tools & integrations, Mailbox providers, InboxKit. If your account has several workspaces, choose
   one in the settings of InboxKit.

**Mailforge**

1. Sign up at https://app.mailforge.ai/signup.
2. Buy mailbox slots (at least 10) and a domain there.
3. Create the key under Settings, API. A key of another Forge product does not work.
4. In ZTR: Settings, Tools & integrations, Mailbox providers, Mailforge.

## Costs and renewals

| | InboxKit | Mailforge |
|---|---|---|
| Mailbox | $3 a month | $3 a slot a month, at least 10 slots |
| Domain | about $12 for the first year, the live price is shown | $14 a year for a .com, bought on its site |
| Paid from | the balance you add at InboxKit | your card at Mailforge |

Prices read on the providers' pages on 2026-12-25. ZTR reads the live price before every purchase.

- **Renewals are outside ZTR's limits.** The provider charges a mailbox again every month, from your account
  there, until you cancel it. ZTR's daily and monthly limits do not see that.
- ZTR never adds money to a balance and never changes automatic top-up, a plan or a payment method. With too
  little balance it says how much is missing. If you switched on automatic top-up at InboxKit yourself,
  InboxKit may charge your card after a purchase.
- A domain is bought for one year and is not refunded. Renew it at the provider.

## Cancelling

- **InboxKit:** the mailbox works until the end of the month you paid for and is not charged again. You can undo
  it at InboxKit until then. A domain with Microsoft mailboxes may have to keep a few: InboxKit then refuses the
  cancellation, and ZTR says so.
- **Mailforge:** the mailbox is deleted at once, with its mail. Its slot stays, and stays paid, until you give
  it up on Mailforge's site.
- Uninstalling this tool or deleting its key cancels nothing. Cancel the mailboxes first.

## Microsoft mailboxes

InboxKit sells Microsoft mailboxes too (`platform: "microsoft"`). ZTR connects them with the Microsoft sign-in
(Settings, Tools & integrations, Mailboxes), not with a password. A domain holds either Google or Microsoft mailboxes,
not both.

## What the providers ask of you

- **InboxKit** asks for the consent of the people you write to and for a way to opt out in every email. It
  forbids unsolicited bulk mail.
- **Mailforge** allows outreach to businesses where the law permits it. Every email needs an unsubscribe link.

Read their terms before you send: https://www.inboxkit.com/terms-of-service and https://www.mailforge.ai/terms.

## Limits

- At most 5 items in one purchase, and 5 mailboxes on one InboxKit domain.
- Domains above $20 a year and premium domains are not bought. Mailboxes above $5 a month are not bought (Google and
  Microsoft mailboxes cost $3 at InboxKit). Its pre-warmed mailboxes ($6 to $9) and Azure mailboxes are not offered here.
- InboxKit accounts that bill quarterly or yearly are refused: a purchase there costs 3 or 12 months at once,
  which this version does not handle. Change to monthly billing at InboxKit.
- Mailforge does not tell ZTR how many slots are free. Without one it refuses the mailbox, and ZTR says so.
- A new mailbox needs to be warmed up before it sends to many people (tool `email-deliverability`).
- No webhook of a provider is used, because InboxKit's mailbox events carry passwords.

## Risks

- This tool spends real money. Check the amounts in the question before you say yes.
- Whoever holds the provider key can spend your balance there. ZTR stores it encrypted and never shows it.
- The name, address, email and phone of the domain's owner go to the provider, which passes them to the domain
  registry. ZTR's tool does not keep them; the approval keeps what was approved.
- Mailforge's full API reference needs a sign-in, so parts of that connection were built from its public help
  pages. Try one mailbox first.
