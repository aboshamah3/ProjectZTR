#!/usr/bin/env bash
# Looks for keys and passwords in the files of this checkout, or of the folder named after it. Prints the file and the line, never the value.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
version=8.30.1
sha256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/gitleaks.tgz" "https://github.com/gitleaks/gitleaks/releases/download/v$version/gitleaks_${version}_linux_x64.tar.gz"
echo "$sha256  $tmp/gitleaks.tgz" | sha256sum --check --quiet
tar -xzf "$tmp/gitleaks.tgz" -C "$tmp" gitleaks
"$tmp/gitleaks" dir "${1:-.}" --config .github/gitleaks.toml --redact --verbose --no-banner
