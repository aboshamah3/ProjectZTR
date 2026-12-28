# Email

Sends one-to-one email from your own mailboxes and reads the replies into the inbox. You can
connect a normal mailbox with an app password (SMTP/IMAP), a Gmail account or a Microsoft 365
account. Every message still passes the approval gate before it goes out.

## Connect your mailbox with an app password

This is the way to start. It needs no developer account and no sign-up: only the mailbox you
already have. An app password is a second password that you make for one app and can delete at any time.

1. **Install the tool** `email` (`tools.install`).
2. **Make an app password.** Gmail and Google Workspace: https://myaccount.google.com/apppasswords
   (Google asks for 2-Step Verification first; a company account may have app passwords switched
   off by its admin, and Google deletes them when you change your Google password). Another provider: look for "app password" in its help pages, and note the names of
   its SMTP server (sending) and IMAP server (reading). For Gmail they are `smtp.gmail.com` and
   `imap.gmail.com`.
3. **Enter it on a secure page.** Your assistant gives you a one-time link (`secrets.request_link`,
   kind `smtp_imap`, with the fields `password`, `smtp_host` and `imap_host`). The password is
   stored encrypted and is only ever sent to the two servers you enter with it. In the web app you can
   type it when you connect the mailbox.
4. **Connect** (`mailboxes.connect`). Both sign-ins and the mail records of your domain are checked.
5. **Fix missing mail records, if there are any.** See "Mail records of your domain" below.
6. **Send yourself a test mail** (`mailboxes.send_test`). It goes to the workspace owner's sign-in address
   and nowhere else; nobody can choose another recipient. It counts toward the mailbox's daily cap.

**Microsoft 365 does not work with an app password**: Microsoft no longer accepts passwords for reading
mail over IMAP. Use the Microsoft sign-in (`microsoft-graph`, see "How to get the key"), which needs an app
registration of your own, or send through another email tool.

## Mail records of your domain

A mailbox can send only when its domain has an MX and an SPF record. Without them it is connected
but paused. You add records where you manage your domain, usually where you bought it; your
email provider's help pages list the exact values.

| Record | What it does | When it is missing |
|---|---|---|
| MX | says where mail for your domain goes | replies to you would get lost; the mailbox stays paused |
| SPF | says who may send mail for your domain | your messages would likely be refused or land in spam; the mailbox stays paused |
| DMARC | tells other servers what to do with mail that fails the checks | you can send, but add it soon |

After you add a record, check the mailbox again (`mailboxes.check`), then switch it on
(`mailboxes.resume`). New records can take some hours to show.

## Tool facts

Tool id `email`, kind `hybrid`, provides `message.send@1`, risk `medium`. The setup wizard
recommends it for every business profile.

## What it does

The mailboxes themselves belong to the core (Settings, Tools & integrations, Mailboxes), and so does the sending code.
The tool decides whether a workspace can use them:

- While the tool is **installed and not paused**, each mailbox sends through the core transport
  for its type: SMTP for an app-password mailbox (provider `smtp`), the Gmail API for a Gmail
  mailbox (provider `gmail`), Microsoft Graph for a Microsoft 365 mailbox (provider
  `microsoft-graph`).
- With the tool **not installed, or paused**, no mailbox sends. A message that reaches the send
  step fails right away with `not_configured`. It is not retried and no other route is tried.
- Sending is unchanged otherwise. Messages go out only from the core dispatcher, after the policy
  gate (consent, suppression, quiet hours, frequency and mailbox caps, and approvals). The tool
  has no send path of its own: its `message.send@1` refuses a direct call.
- **Uninstalling is refused while a mailbox is connected** (status `active`). Pause the mailboxes
  first (`mailboxes.pause`). Paused and disconnected mailboxes do not block uninstalling.

In the web app, Settings, Tools & integrations, **Mailboxes** shows each mailbox with its state and daily cap, and
buttons to check it, pause it and save another cap.

Actions (also over REST, CLI and MCP): `email.mailboxes.list`, `email.status` (both read) and
`email.mailboxes.check` (re-checks one mailbox; the same as `mailboxes.check`). Connecting,
testing, pausing and capping mailboxes are core actions (`mailboxes.connect`, `mailboxes.oauth_start`,
`mailboxes.send_test`, `mailboxes.pause`, `mailboxes.resume`, `mailboxes.update_cap`).

## Recommended option and why

Recommended: **Your mailbox (SMTP/IMAP with an app password)** (`smtp`). No extra account or cost: it uses the mailbox you have, with an app password.

**Your mailbox (SMTP/IMAP with an app password)** (`smtp`). It works with almost any mailbox you
already have (Gmail, Google Workspace, Fastmail, your host's mail), but not with Microsoft 365. It needs no extra
account and no developer setup, and the tool itself needs no key: each mailbox's app password is
stored, encrypted, on that mailbox. The tool is never `needs_key` on this option.

Alternatives (built, not recommended):

- **Gmail API** (`gmail`): sends and reads through Google's API with OAuth instead of a password.
  It needs your own Google Cloud OAuth client, so it is offered only once that is set up
  (`mailboxes.oauth_info` answers `clientConfigured: true`).
- **Microsoft Graph** (`microsoft-graph`): the same for Microsoft 365, with your own Microsoft
  Entra app registration, offered on the same condition.

You can connect mailboxes of every type whichever option the tool is set to. The chosen option
only decides which key the tool's health check looks at. If you pick `gmail` or
`microsoft-graph` and the OAuth client is not stored, the tool is `needs_key` and names that
option and its sign-up page. It never switches to another option on its own.

## How to get the key

- `smtp`: nothing for the tool. Each mailbox has its own app password; see "Connect your mailbox
  with an app password" above.
- `gmail`: in Google Cloud Console, open APIs & Services, then Credentials
  (https://console.cloud.google.com/apis/credentials). Create an OAuth client of type "Web
  application", enable the Gmail API, and register the redirect URI that `mailboxes.oauth_info`
  shows. Store the client id and secret with `secrets.request_link` (fields `client_id` and
  `client_secret`), never in chat. When Google asks who may use the app, choose **Personal** if it offers that (only
  you, no review by Google), or **Internal** for a Google Workspace organization. Do not leave an "External" app on
  "Testing": Google then ends the sign-in after 7 days. Then point the tool at that credential
  (`tools.configure` with `credentialName: "google-oauth-client"`, the name the mailbox
  connection uses).
- `microsoft-graph`: in Microsoft Entra, under App registrations
  (https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade), create a
  registration with a client secret and the redirect URI from `mailboxes.oauth_info`. Store
  `client_id`, `client_secret` and an optional `tenant_id` the same way, under
  `microsoft-oauth-client`. A client secret at Microsoft has an end date: note it, and make a new one before then.

The tool's check sends one test refresh to the vendor's token endpoint (`oauth2.googleapis.com`
or `login.microsoftonline.com`). If the vendor answers `invalid_grant`, it accepted the client;
`invalid_client` means the id or secret is wrong. If the client id was stored as a non-secret field,
the tool cannot read it. The check then reports that the client is stored, and the client is
verified when a mailbox connects.

## Limits

- Each mailbox has a daily cap (default 30, `mailboxes.update_cap`), which the gate enforces.
- The tool costs nothing, and neither API charges for a mailbox.
- What the providers allow (their pages on 2026-12-25), far above the default cap: a personal Gmail account 500 emails a
  day, a Google Workspace account 2,000 (500 during a trial); a Microsoft 365 business mailbox 10,000 recipients a day,
  an Outlook.com mailbox with Microsoft 365 5,000 recipients a day, of them 1,000 new ones. A provider that finds a
  limit reached stops sending for up to a day.
- What ZTR may do with a sign-in: at Google `gmail.send` and `gmail.readonly`, at Microsoft `Mail.Send` and `Mail.Read`.
  It cannot delete or change your mail.
- The tool has no tables. Mailboxes, messages and replies are core records.

## Risks

- **Turning the tool off stops all email.** Pausing or uninstalling it (uninstalling is only
  possible once every mailbox is paused) makes every queued email fail with `not_configured`.
  Workspaces that connected mailboxes before this tool existed must install it to keep sending.
- Sending from your own mailbox puts your domain's reputation at stake. Keep the caps low, warm up
  new mailboxes (tool `email-deliverability`), and check the DNS results (SPF, DKIM, DMARC) that
  the mailbox check reports.
- An app password gives full access to the mailbox. It is stored encrypted, never shown again, and
  never returned by any tool.
- A Google or Microsoft sign-in can end: when you take it back, after six months without use at Google and 90 days at
  Microsoft, or after 7 days with a Google app on "Testing". The mailbox then shows `needs_reauth` and stops sending
  until someone reconnects it.
- Google has announced a rule from 1 February 2027: AI agents from outside your organization must read Gmail through
  Google's own agent tools instead of the Gmail API. Whether it covers an app you make for yourself is not settled;
  a mailbox with an app password does not use that API.
