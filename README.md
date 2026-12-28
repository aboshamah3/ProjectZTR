# ProjectZTR

![Zero-to-Revenue: the shortest path to early revenue. The open-source B2B sales hub you run from your AI assistant.](docs/media/cover.png)

**You built it. Now let your AI find the customers.**

You can ship an app in a weekend now. Selling it is the part nobody hands you a prompt for: who do I sell this to, and
what do I say?

Normally that means a lead database, an email finder, a sending tool, a CRM and a booking link, each with its own login
and its own bill. ProjectZTR (Zero-to-Revenue, ZTR for short) is everything between zero and revenue, through a single
MCP connection. It is an open-source, self-hosted B2B sales hub for founders, freelancers and vibe coders: find
prospects, launch campaigns, manage conversations, book meetings and close deals, all from the AI assistant you already
talk to.

Connect it, then just ask:

- "I build booking pages. Who needs one?"
- "Draft one email per clinic for my review."
- "Who wants a demo? Draft a reply."
- "What should I do next?"

## What you get

- **No sales background needed.** It asks what you made and who may pay for it, writes the first message with you, and
  tells you the next step.
- **One conversation instead of five tabs.** Prospecting, research, outreach, replies, meetings and deals in one place,
  with a CRM, a sales pipeline and a dashboard built in, and 50+ services you can connect when you need them.
- **You stay in charge.** By default every campaign waits for your yes. Paid searches run without asking, inside the
  spending limit once you switch it on. Buying a domain or a mailbox always asks first.
- **It is yours.** Open source (Apache-2.0), on your own server. A service you connect gets what it needs for its
  work, such as the addresses it sends to.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/dashboard-dark.png">
  <img alt="The Dashboard: people contacted, replies, meetings and deals won" src="docs/media/dashboard-light.png" width="49%">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/contacts-dark.png">
  <img alt="Contacts, with the stage of each person" src="docs/media/contacts-light.png" width="49%">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/settings-dark.png">
  <img alt="Settings: the tools you can connect" src="docs/media/settings-light.png" width="49%">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/connect-dark.png">
  <img alt="The page with the address for your AI assistant" src="docs/media/connect-light.png" width="49%">
</picture>

The people and companies in these pictures are invented.

## Install

On the computer where ZTR will live:

```sh
git clone https://github.com/aboshamah3/ProjectZTR ztr && cd ztr && ./install.sh
```

It asks where ZTR should live, shows what it is going to do, and asks before it starts. Then it gets the tools and
builds everything on your machine. That can take a quarter of an hour or longer, so go make a coffee.

At the end you get a link where you choose your password, and the address for your assistant. Then say to your assistant:
"Connect to my ZTR and help me get my first customers. I have never done sales."

Want to look first? In that folder, `./install.sh --dry-run --address localhost` prints every step and changes nothing.
Later, `./ztr` in the same folder shows all commands: status, a new setup link, backup, update, uninstall.

## What you need

- **A small server or VPS that stays on**, with Linux and a 64-bit Intel, AMD or ARM processor. Your own computer is
  enough to try it. The installer is also written for macOS and for Windows with WSL2.
- **4 GB of memory and 7 GB of free disk space**, because ZTR is built on your machine.
- **[Docker](https://docs.docker.com/engine/install/)** with Docker Compose v2, `git` and `curl`.
- **Your AI assistant**: Claude Code, Codex, Gemini CLI, Antigravity or another one that can connect to an MCP server.
  See [docs/connect.md](docs/connect.md).
- **A web address**, such as `ztr.example.com`, if you have one. Without one, a server gets a free `sslip.io` address
  that every assistant can reach. Campaigns from your own mailbox need a web address of your own.

## Good to know before you install

- You can start free with your own email. Some data and sending services charge for what you use, on your own account
  with them.
- No spam please. WhatsApp and AI calls are for people who agreed to hear from you, Telegram answers people who wrote
  first, and LinkedIn is a task list you work by hand unless you choose otherwise. You are responsible for the law where
  you send.
- If something in the setup annoys you, I want to hear it: open an issue.

## If you are an AI assistant setting this up for someone

1. Can you run commands on a computer that stays on, with Docker? Then read [AGENTS.md](AGENTS.md) and follow it. A
   temporary sandbox does not count.
2. If not, give the person the command under [Install](#install) and wait.
3. Ask one thing: "Do you have a web address for this, a server, or only this computer?"
4. Never ask for a password or key. Give the person the setup link the installer prints; they choose the password.
5. Then help them connect `<address>/mcp`, call the tool `next`, and follow it. Assume they have never sold anything.

## Documents

| For | Read |
|---|---|
| Your first days with ZTR, updates, backups, removing it | [docs/getting-started.md](docs/getting-started.md) |
| Connecting an assistant | [docs/connect.md](docs/connect.md) |
| Every option of the installer, and what to do when it fails | [docs/install.md](docs/install.md) |
| How new versions arrive | [docs/updates.md](docs/updates.md) |
| Assistants working in ZTR: the order, the keys, the rules | [docs/assistant-guide.md](docs/assistant-guide.md) |
| The MCP server in detail | [docs/mcp.md](docs/mcp.md) |
| What is enforced, and what is not | [docs/security.md](docs/security.md) |
| How it is built | [docs/architecture.md](docs/architecture.md) |
| Each tool: its services, the keys, the limits and what it costs | [docs/tools](docs/tools), and [how to write one](docs/tool-authoring.md) |
| What is new in each version | [CHANGELOG.md](CHANGELOG.md) |
| Reporting a security problem | [SECURITY.md](SECURITY.md) |
| Helping with the code, and making a release | [CONTRIBUTING.md](CONTRIBUTING.md) |

## Two repositories

This one, **ProjectZTR**, holds the program: the server, the web pages, the `ztr` command and the installer. The tools
(data sources, email, sending services and so on) have a repository of their own,
[**`projectztr-modules`**](https://github.com/aboshamah3/projectztr-modules).
The installer puts them into the folder `tools/` here and builds them in, so adding a tool later downloads nothing.

## Work on the code

You need Node 22.12 or newer, pnpm 9 and Docker.

```sh
pnpm tools:checkout                      # gets the tools into tools/
pnpm install
cp .env.example .env                     # settings for development; never commit these two files
cp deploy/.env.example deploy/.env       # the password of the database for development
pnpm db:up                               # starts that database on 127.0.0.1:5440
pnpm build && pnpm tools:build           # the second one packs the tools
pnpm typecheck
pnpm --filter @ztr/web lint              # the web pages
pnpm licences:check                      # the licences of all packages; refreshes the third-party part of NOTICE
```

The examples work together as they are. `ZTR_PG_PASSWORD` in `deploy/.env` is the password in both database addresses of
`.env`: to have another one, change it in all three places before the first `pnpm db:up`. The other values in `.env` matter
only when you start the server from here.

What to run before you send in a change, and where the tests are, is in
[CONTRIBUTING.md](CONTRIBUTING.md#before-you-open-a-pull-request).

| Folder | What |
|---|---|
| `apps/core` | the server: actions, REST, MCP, sign-in, background work |
| `apps/web` | the web pages (Next.js) |
| `apps/cli` | the `ztr` command |
| `packages/*` | shared code: `sdk`, `db`, `ai`, `client`, `piece-host` |
| `tools/*` | the tools (the content of `projectztr-modules`) |
| `registry/` | the list of tools and how it is made |
| `deploy/`, `install.sh`, `ztr` | installing and running it |

Licensed under [Apache-2.0](LICENSE). Notices of others are in [NOTICE](NOTICE).
