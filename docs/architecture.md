# Architecture (as built)

## Two servers, one origin

```
 browser / MCP client / webhook senders
              |
            Caddy  (deploy/Caddyfile)  :80/:443, one public origin
     path split:
       /api/*  /mcp  /mcp/*  /.well-known/*  /f/*  /u/*  /s/*  /in/*  /p/*  /healthz   -> core
       everything else (pages, /_next/*, /sign-in, /consent, /first-run, /connect, /pair, /web-health) -> web
              |                                   |
   core: Hono on Node, :8787                  web: Next.js standalone, :3000
   API, MCP, workers, CLI, tools            App Router
              |
        Postgres 16 + pgvector (internal)
```

- **core** (`apps/core`) holds every secret, serves REST actions, MCP, OAuth, public endpoints (`/f` forms,
  `/u` unsubscribe, `/s` secret links, `/in` inbound webhooks, `/p` pages of tools) and runs the pg-boss workers
  (`--role=all`). Its image also holds the `ztr` command and the list of tools (see [Two repositories](#two-repositories)).
- **web** (`apps/web`) is a separate Node server. It gets no core secrets. The browser talks to core on the same
  origin, so Better Auth cookies, OAuth redirects and the CSRF origin check all see one origin
  (`ZTR_BASE_URL` = `ZTR_WEB_ORIGIN`). Core's unknown routes answer JSON 404, never HTML.
- **cli** (`apps/cli`) is `ztr`, inside the core container: migrate, init, setup-link, reset-password, setup, connect, next, token,
  limits, status, actions, apply, tools, tool pack/index/keygen. `./ztr` at the top of the folder is a small host script
  that passes commands on to it and starts the scripts in `deploy/` (upgrade, backup, restore, address, uninstall).
- A browser that opens `/mcp` is sent to the page `/connect`; an assistant that calls it reaches core.
- Only Caddy publishes ports; Postgres and web are internal, and no container mounts the Docker socket. Memory limits:
  Postgres 512M, core 640M, web 384M, Caddy 64M, 1600M together. Core's share is `ZTR_CORE_MEMORY_MB` in `deploy/.env`
  (default 640, the heap is 70% of it; 1280 is recommended on a server with 8 GB or more). In an earlier build the core image was 324 MiB and the web
  image 127 MiB, and core used 137 MiB when idle and about 384 MiB with 27 tools installed. Core's JavaScript heap is
  70% of that setting, 448 MiB by default (`deploy/docker-compose.yml`). The old code of an upgraded tool stays in memory until core
  restarts, so core restarts itself cleanly when its heap passes 70% after several upgrades (`ZTR_SELF_RESTART=1`).

## Two repositories

- **ProjectZTR** (this one): core, web, the CLI, the shared packages, the installer, and `registry/` with the fixed list
  of tools.
- **`projectztr-modules`**: the content of `tools/`, one folder per tool. Each release of it carries one package per tool
  and an index. While you work on both, it goes into the folder `tools/` here. VoyCiv has a package of its own, but it is
  part of the Cold Email module (`sequencers`): the two are installed and removed together.

A release of ProjectZTR pins one release of the tools: `registry/pinned/` holds each tool's address, version, size and
SHA-256, and it becomes part of the core image. When somebody installs a tool, or module (web app, assistant or `./ztr
tools install <id>`), core downloads only that package, compares it with the list and refuses anything else. An installed
tool lives on the data volume and needs no internet.

New versions of modules do not wait for a new ProjectZTR. Each release of the tools carries a signed public list of every
version so far. In a download image, `registry/live.json` says where the newest one is, and core looks there about once a
day, under the same switch as the look for a new ZTR. It believes only a list signed with one of the two keys in
`apps/core/src/tools/list-keys.ts`, with a higher number than the list it has, and keeps it on the data volume
(`apps/core/src/tools/live-list.ts`). The list only offers: code arrives when a person asks for an install or an update.
An assistant may install a module; an update asked for over MCP waits for a person's yes. An image with every package
inside, and a server with its own `ZTR_REGISTRY_URL`, keep their list.

An image can also be built with every package inside, for use without internet (`ZTR_TOOLS=bundled`). As long as the
tools have no published release (`ZTR_TOOLS_ADDRESS` in `deploy/.env.template` is empty), every build does that. How to
choose: [install.md](install.md#tools-inside-or-downloaded); how a release is made: [registry/README.md](../registry/README.md);
what is checked: [security.md](security.md#tools).

## Updates of ZTR: two folders between core and the host

```
 container core                       host: the folder deploy/update/
   /update/request  ---- writes ---->   request/   request.json: id, version, requestedAt
                                           |  <project>-updater.path (systemd) sees it
                                           v
                                        private/   the request that was taken, the lock, last-update.log
                                           |  <project>-updater.service runs deploy/updater.sh,
                                           |  which runs deploy/upgrade.sh --to <version>
                                           v
   /update/status   <--- reads -------  status/    status.json: state, step, from, to, reason
```

No container can control Docker, so core only asks. `docker-compose.yml` mounts `request/`, which core writes to, and
`status/`, which is read-only for core; no container sees `private/`. `status.json` is there only while the updater is
installed: without it, Settings shows the command instead of the button. Core's side is `apps/core/src/updates/` (the
daily look at the release list, the state, the request); what each field means is at the top of `deploy/updater.sh`. See
[updates.md](updates.md) and [security.md](security.md#updates-of-ztr).

## MCP first

An MCP client is a complete way to run the product; the web app is one more client of the same actions. The owner's
OAuth sign-in (or an owner operator key) sees about ten workflow tools (`setup`, `manage_tools`, `prospect`,
`contacts`, `campaign`, `inbox`, `deals`, `get_run`, `next`, `approve`) plus the older generic tools. Each workflow
tool maps `{ operation, ...input }` to one registry action and runs it through `executeAction`
(`apps/core/src/registry/execute.ts`), the one executor REST and the CLI use too. Who must approve follows the
workspace's approval mode and spending limit (`apps/core/src/registry/approval.ts`); long work is a run with an authority
row the jobs spend from (`apps/core/src/runs/`); events reach the owner outside the app through notification
destinations (`apps/core/src/notifications/`). The whole loop needs no
request outside `/mcp`, `/.well-known/*` and the OAuth routes.

## The web app

`apps/web` is a Next.js app (App Router, `output: 'standalone'`) that runs as its own server behind Caddy; core serves no
pages of the app. Sign-in uses Better Auth through core. `images.unoptimized` is set, and `sharp` (LGPL libvips) is left
out of the install with `pnpm.ignoredOptionalDependencies` in the root `package.json`.

## Packages

| Path | Role |
|---|---|
| `packages/sdk` | contracts: `defineAction`, `defineTool`, `ManifestV1`, states, capabilities, errors, brand (`src/brand.ts`) |
| `packages/db` | Drizzle schema and SQL migrations; roles `ztr_owner` (migrate, tool installs) and `ztr_app` (runtime); row-level security |
| `packages/ai` | `runStructured`, model resolution, pricing, untrusted-text wrapping, a scripted mock model |
| `packages/client` | typed client for the action API, ActionMap types |
| `packages/piece-host` | runs an allow-listed set of Activepieces pieces outside Activepieces |
| `apps/core` | the server (below) |
| `tools/*` | the first-party tools, one folder each (the content of `projectztr-modules`) |
| `registry/` | the list of tools, and the scripts that build, release and pin it |

## Inside core

- **Action registry** (`registry/`): one `defineAction` per capability, with zod input and output, effects and
  permissions. REST (`/api/v1/actions/:id`), MCP, the CLI and the web client are thin wrappers. `executeAction`
  validates, authorizes, applies idempotency keys, creates approval tickets and emits events.
- **Auth** (`auth/`): Better Auth with organizations, API keys and the MCP/OAuth provider. Sessions start in the
  user's oldest workspace.
- **Permission and gate** (`permission/`, `gate/`): the consent ledger, suppression list, each sending
  tool's hours and message limit, mailbox caps. See [security.md](security.md).
- **Selling** (`selling/`, `import/`, `people/`, `campaigns/`): people, companies, lists, CSV import with
  attestation, campaigns and enrolments, deals and pipeline.
- **Talking** (`dispatch/`, `email/`, `inbox/`, `ingress/`): approved dispatches sent over SMTP, IMAP sync with
  threading, reply classification, public ingress and webhook receipts (`webhook-dispatch` worker emits
  `webhook.received`). An unreachable mail server defers sends with backoff instead of failing them.
- **Tools** (`tools/`, `registry/index`): install, configure, check, pause, upgrade, uninstall; signed registry;
  egress-limited provider fetch; desired-state (`ztr apply`).
- **AI** (`ai/`): offer interview, reply classification, draft with grounding and lint. Every call is budgeted.
- **Wizard** (`wizard/`): the step-by-step setup (owner, AI key, interview, recommend, install, configure, done), also driven by `wizard_next` over MCP. `next` (`next/`) leads through the same setup in plain words and is what assistants use.
- **Credentials** (`credentials/`): sealed storage, redaction, one-time secret links.
- **Notifications** (`notifications/`): destinations (`notification_destination`: Telegram with the owner's own bot,
  email through a connected mailbox, a signed https webhook) and one `notification_delivery` per destination and
  event. An outbox subscriber per event type (`events.ts`) renders names and counts from the event's ids and, in
  the relay's transaction, inserts the deliveries and enqueues `notify-deliver`; it does no network. The
  `notify-deliver` worker (`deliver.ts`) claims a delivery, sends it outside any transaction, then records `sent`,
  `uncertain` (timeout after sending; not retried) or a failure (retried after 1, 5, 30 minutes; 10 in a row pause
  the destination). A destination's quiet hours hold all but `budget` and `connection`, then send one grouped
  message.

- **Updates** (`updates/`): the daily look at the release list and at the list of modules, and the request for the updater
  (above).
- **Guide** (`guide/`): the help texts of the `guide` tool and the words of the steps of `next`.

## Pages

The web app has four pages: Dashboard, Contacts, Deals and Settings (Tools & integrations, AI assistant, Sending &
approvals, Workspace). Searching for people, campaigns and replies are an assistant's work over MCP; what waits for a
person shows on the Dashboard under "Needs your review".

- **Routes**: the four pages live in the `(hubs)` route group, `apps/web/app/(hubs)/<page>/`; the navigation is
  `apps/web/config/menu.config.tsx`. The pages a person can reach before or while signing in (`/first-run`, `/sign-in`,
  `/reset-password`, `/consent`, `/pair`) are in `(auth)`. `/connect` is public and holds no secret.
- **`ui.manifest`** tells the web app which panels the installed tools have, by slot, and the state of each tool. Tools add
  no navigation entry; the settings form of a tool is the `settings.tool` slot (see
  [tool-authoring.md](tool-authoring.md#panel-slots)).
- **`people.list`**: each item has `stage`, one of `found`, `ready`, `in_outreach`, `replied`, `booked`, `won`. The name of
  the open deal's stage is `dealStage`. `people.stages` returns the stage for a list of person ids. The `stage` filter input
  is a pipeline stage id or name.
- **`wizard.skip`**: a person can skip a skippable setup step. It installs and deletes nothing, and `wizard.reset`
  clears the skips.

## Data

One Postgres. Core tables are workspace-scoped with RLS; each tool owns a `tool_<id>` schema created by its
migrations. Events are partitioned and written through an outbox; workers are pg-boss queues in the same database.

## Choices worth knowing

1. The installer runs `ztr migrate` before it starts core, because core's boot touches the users table.
2. The compose project is called `ztr-stack` by default, so it never collides with the development project `ztr`.
3. `registry/planned.json` lists tools that are planned and not built.
