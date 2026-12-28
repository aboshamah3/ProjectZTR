# Updates of ZTR

When a new version of ZTR is released, Settings tells you and offers to install it. Nothing is installed until the
workspace owner presses **Install**. Everything on this page is in **Settings, Workspace, Updates and modules**.

## Getting newer code

Your ZTR was built from the code, so newer code comes with git, and the card in Settings has nothing to offer for it. Run
this in the folder of ZTR, as one line, so that it stops when a step fails:

```sh
./ztr backup && git pull && git -C tools pull && ./install.sh
```

It makes a backup, gets the newer code of ZTR and of the modules, builds it and starts it. That takes about as long as the first
time. Your data, passwords and address stay. ZTR goes on running while it is built and is away for a moment at the end.
If a step fails, read its last lines, fix that and run the same line again.

Then open Settings, Workspace, Updates and modules: a module you have installed keeps its version until you update it there.

The rest of this page describes numbered versions, which Settings offers by itself.

## What is checked, and how to switch it off

ZTR reads the public list of ProjectZTR releases on GitHub: a few minutes after it starts, and then once a day at a
time it picked for itself. The question says nothing about your installation: not your version, no name or number of
your installation, nothing about your data. GitHub sees the internet address of your server, as every website you open
does.

- When there is a newer version, a dot appears next to **Workspace** in Settings, and the card shows the version and
  what is new.
- To switch the daily look off, turn off **Look for new versions once a day**. ZTR then looks only when the owner
  presses **Look for a new version now**.
- If the card says that this installation does not know where new versions come from, no release address is set
  (`ZTR_IMAGE_ADDRESS` in `deploy/.env` is empty, or is not `ghcr.io/<account>`). ZTR then never looks for a new version
  of ZTR.

## Updates of tools

Modules are the tools you can add to ZTR. They can be updated without a new version of ZTR.

- ProjectZTR publishes a signed list of all modules. ZTR looks at it once a day, under the same switch as above, and
  when the owner presses **Look for a new version now**. The question says nothing about your installation; GitHub sees
  the internet address of your server.
- A newer version of a module appears by itself under **Modules**, **Updates**, below ZTR itself. Nothing is downloaded or
  changed until somebody asks for it. The page also says from when the list is.
- The workspace owner or an admin installs updates with one click. An assistant or the MCP connection can ask for an
  update, but it then waits for a person's yes, after it showed what the update brings. A command in the terminal
  (`./ztr tools upgrade <id>`) runs at once.
- An update that asks for new permissions stays paused until you allow them: Settings, Tools & integrations names them, and
  Connect says yes to exactly those. In the terminal, `./ztr tools connect <id>` names them and prints the command that allows them.

Two kinds of installation keep their list and do not look: one built with all modules inside, and one with its own list
(`ZTR_REGISTRY_URL`). Their modules change with a new build or a new list. How the list is protected is in
[security.md](security.md#tools).

## What Install does

Only the workspace owner sees the button, and only in the web app. An assistant can tell you that a new version is out
and how an update went. It cannot start one.

After you confirm, a small service on your server, the updater, does the work:

1. It stops ZTR and makes a backup of the database and of `deploy/.env` in `deploy/backups`.
2. It gets the new version (or builds it, when your installation builds its own).
3. It updates the database.
4. It starts the new version.
5. It checks that the new version works, and then lets people in again.

ZTR is away for a few minutes, for everyone. Campaigns wait and go on afterwards. You can leave the page open: it waits
and says how it ended. Then reload it.

The updates of your modules are listed on the same card and have a button of their own.

## When something goes wrong

| The page says | What happened | What to do |
|---|---|---|
| was not installed, ZTR went back | A step failed, or the server restarted in the middle. The old version runs again, with the data from the backup. | Try again. `deploy/update/private/last-update.log` on the server says what failed. |
| was not installed, nothing was changed | The updater said no before it began, for example because the disk is too full or files of ZTR were changed on the server. The page gives the reason. | Do what the page says, then try again. |
| The updater on the server did not take the request | Nobody picked the request up for 15 minutes. | Try again, or use the command below. |
| The update needs you | The update stopped halfway and going back by itself could lose something, or did not work. | On the server, in the folder of ZTR, run `./deploy/upgrade.sh`. It prints the commands to run next. |

The backup is kept in every case. If the new version had already let people in when it failed, what came in during that
short time (a reply, an unsubscribe) is not in the backup. The log says so when that can be the case.

## Updating with one command

This works on every installation, with or without the updater. On the server, in the folder where ZTR is installed:

```sh
./ztr upgrade
```

It does the same steps as the button, and goes back in the same way. The script behind it is `deploy/upgrade.sh`;
`deploy/upgrade.sh --help` lists its options, for example one certain version (`--to 1.2.3`).

**If your copy is unchanged but builds its own images** (all tools inside, or a signing key for the tools), update with
`./ztr upgrade --build`. It builds the new version on your server. Without `--build` the command downloads the published
images as soon as a release address is set. The **Install** button goes on building, but it does not have the signing key
from your terminal.

**If you changed the code of ZTR**, neither the button nor `./ztr upgrade` keeps your changes, with or without `--build`.
Both refuse a folder with changed files, and otherwise switch it to the release as it was published: changes you
committed stay in git, but they are not in the version that runs. Bring them to the new release yourself:

1. Make a backup: `./ztr backup`. This way does not go back by itself.
2. Commit your changes on a branch and merge the new release into it: `git fetch --tags origin`, then
   `git merge v1.2.3` (the new version).
3. Run `./install.sh --build`. It builds your code, updates the database and starts the new version.

## Installations without the updater

Without the updater, Settings still tells you about a new version, and shows the command instead of the button.

The installer sets the updater up on a first install, where it can. It cannot when:

- the server has no systemd (for example a Mac), or ZTR is not in a git clone
- no release address is set, or this copy comes from another place than the releases
- files of ZTR were changed in the folder
- the folder belongs to another user than the one who installed ZTR, or setting up a service needs a password
- Docker runs in rootless mode or with other user numbers (userns-remap)

The installer prints the reason, and so does this command, which changes nothing:

```sh
deploy/updater.sh --check
```

To leave the updater out from the start, install with `./install.sh --no-updater`. To add it later:

```sh
sudo deploy/updater.sh --install
```

## Removing the updater

```sh
sudo deploy/updater.sh --remove
```

This takes away the two systemd units (`<project>-updater.path` and `<project>-updater.service`, where `<project>` is
`ztr-stack` unless you changed it) and empties its folders. ZTR itself is not touched and goes on running. Settings then
shows the command instead of the button. `deploy/uninstall.sh`, which removes ZTR with its data, removes the updater
too.

Who can start an update, and what the server accepts, is in [security.md](security.md#updates-of-ztr).
