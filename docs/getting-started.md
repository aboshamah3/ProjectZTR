# Getting started

ZTR (ProjectZTR, Zero-To-Revenue) helps you find your first customers. You talk to your AI assistant; ZTR keeps the
contacts, sends the messages and shows the results. The web pages are there to look, to decide and to set your limits.

## Install it

What you need and the commands are in the [README](../README.md). In short: a computer that stays on, with Docker, and
if you have one, a web address. `./install.sh` asks where ZTR should live and does the rest. Every option, and what to
do when it fails: [install.md](install.md).

## The first quarter of an hour

1. **Choose your password.** Open the link the installer shows. It asks your name, email, password and the name of your
   workspace (usually your company). The link works once, for 24 hours; `./ztr setup-link` makes a new one. Whoever uses
   it first becomes the owner, so do not share it.
2. **Connect your assistant.** You land on the page **Connect** (`/connect`), with your address and the steps for each
   assistant. Your assistant opens a ZTR sign-in page; sign in and press Allow. More in [connect.md](connect.md).
3. **Say:** "Connect to my ZTR and help me get my first customers. I have never done sales."

If you installed ZTR in a terminal, the guided setup goes on there. It waits for your password, asks three questions (what
you made, who may pay for it, which problem it solves) and shows how to connect an assistant. You can skip each
question, stop at any time, and start it again with `./ztr setup`.

From here your assistant leads, one step at a time: describe your product, write a first message, pick about five
people, send, see who answers. The first steps are free and nothing is sent. You can send by hand: ZTR gives you
the text for each person, and you copy it into your own email.

## The four pages

- **Dashboard.** Your results: people contacted, people who replied, meetings booked, deals won, for the time you choose.
  **Needs your review** lists everything that waits for you: a campaign to approve, a reply to answer, a connection that
  broke. Below it is what happened lately.
- **Contacts.** Everybody you know or found, in one table. Search and filter, open a person to see their history, add a
  contact, import or export a CSV file. For an import you say why you may write to these people.
- **Deals.** The people who may buy, by stage, as a board or a list. You move, change or delete a deal here; your
  assistant can add one.
- **Settings**, in four parts:
  - **Tools & integrations**: mailboxes, sending services, data sources and more. "Our pick" marks the one we would take.
  - **AI assistant**: your address, and the assistants that are connected. **Disconnect** ends the access at once.
  - **Sending & approvals**: when your assistant must ask, the spending limit and what your assistant may do. It
    also shows each sending tool's hours and message limit; you change those by asking your assistant.
  - **Workspace**: updates, API keys, and an AI key for writing inside ZTR (optional).

Searching for people, writing campaigns and answering replies are done by talking to your assistant.

## What happens without asking you

At the start, these rules hold. You change the approval mode and the spending limit in **Settings, Sending & approvals**.

- **Every campaign waits for your yes.** You see who gets it, the text and the most it can cost. You can say yes in the
  chat or on the Dashboard.
- **Paid searches and other paid work** run without asking. There is no spending limit until you switch one on. Switched
  on, work that would cost more than what is left does not start; the amounts are $10 a day and $50 a month until you
  change them. It counts real money, not the credits of a plan you already paid for, and not the renewals a provider
  charges by itself. ZTR has no hidden limit per run or per hour. Work whose price ZTR cannot say always asks.
- **A single message**, such as an answer to a reply, can be sent by your assistant without a separate question. Choose
  "Ask me every time" if you want to see each one first.
- **Buying a domain or a mailbox** always asks. Later renewals are charged by the provider, and the spending limit does
  not see them.
- **Saying that somebody agreed** to get messages from you always waits for your yes. "No more messages" is recorded at once.
- **Sending hours.** Each sending tool writes from 08:00 to 20:00 until somebody changes that, and may send one person
  any number of messages until you set a message limit.

Your assistant can make a rule stricter. Loosening one needs you: the approval mode and the spending limit on that page,
a tool's hours or message limit with your yes.

## Sending email

**By hand** is free and needs nothing. When you want ZTR to send:

**Your own mailbox** (Settings, Tools & integrations, Mailboxes):

- *With an app password.* Your address, the mail servers (SMTP and IMAP) and an app password, which is a second
  password for one app that your email provider makes for you.
- *Sign in with Google* or *Sign in with Microsoft 365.* You first register an app of your own there. The page shows the
  exact redirect address to enter and asks for the client id and secret (for Microsoft also the tenant id, or `common`).

Send yourself the test mail first and look in the spam folder too. Campaigns from your own mailbox need a web address of
your own for ZTR, because of the link to unsubscribe. A postal address is optional: if you give your assistant one, it
is printed under that link. Some countries require it. Each mailbox has a daily cap. No mailbox for this yet? You can buy one through ZTR: [mailbox providers](tools/mailbox-providers.md).

**A sending service.** VoyCiv is the one ZTR suggests first. It is a separate service with its own account and price:
sign up at <https://voyciv.com>, sign in at <https://app.voyciv.com> and create an API key there. Then open Settings,
Tools & integrations, VoyCiv, and enter the key. VoyCiv comes with the Cold Email module. See [VoyCiv](tools/voyciv.md) and the [others](tools/sequencers.md).

Keys are stored encrypted and are never shown again in full. Your assistant can also give you a link that works once,
where you enter a key without pasting it into the chat.

A campaign can go to business contacts in any country, and to other people only when they agreed. ZTR has no rules by
country. You are responsible for the law where you send. This is not legal advice.

## Keeping it running

Run these in the folder where you installed ZTR. `./ztr` lists all commands, and each one explains itself with `--help`.

| Command | What it does |
|---|---|
| `./ztr status` | says whether ZTR runs, which version, and its address |
| `./ztr next` | what to do next (after the guided setup) |
| `./ztr connect` | how to connect an assistant |
| `./ztr address set <address>` | changes the address of your ZTR ([what that breaks](install.md#addresses)) |

### Updates

When a new version is out, Settings says so: a dot next to **Workspace**, and the card **Updates** with what is new.
ZTR looks once a day; you can switch that off. Nothing is installed until you, the owner, press **Install**. If the card
shows a command instead of the button, run it on the server:

```sh
./ztr upgrade
```

Both make a backup first, and go back to the old version by themselves when something fails. ZTR is away for a few
minutes. **New versions of your modules (tools) appear on the same card by themselves**, with a button to update them ([how](updates.md#updates-of-tools)).
Your assistant can tell you that a new version is out; it cannot install it. Did you build ZTR yourself? Then use
`./ztr upgrade --build`. Everything about updates: [updates.md](updates.md).

### Backups

```sh
./ztr backup
```

This writes two files to `deploy/backups`: `ztr-<time>.dump`, your data, and `ztr-<time>.env`, the key it was made with.
Without that key, saved passwords and links to unsubscribe in the backup are lost. **Copy both to another place, apart from
each other**: the folder is on the same disk as ZTR. The newest 14 are kept. ZTR makes a backup before each update,
but none on its own every day; for that, let your server run `deploy/backup.sh` on a schedule.

### Putting a backup back

```sh
./ztr restore                                    # lists the backups
./ztr restore deploy/backups/ztr-<time>.dump     # puts one back; asks first
```

Everything saved after that backup is lost. If ZTR does not work with the backup, the data from before comes back. On a
new server: install ZTR, copy both files into `deploy/backups` and restore. The files of your tools are not part of a
backup, so your tools are paused then: open Settings, Workspace, Updates and modules and press **Update all**. ZTR
fetches their files again, and they go on with the data, settings and keys they had. A tool that has changed since the
backup asks for its permissions again first; connect it once more in Settings, Tools & integrations. A tool that cannot
reach its service, or whose key no longer works, gets its files back but stays paused, and the page says why.

### Removing ZTR

```sh
./ztr uninstall                # says exactly what goes, and asks
./ztr uninstall --keep-data    # stops and removes the program, keeps the data; ./install.sh brings it back
```

The first one removes the programs and all data. Backups, `deploy/.env` and the folder stay; the last lines say how to
remove them. Mailboxes or services you pay for elsewhere are not cancelled: do that where you bought them.

## Other ways in

- **Scripts.** Every action ZTR has is also `POST /api/v1/actions/<id>`. `GET /api/v1/actions` lists them and
  `/api/v1/openapi.json` describes them. A script needs an API key from Settings, Workspace.
- **Command line.** `./ztr help all` shows the whole `ztr` command: `actions` and `action <id> --json '<input>'` to run
  one, `apply` for a file that describes the wanted settings, `token create` for a key, `tool pack`, `index` and `keygen`
  for tool authors. It reads `ZTR_URL` and `ZTR_API_KEY`, or `~/.config/ztr/config.json`. Exit code 2 means "waits for
  a person's yes".
- **Assistants without a sign-in page.** As a last resort, make a key in Settings, Workspace, and enter it there as the
  header `x-api-key`. Keep it secret.
