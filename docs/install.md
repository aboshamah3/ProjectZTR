# Installing: every option, and what to do when it fails

The short way is in the [README](../README.md); for an assistant it is [AGENTS.md](../AGENTS.md). This page is the
reference behind both. `./install.sh --help` prints the same options.

## Getting it

```sh
git clone https://github.com/aboshamah3/ProjectZTR ztr && cd ztr && ./install.sh
```

The installer builds ZTR on your machine. It first gets the modules from their own repository, `projectztr-modules`, into
the folder `tools/`, when they are not there. This needs 4 GB of memory and 7 GB of free disk space, and can take a
quarter of an hour or longer. All tools are inside then, so installing one downloads nothing. Getting newer code is
described in [updates.md](updates.md#getting-newer-code).

## Addresses

ZTR has one address, for people, assistants and links in messages. `--address` takes one of these:

| Address | For | What happens |
|---|---|---|
| `ztr.example.com` | a server with a web address | The name must lead to this server (a DNS A record). ZTR gets a free certificate by itself, through port 80 or 443. |
| `203.0.113.5.sslip.io` | a server without a web address | The server's own IP address, then `.sslip.io`. Gets a real certificate too, so every assistant can connect. A campaign from your own mailbox is refused until ZTR has a web address of its own; a sending service works. |
| `localhost`, the same as `http://localhost:8080` | this computer only | Reachable from this computer alone (bound to 127.0.0.1). Assistants on the web or on a phone cannot connect. |

A public `http://` address and a bare IP address are refused, with the reason: signing in and assistants need https.
Other ports: `--http-port` and `--https-port`. A public address needs port 80 or 443 for its certificate, and the web
versions of some assistants reach only port 443.

`--site-address` and `--base-url` are the older names of `--address` and keep working.

**Changing the address later:** `./ztr address set <address>`. It says what the change breaks: every assistant has to
connect again with the new address; mailboxes signed in with Google or Microsoft, and services that send ZTR events,
need the new address in their settings. Links to unsubscribe in messages already sent use the old name. ZTR goes on
answering there as long as that name leads to the server; `--forget-old` stops it.

## Ways to run the installer

```sh
./install.sh                                    # in a terminal: asks, installs, then starts the guided setup
./install.sh --yes --address ztr.example.com    # asks nothing; the same without a terminal
./install.sh --yes --json --address <address>   # for programs: one JSON object on stdout, the rest on stderr
./install.sh --dry-run --address <address>      # prints every step and every problem, changes nothing
```

Running it again at any time is safe. It goes on where it stopped, fills in settings that are missing, and never
replaces a password or key it made.

`--json` prints exactly one object, also when it fails:

```json
{"status":"ready","url":"https://ztr.example.com","mcpUrl":"https://ztr.example.com/mcp","setupUrl":"https://ztr.example.com/first-run#token=…","next":"…"}
```

`status` is `ready`, `claimed` (it has an owner already), `refused` (exit 1 or 2), `failed` (3), `stopped` (130) or
`dry-run`. Fields that are not known are `null`. `setupUrl` works like a password until it is used: do not log it.

| Exit code | Meaning |
|---|---|
| 0 | ready, or it has an owner already, or the dry run is done |
| 1 | a check stopped it, or you answered no: nothing was changed |
| 2 | a wrong option, no address, or an address that cannot work: nothing was changed |
| 3 | a step failed after the work began: fix what the last lines say and run it again |
| 130 | stopped with Ctrl-C, or by a signal: run it again to go on |

## What it does

Before anything changes it checks Docker, Docker Compose v2, curl, git (when it has to get the modules), the processor,
memory, disk space, the address and the ports. Every problem is one line that says what to do. Then:

1. It creates `deploy/.env` (readable only by you) from `deploy/.env.template`, with generated secrets:
   `ZTR_SECRET_KEY`, `BETTER_AUTH_SECRET` and the database passwords. The file is never overwritten; later runs only
   fill in what is missing.
2. It downloads the `core` and `web` images, or builds them (below).
3. It starts Postgres and runs `ztr migrate`.
4. It starts core, web and Caddy, and waits until both answer through Caddy (`/healthz` and `/web-health`).
5. On a first install it sets up the updater, where that is possible ([updates.md](updates.md)). `--no-updater` leaves
   it out, `--updater` adds it later.
6. It makes the setup link, `<address>/first-run#token=…`. The link works once, for 24 hours. The first person who uses
   it becomes the owner. `./ztr setup-link` makes a new one, and the old one stops working.

The dry run counts nine steps for the same work.

**Memory and disk.** The containers may use 1600 MB together: Postgres 512, core 640, web 384, Caddy 64. The installer
asks for at least 1700 MB of memory, and for 3000 MB of free disk space when it downloads or 7000 MB when it builds. A
downloaded installation took about 2400 MB when it was new; the rest is for your data, logs and backups. A build
took about 5.6 GB. In a test of a new installation the containers never used more than 400 MB together, and
installing took about two minutes, not counting the download. One step of a build needs about 2 GB of memory for
itself, so the installer does not build when Docker has less than 2800 MB, and warns below 3500 MB. In an earlier
build, core used about 137 MB when idle and 384 MB with 27 tools installed.
After several tool upgrades in a row core may restart itself once to free memory; `ztr tools upgrade --all` waits for it
and goes on. To give core more, set `ZTR_CORE_MEMORY_MB` in `deploy/.env` (default 640; core's JavaScript may use 70% of
it) and run `./install.sh` again; on a server with 8 GB or more, 1280 avoids those restarts.

## Downloaded or built here

`ZTR_IMAGE_ADDRESS` in `deploy/.env.template` is the one setting that says where releases are published. The installer
copies it to `deploy/.env`.

- **Set, and your copy of the code is a release:** the installer downloads `projectztr-core` and `projectztr-web` in that
  version. A release has a fixed list of modules in `registry/pinned/`.
- **Empty, or your copy has no such list:** this copy is built on your machine, both images.
  Without the list, all modules go inside, and the installer clones their repository into `tools/` when it is missing.

`--build` always builds. If your installation runs its own build, **use `--build` every time**: without it, the next
`./install.sh` or `./ztr upgrade` replaces your build with the downloaded version as soon as there is one for it.

- **An unchanged copy:** get newer code with the one line in [updates.md](updates.md#getting-newer-code).
- **Changed code:** run `./install.sh --build` after each change. `./ztr upgrade` and the **Install** button do not keep
  code changes, so you bring them to a new release yourself, with git:
  [how](updates.md#updating-with-one-command).

### Tools inside, or downloaded

The tools, also called modules, have a repository of their own, `projectztr-modules`. Each version of ZTR holds a list of
them, with the address, version and checksum of each. There are two kinds of image:

- **Download.** The image holds only the list. When you install a module, ZTR downloads that one module and compares it
  with the checksum in the list. A module that is installed needs no internet to keep running. About once a day ZTR also
  looks for a newer list, signed by ProjectZTR, so an update of a module can appear without a new version of ZTR
  ([updates.md](updates.md#updates-of-tools)).
- **All tools inside**, for use without internet. Installing a tool then downloads nothing, and ZTR keeps the list it was
  built with: new versions of modules come with a new build. To build it, check out the tools repository as the folder
  `tools/`, then:

  ```sh
  ZTR_TOOLS=bundled ./install.sh --build
  ```

  Put `ZTR_TOOLS=bundled` in `deploy/.env` as well, so that later builds do the same.

With `ZTR_TOOLS` empty, the installer puts the tools inside when your copy has no list of them (`registry/pinned/`). A
release has that list, and a build of it leaves the tools out. How the list is made is in
[registry/README.md](../registry/README.md).

A build with another address for VoyCiv (`ZTR_VOYCIV_UPSTREAM_HOST`) works only with the tools inside. Where they would be
left out, it stops until you set `ZTR_TOOLS=bundled`. Nobody needs that setting to use VoyCiv.

### Whom ZTR trusts for tools

The list inside the image is trusted as it is, without a key or a signature, in production too. `tools_list` then says
`registryTrusted: true`. A newer list that ZTR found by itself is used only when it is signed with one of the two keys of
ProjectZTR; you set nothing for that. A list at any other address (`ZTR_REGISTRY_URL`) is used only when its signature
(`index.json.sig`) fits a key in `ZTR_REGISTRY_PUBKEYS` (public keys, separated by commas, in `deploy/.env`). A wrong
signature is always refused, also on the list in the image while keys are set. A list that is not trusted can be looked
at; every install from it is refused with `forbidden`, and `registryUntrustedReason` says why. With a list of your own,
ZTR does not look for a newer one.

The two keys come with the first release of the modules. Until then ZTR uses only the list it was built with, or your own.

Signing the list of your own build is optional: pass the key as the build secret `ZTR_REGISTRY_SIGNING_KEY`. It is never
stored in an image. More in [security.md](security.md#tools).

## Behind a web server you already have

When another web server owns ports 80 and 443:

```sh
./install.sh --behind-proxy --address ztr.example.com
```

ZTR then opens no port to the internet. Your web server keeps the certificate and passes the address on to ZTR:

- a web server on the same computer: to `http://127.0.0.1:8088` (another port: `ZTR_PROXY_PORT=<number> ./install.sh …`)
- a web server in Docker: attach the external network `ztr-stack_app` and pass on to `ztr-caddy:8088`

It must send `X-Forwarded-Proto: https`. `deploy/edge-caddy.snippet` is an example for Caddy; its line `import common`
belongs to that server's own settings, so leave it out if you have no such snippet. ZTR believes `X-Forwarded-*` only from
private addresses. If a service such as Cloudflare stands in front of your web server, see "Client IP" in
[security.md](security.md#rate-limits-and-health-signal).

The choice is kept in `deploy/.env` (`COMPOSE_FILE`), so later runs need no option. To run Docker Compose yourself,
work in the folder `deploy/` without `-f`, or pass both files:
`-f deploy/docker-compose.yml -f deploy/docker-compose.behind-proxy.yml`.

## Without a person: the owner options

For automation only. An assistant that helps a person uses the setup link instead, so that it never knows the password.

```sh
export ZTR_OWNER_PASSWORD   # from your secret store
./install.sh --yes --address ztr.example.com --owner-email owner@example.com --workspace 'Example'
```

All three are needed: email, password and workspace. They can come from `ZTR_OWNER_EMAIL`, `ZTR_OWNER_PASSWORD` and
`ZTR_WORKSPACE`; prefer that for the password. The installer runs `ztr init`, creates the owner, writes an operator key
to `deploy/operator-key` (readable only by you) and prints only that path. The key can do everything the owner's
assistant can. It belongs to the owner: never print it, paste it into a chat, commit it or copy it into another file.

## Check that it runs

```sh
./ztr status
```

It says whether ZTR runs, which version, and at which address. `GET <address>/healthz` answers `ok` for core and
`GET <address>/web-health` for the web pages. With an operator key you can also list the tools:
`ZTR_API_KEY="$(cat deploy/operator-key)" ./ztr tools list`. Over MCP, `setup` with `status` lists what is installed.

## When something goes wrong

Logs: `docker compose -f deploy/docker-compose.yml logs core web caddy postgres`.

1. **Ports 80 or 443 are in use.** The check says by what. Stop that program (only if its owner agrees), or put ZTR
   [behind it](#behind-a-web-server-you-already-have).
2. **No certificate, or the wait for `/healthz` ends without an answer.** The name must lead to this server, and ports
   80 and 443 must be open to the internet, also in the firewall of your hosting company. `docker compose -f
   deploy/docker-compose.yml logs caddy` shows the reason. To try ZTR without all that, use `--address localhost`.
3. **Core does not become healthy, or keeps restarting.** Look at the logs of `core` and `postgres`. `Invalid
   environment: missing: …` names settings that `deploy/.env` lacks: run `./install.sh` again, which fills them in.
   Do not change the database passwords after the first start: the data keeps the old ones. If core says that
   `ZTR_SECRET_KEY` does not match, see "Backups" in [security.md](security.md#backups).
4. **Signing in, connecting an assistant or saving a form fails with `forbidden`, or you are signed out at once.** You
   must open exactly the address ZTR was installed with. `ZTR_BASE_URL` and `ZTR_WEB_ORIGIN` in `deploy/.env` must both be
   that address, with `https://` and without a path; `./ztr address set <address>` writes them together. Behind your own
   web server `ZTR_SITE_ADDRESS` is `http://:8088`, and that server must send `X-Forwarded-Proto: https`.
5. **"This ZTR already has an owner", and you need an operator key.** Do not reset anything. The owner makes one in the
   web app (Settings, Workspace), or runs `./ztr token create --name agent --operator` in their own terminal, where it asks
   for the workspace name. An assistant never does this. If the key goes into `deploy/operator-key`, make the file
   readable only by you (mode 0600).
6. **Installing a tool answers `forbidden` and names `ZTR_REGISTRY_URL` or `ZTR_REGISTRY_PUBKEYS`.** The list of tools is
   not trusted ([why](#whom-ztr-trusts-for-tools)). Either `ZTR_REGISTRY_URL` points to another list that is not signed
   by one of your keys, or keys are set and the list has a signature that does not fit. An assistant does not change these
   settings to get around it. The owner fixes the signature or the keys, or goes back to the list in the image.
7. **Installed behind another web server, and the address does not answer.** That server must reach ZTR: at
   `127.0.0.1:8088` on the same computer, or at `ztr-caddy:8088` over the network `ztr-stack_app` in Docker.
8. **"The data of an earlier install is still here".** `deploy/.env` is missing, but the database of an earlier install
   exists, and new passwords would not open it. Put the file back and run the installer again.

An installation whose `deploy/.env` still has keys from before the product's name changed: `./install.sh
--migrate-env-only` renames them and does nothing else. Every normal run does this too.
