#!/usr/bin/env bash
# The two images of a release. Each processor builds on a machine of its own kind, so nothing is emulated.
#   bash .github/images.sh build <registry>/<account> <amd64|arm64>   builds core and web and pushes them without
#                                                                     a name; writes digests/<image>-<processor>
#   bash .github/images.sh join <registry>/<account> <version>        gives both processors one name and version
# The core image holds no tools: it downloads one when somebody installs it (registry/README.md).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
command="${1:-}" address="${2:-}" third="${3:-}"
[ -n "$address" ] && [ -n "$third" ] || { echo "usage: images.sh build <address> <processor> | join <address> <version>" >&2; exit 2; }

digest() { grep -Ex 'sha256:[0-9a-f]{64}' "digests/$1"; }

case "$command" in
  build)
    # Nothing is written into this folder before the end: it is what the images are built from, and a new file
    # would make the second image start from nothing.
    tmp="$(mktemp -d)"
    # Only a builder of its own can push an image without a name. With the network of this machine it also
    # reaches a registry on 127.0.0.1, for a try without GitHub.
    builder="$(docker buildx create --driver docker-container --driver-opt network=host)"
    trap 'rm -rf "$tmp"; docker buildx rm "$builder" >/dev/null' EXIT
    for image in core web; do
      docker buildx build --builder "$builder" --platform "linux/$third" --progress plain \
        --file deploy/Dockerfile --target "$image" --build-arg ZTR_TOOLS=download \
        --label "org.opencontainers.image.source=https://github.com/${GITHUB_REPOSITORY:-}" \
        --label org.opencontainers.image.licenses=Apache-2.0 \
        --output "type=image,name=$address/projectztr-$image,push-by-digest=true,name-canonical=true,push=true" \
        --metadata-file "$tmp/metadata.json" .
      jq -er '."containerimage.digest"' "$tmp/metadata.json" >"$tmp/$image-$third"
    done
    mkdir -p digests
    mv "$tmp"/*-"$third" digests/
    ;;
  join)
    for image in core web; do
      name="$address/projectztr-$image"
      docker buildx imagetools create --tag "$name:$third" "$name@$(digest "$image-amd64")" "$name@$(digest "$image-arm64")"
      made="$(docker buildx imagetools inspect --raw "$name:$third" | jq -r '.manifests[].platform | "\(.os)/\(.architecture)"')"
      for platform in linux/amd64 linux/arm64; do
        grep -qx "$platform" <<<"$made" || { echo "$name:$third has no image for $platform" >&2; exit 1; }
      done
      echo "$name:$third: linux/amd64 and linux/arm64"
    done
    ;;
  *) echo "images.sh: unknown command $command" >&2; exit 2 ;;
esac
