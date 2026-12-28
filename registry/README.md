# Tool registry

This directory is the default (bundled) tool registry (`ZTR_REGISTRY_URL` defaults to
`registry/index.json` under the app root, `file:///app/registry/index.json` in the core image). Core reads `index.json` to list the tools that can be
installed. A registry can also be served over `https://`.

## What is written here, and by what

| Path | Written by | In git |
|---|---|---|
| `index.json`, `packages/` | `pnpm tools:build`, from `tools/`; in an image, the image build | no |
| `pinned/index.json`, `index.json.sig`, `release.json` | `pnpm tools:pin`, from a release of the tools | yes |
| `planned.json`, `recommended.json` | by hand | yes |

Core reads `index.json`. `pinned/` is the fixed list: the tools this version of ProjectZTR installs, each
with its address, version, SHA-256 and size, and the commit of the tools repository they were built from.
`pnpm tools:build` never changes it. `pinned/` holds three files (`index.json`, `index.json.sig`, `release.json`),
and the folder is missing until the first release is pinned. `live.json` (written by the image build, not in git)
says where the newest public list is.

## The kinds of build

The build option `ZTR_TOOLS` (`deploy/.env`, or `--build-arg`) decides what the core image holds:

- `bundled`: every package. Installing a tool needs no internet, and `tools/` must be there to build it.
- `download`: the fixed list and no package. `tools/` is not needed. Core downloads a tool when it is
  installed and compares it with the SHA-256 in the list.

Empty means `bundled` while `ZTR_TOOLS_ADDRESS` in `deploy/.env.template` is empty, and `download` after
that. `./install.sh` chooses `bundled` by itself while there is no `pinned/`, whatever that address is. In both kinds
the index is part of the image, so core trusts it without a signature.
`ZTR_VOYCIV_UPSTREAM_HOST` works only with `bundled`; together with `download` the build stops.

Seen from the running server there are four kinds, and only the first looks for newer lists:

| Build | List it uses |
|---|---|
| `download` | the fixed list, or a newer signed public one found about once a day |
| `bundled` | the list made with the image; it changes with a new build |
| own `ZTR_REGISTRY_URL` | that list, signed with a key in `ZTR_REGISTRY_PUBKEYS` when it is remote |
| local development (`pnpm tools:build`) | `registry/index.json` as built |

The newest list is at `<repository>/releases/latest/download/index.json`, worked out from `ZTR_TOOLS_ADDRESS` when that
ends in `/releases/download`; with another shape there is no `live.json` and core keeps the fixed list.

## Releasing the tools

**Before the first release the owner has to make the two keys.** Run `ztr tool keygen --out <file>` twice, on your own
computer. Put both public keys into `apps/core/src/tools/list-keys.ts`, the first private key into the environment
`release` of the tools repository on GitHub as `ZTR_LIST_SIGNING_KEY` (required reviewer: you; tags `v*` only), and keep
the second private key offline. Until then `list-keys.ts` is empty: no public release can be made and `tools:pin` refuses
every list.

A version tag in the tools repository does the release on GitHub (`.github/workflows/release.yml` there): the checks
and the build, then the job `sign`, which waits for your approval and writes `index.json.sig` with `openssl`, then publish. By
hand it is:

```sh
# With the tools repository checked out as tools/, and no uncommitted change in it. --previous needs the
# index.json.sig of that list beside it.
pnpm tools:release --base https://github.com/<account>/projectztr-modules/releases/download/v2 \
  --out /tmp/tools-v2 --previous https://github.com/<account>/projectztr-modules/releases/download/v1/index.json
# Sign the list (Ed25519, base64, over the exact bytes):
openssl pkeyutl -sign -rawin -inkey <private key file> -in /tmp/tools-v2/index.json | openssl base64 -A \
  > /tmp/tools-v2/index.json.sig
# Upload every file of /tmp/tools-v2 to that release, then:
pnpm tools:pin https://github.com/<account>/projectztr-modules/releases/download/v2/index.json
# Commit registry/pinned/ (three files).
```

- `tools:release` writes the new packages, `index.json` and `release.json` into a new folder. It uploads and signs
  nothing. The first release takes `--first` instead of `--previous`. The earlier list with the highest number must be
  signed with a key in `list-keys.ts`. The pinned list always counts as an earlier one, so a release that somebody hid on
  GitHub is not forgotten, and `--first` is refused once there is a pinned list.
- The list has a number, `serial`, one higher than the highest before it, so a newer list can be told from an older one.
  It names every version ever released, each at the address it was released at first: a package that did not change is
  not uploaded again.
- An entry describes the newest version of a tool; a version for another `coreApi` carries its own description in `meta`.
- A released version never changes, because core keeps the installed folder of a version. A tool whose
  package differs from the one an earlier index lists needs a new version number, or the release stops. That
  includes a change in a shared package, which is part of every tool's bundle.
- `tools:pin` first checks `index.json.sig` against the keys in `list-keys.ts`, also for a local folder. It refuses a
  list without a number, one older than the pinned one, another list with the same number and one that leaves out a
  pinned version. Then it reads every package and compares its size and SHA-256.
- `release.json` is not signed. It names the commit of the tools repository that `tools:checkout` takes; it does not
  change which packages `tools:pin` accepts. Reading a release from its address, `tools:pin` refuses a commit that is not
  on the main branch of that repository or in one of its tags. From a folder it does not ask.
- When `tools/` is not a repository of its own, pass `--commit` and `--date` to `tools:release`.
- A key that is lost or stolen: [docs/security.md](../docs/security.md#tools).

## Package format

A package is a gzip tar named `<id>-<version>.tgz`. Its root may hold only:

- `tool.json`: the manifest, validated with `ManifestV1` from `@ztr/sdk`
- the `entry` file named in the manifest (or the top-level directory that contains it)
- `settings.schema.json` (optional)
- `migrations/NNNN_*.sql` (optional)
- `prompts/*.md` (optional)
- `logos/<name>.svg` or `.png` (optional, at most 64 KB each): the tool icon (`logo`) and provider logos (`providers[].logo`); the index carries them inline as `data:` URLs
- `LICENSE`, `NOTICE`

Before core installs a package it checks the SHA-256 against the index entry, then reads the
headers. It rejects absolute paths, `..` segments, symlinks, hard links, devices and FIFOs,
archives with more than 2,000 entries, and archives that unpack to more than 200 MB. It then
checks the manifest `id` and `version` against the index entry. Only after all of that does it
extract the package (with `tar` in strict mode) into a staging directory and rename it to
`ZTR_DATA_DIR/modules/<id>/<version>/` (the install directory keeps its pre-rename name, so a
rollback finds its files). If any step fails, the staging directory is removed and nothing is
left under it.

A package that lies beside a local index (`packages/<id>-<version>.tgz`) is used when its SHA-256 matches.
Otherwise it is downloaded, only over `https://` (or from `file://`), up to 50 MB in 45 s in all.
The host is resolved first, and core refuses private, loopback, link-local and cloud metadata
addresses.

## Index format

```json
{
  "registryVersion": 1,
  "serial": 2,
  "generatedAt": "2026-11-27T00:00:00.000Z",
  "tools": [
    {
      "id": "demo-mod", "name": "Demo", "summary": "…", "kind": "embedded",
      "provides": [], "wizard": { "recommendedFor": [] },
      "status": "published",
      "versions": [
        { "version": "1.0.0", "coreApi": "^2.1.0", "url": "packages/demo-mod-1.0.0.tgz",
          "sha256": "<64 hex>", "size": 309 }
      ]
    }
  ]
}
```

`serial` is the number of a released list; a list built beside its packages has none. A version may carry `meta`
(above). `status` is `published` or `planned`. A relative `url` is resolved against the index URL.
Each package holds its manifest as `tool.json` at its root. The list has one format, the one above. An installed
package whose `coreApi` does not accept this core's tool API (2.1.0) is paused with the reason
`needs an upgrade for this version of ProjectZTR` until `tools.upgrade` reinstalls it.

## Signing and trust

`index.json.sig` sits next to the index. A public release always has one; a list of your own needs one only when it is
remote. The newer public list that core finds by itself is checked against the two keys in
`apps/core/src/tools/list-keys.ts`, not against `ZTR_REGISTRY_PUBKEYS`; the rest of this section is about the list at
`ZTR_REGISTRY_URL`. A signature is a base64 Ed25519 signature over
the exact bytes of `index.json`, so changing even one byte (whitespace included) breaks it. Core
treats an index as trusted when:

- it is the bundled registry: this directory as shipped with core (the default `ZTR_REGISTRY_URL`,
  `file:///app/registry/index.json` in the core image), with no signature needed, in production too.
  Whoever can change these files can change core's own code, so a signature here adds nothing
  (docs/security.md). If `ZTR_REGISTRY_PUBKEYS` is set and the bundled index does carry a
  signature, that signature must verify;
- the signature verifies against one of the keys in `ZTR_REGISTRY_PUBKEYS` (base64 SPKI DER,
  separated by commas); this is the only way a remote (`https://`) registry is trusted; or
- the URL is another `file://` path, `ZTR_DEV_TRUST_LOCAL_REGISTRY=1` is set, `NODE_ENV` is not
  `production` and no keys are configured (local development).

You can browse an untrusted index, but installing from it fails with `forbidden`: core would load
tool code it cannot attribute to a publisher it trusts, and tools run inside the core process.

## CLI

```sh
ztr tool keygen --out ~/.config/ztr/registry-key.pem   # prints the public key; the private key file is mode 0600
ztr tool pack ./my-tool --out registry/packages      # prints the path and sha256
ztr tool index registry/packages --out registry/index.json --sign ~/.config/ztr/registry-key.pem
```

Do not put the private key in this repository.
