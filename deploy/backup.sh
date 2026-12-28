#!/usr/bin/env bash
# Logical backup of the ZTR instance database; deploy/restore.sh puts one back.
#   deploy/backup.sh [--dest DIR] [--keep N]
# Runs pg_dump (custom format, compressed) inside the postgres container of this installation's compose
# project (COMPOSE_PROJECT_NAME in deploy/.env, the only value read from there; default ztr-stack).
# The DB role and name come from the container's own POSTGRES_USER / POSTGRES_DB.
# Output: <dest>/ztr-<UTC timestamp>.dump (0600), dest dir 0700. Default <dest>: deploy/backups. That is
# the disk ZTR runs on: copy the backups somewhere else too, or give another --dest.
# Keeps the newest N (default 14) dumps in that dir only. Written to .tmp then renamed: no partial dumps.
# Override the exec prefix (tests, other layouts) with ZTR_BACKUP_EXEC, e.g. "docker exec -i my-pg".
# The instance key: credentials, suppression fingerprints and unsubscribe links in the dump only work
# with the ZTR_SECRET_KEY they were made under, so deploy/.env (or ZTR_BACKUP_ENV) is copied, never
# printed, to <dest>/ztr-<UTC timestamp>.env (0600) beside the dump, never inside it. Store
# that file apart from the dumps (a password manager or another host).
# ZTR_DEPLOY_DIR (default: this folder) is where .env and backups are.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dir="${ZTR_DEPLOY_DIR:-$here}"
dest="$dir/backups"
keep=14
project="${COMPOSE_PROJECT_NAME:-}"
if [ -z "$project" ] && [ -f "$dir/.env" ]; then
  project="$(awk 'index($0, "COMPOSE_PROJECT_NAME=") == 1 { v = substr($0, 22) } END { print v }' "$dir/.env")"
fi
project="${project:-ztr-stack}"

while [ $# -gt 0 ]; do
  case "$1" in
    --dest) dest="${2:?--dest needs a directory}"; shift 2 ;;
    --keep) keep="${2:?--keep needs a number}"; shift 2 ;;
    -h|--help) sed -n '2,/^set /{/^set /!p;}' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$keep" in ''|*[!0-9]*) echo "--keep must be a number" >&2; exit 2 ;; esac
[ "$keep" -ge 1 ] || { echo "--keep must be at least 1" >&2; exit 2; }

if [ -n "${ZTR_BACKUP_EXEC:-}" ]; then
  read -r -a exec_cmd <<<"$ZTR_BACKUP_EXEC"
else
  exec_cmd=(docker compose -p "$project" -f "$here/docker-compose.yml" --env-file "$dir/.env" exec -T postgres)
fi

umask 077
mkdir -p "$dest"
chmod 700 "$dest"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
final="$dest/ztr-$stamp.dump"
tmp="$final.tmp"
envsrc="${ZTR_BACKUP_ENV:-$dir/.env}"
envcopy="$dest/ztr-$stamp.env"
trap 'rm -f "$tmp" "$envcopy.tmp"' EXIT

"${exec_cmd[@]}" sh -c 'exec pg_dump -Fc -Z 6 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' >"$tmp"
[ -s "$tmp" ] || { echo "backup failed: empty dump" >&2; exit 1; }
chmod 600 "$tmp"
mv "$tmp" "$final"

# The instance key file, copied as is (its content is never read into this script or printed).
if [ -f "$envsrc" ]; then
  cp "$envsrc" "$envcopy.tmp"
  chmod 600 "$envcopy.tmp"
  mv "$envcopy.tmp" "$envcopy"
  echo "backup: the instance key file is $envcopy; store it apart from the dumps (a restore needs it)" >&2
else
  echo "backup: WARNING $envsrc not found; keep ZTR_SECRET_KEY from deploy/.env safe yourself, a restore needs it" >&2
fi
trap - EXIT

# Retention: this directory only, our own file pattern only.
i=0
while IFS= read -r f; do
  i=$((i + 1))
  [ "$i" -le "$keep" ] || rm -f -- "$f"
done < <(find "$dest" -maxdepth 1 -type f -name 'ztr-*.dump' | sort -r)
i=0
while IFS= read -r f; do
  i=$((i + 1))
  [ "$i" -le "$keep" ] || rm -f -- "$f"
done < <(find "$dest" -maxdepth 1 -type f -name 'ztr-*.env' | sort -r)

echo "$final"
