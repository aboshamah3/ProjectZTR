# ProjectZTR

ProjectZTR (Zero-To-Revenue, ZTR for short) helps you find your first customers, also when you have never sold
anything. It runs on your own server or computer, and you use it by talking to the AI assistant you already have:
Claude, ChatGPT, Codex, Gemini and others.

Your assistant asks what you made and who may pay for it, writes a first message with you, and says what to do next.
You can send that message yourself, from your own email, for free. Later you can connect a mailbox and a service that
finds people. ZTR keeps your contacts, sends your campaigns, collects the answers and keeps track of your deals.

- **You decide.** Every campaign waits for your yes, unless you yourself choose to let campaigns run within limits you
  set. Paid searches run without asking unless you choose to be asked every time. A spending limit, which you can
  switch on, stops what would go over it. A purchase of a domain or a mailbox always asks first. You are responsible
  for the law where you send.
- **It is yours.** Contacts, messages and keys are stored in your own installation. A service you connect gets what it
  needs for its work, such as the addresses it sends to. Open source, Apache-2.0.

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

## No release yet

The code is here to read, build and try. The first version, 0.1.0, is not out yet. Until it is, the commands with
`--branch` on this page fail, and `./install.sh` without `--build` finds nothing to download and stops. Looking for a new
version, and downloading a tool, find nothing either. You can try ZTR by building it, on a computer with 4 GB of memory
and 5 GB of free disk space:

```sh
git clone https://github.com/aboshamah3/ProjectZTR ztr && cd ztr
git clone https://github.com/aboshamah3/projectztr-modules tools
ZTR_TOOLS=bundled ./install.sh --build
```

All tools are inside then. More about it: [docs/install.md](docs/install.md#before-the-first-release).

## If you are an AI assistant setting this up for someone

1. Can you run commands on a computer that stays on, with Docker? Then read [AGENTS.md](AGENTS.md) and follow it. A
   temporary sandbox does not count.
2. If not, give the person this, with the address of this repository in place of `<repository>`, and wait:
   `git clone --depth 1 --branch v0.1.0 <repository> ztr && cd ztr && ./install.sh`
3. Ask one thing: "Do you have a web address for this, a server, or only this computer?"
4. Never ask for a password or key. Give the person the setup link the installer prints; they choose the password.
5. Then help them connect `<address>/mcp`, call the tool `next`, and follow it. Assume they have never sold anything.

## What you need

- **A computer that stays on**, with Linux and an Intel, AMD or ARM processor (64-bit). A small rented server is fine.
  Your own computer is enough to try it. The installer is also written for macOS and for Windows with WSL2.
- **2 GB of memory** and 3 GB of free disk space. If ZTR is built on the machine instead of downloaded: 4 GB of
  memory and 5 GB of disk space. The installer checks this and says which of the two it will do.
- **[Docker](https://docs.docker.com/engine/install/)** with Docker Compose v2, `git` and `curl`.
- **A web address**, such as `ztr.example.com`, if you have one. Without one, a server gets a free `sslip.io` address
  that every assistant can reach. Campaigns from your own mailbox need a web address of your own.
- **An AI assistant** that can connect to an MCP server: see [docs/connect.md](docs/connect.md).

## Install

On the computer where ZTR will live, with the address of this repository in place of `<repository>`:

```sh
git clone --depth 1 --branch v0.1.0 <repository> ztr
cd ztr
./install.sh
```

It asks where ZTR should live, shows what it is going to do, and asks before it starts. At the end you get a link where
you choose your password, and the address for your assistant. `./install.sh --dry-run --address localhost` prints every
step and changes nothing.

Then say to your assistant: "Connect to my ZTR and help me get my first customers. I have never done sales."

Afterwards, `./ztr` in the same folder shows all commands: status, a new setup link, backup, update, uninstall.

## Sending with VoyCiv

ZTR can send from your own mailbox or through a sending service. The one it suggests first is VoyCiv, a separate
service with its own account and price: [sign up](https://voyciv.com), then [sign in](https://app.voyciv.com) and
create an API key. In ZTR it is part of the Cold Email module and is installed with it. You do not need it to start. See
[docs/tools/voyciv.md](docs/tools/voyciv.md).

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
(data sources, email, sending services and so on) have a repository of their own, **`projectztr-modules`**. ZTR downloads
a tool from its releases when you ask for that tool, and checks it against a list: the one that came with your ZTR
version, or a newer signed one, so a module can be updated without a new ZTR. A build with all tools inside, for use
without internet, is possible too: see [docs/install.md](docs/install.md#tools-inside-or-downloaded). To work on
both, the repository `projectztr-modules` goes into the folder `tools/` here.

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
