# Working on ProjectZTR

Thank you for helping. A small fix can come as a pull request right away. For something larger, open an issue first and
say what you want to change, so that nobody works for nothing. Problems of safety go to [SECURITY.md](SECURITY.md).

A good way to start: connect a service with an account of your own, use it, and send a fix when something is not right.

What you send in is published under [Apache-2.0](LICENSE), like the rest. Send only what you may give away. If you take
code, a picture or a font from somebody else, name its source and licence in [NOTICE](NOTICE).

## What happens to your pull request

We work in a private repository, and each version is exported from there to here. So your pull request is not merged with
the button on GitHub. We put your change into the private repository first, with your name in the message, and it comes
back here with the next export. Then we close the pull request and say in which version it is. That is why every commit
here is by "ProjectZTR".

## Two repositories

This one holds the program. The tools are in the repository `projectztr-modules`, which goes into the folder `tools/`
when you work on both. A change of one tool goes to that repository, a change of what tools can do goes to this one. How a
tool is made: [docs/tool-authoring.md](docs/tool-authoring.md). How the program is built:
[docs/architecture.md](docs/architecture.md).

`pnpm tools:checkout` puts the tools into `tools/`, at the commit that belongs to this version of the program (the
newest one while no release of the tools is pinned here). It leaves a `tools/` folder with changes of yours alone. For a
copy of your own, name it: `pnpm tools:checkout https://github.com/<you>/projectztr-modules`. Without `tools/` the program
still builds.

## Start

You need Node 22.12 or newer, pnpm 9 and Docker. Get the tools first with `pnpm tools:checkout`; the other commands are
in [README.md](README.md#work-on-the-code). `pnpm tools:build` packs the tools. With less than 16 GB of memory, build with
`pnpm build --concurrency=1`.

## Before you open a pull request

| What | Command |
|---|---|
| It builds, and every tool packs | `pnpm build && pnpm tools:build` |
| Types | `pnpm typecheck` |
| The web pages | `pnpm --filter @ztr/web lint` |
| Licences | `pnpm licences:check` |
| A new package | `pnpm install --no-frozen-lockfile` with `tools/` in place, `pnpm licences:check`, and commit the new `pnpm-lock.yaml` and `NOTICE` |

GitHub runs these on every pull request, and looks for keys and passwords in the files
(`.github/workflows/checks.yml`).

**The tests are not here.** They live in our private repository, and we run them there for every change that is sent in.
You do not have to write one. The commands above are all we ask of you.

- Say in the pull request what you changed, how you tried it, and what should happen.
- Text that people read is everyday English, and true.
- No real person, address or key in any file. Use `example.com`.

## Making a release

For the people who may publish. This repository and `projectztr-modules` are written by an export from the private
repository we work in. Nobody changes or commits anything in them by hand: steps 1 to 3 happen in the private one.

1. When tools changed: release `projectztr-modules` first, as its `CONTRIBUTING.md` says. You approve the signing of its
   list there. Then run `pnpm tools:pin https://github.com/<account>/projectztr-modules/releases/download/<tag>/index.json`
   in the private repository and commit the three files in `registry/pinned/`. They go out with the next export.
2. `pnpm release:version 0.1.1`. The version is in many files, and this changes them all. Write what is new under
   `## 0.1.1` in [CHANGELOG.md](CHANGELOG.md), for people who use ZTR and in at most 2,000 characters: Settings shows
   this text.
3. `pnpm release:check`, commit, and export. Each of the two repositories gets one new commit, or none when nothing
   changed in it. Push ProjectZTR first, then `projectztr-modules`. If you use a pull request for it, merge with a **merge
   commit, never squashed or rebased**: `projectztr-modules` names the commit of ProjectZTR, and its release is refused when
   ProjectZTR does not have that commit.
4. In this repository, `node scripts/version.mjs release v0.1.1 <account>` says what is still missing. Then
   `git tag v0.1.1 && git push origin v0.1.1`. GitHub refuses a tag that is not the version in the files. It runs all
   checks, builds the images for Intel, AMD and ARM processors, and writes a **draft** release.
5. Read the draft and publish it. Only then do installations hear of the new version.

A published version never changes. If something is wrong with it, make the next one.

In the private repository the tools lie beside the pinned list. An image built there keeps every tool inside with
`ZTR_TOOLS=bundled` in `deploy/.env`.
