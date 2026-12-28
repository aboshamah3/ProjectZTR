#!/usr/bin/env bash
# Updates ZTR to a newer release, and goes back by itself when that does not work.
#
#   deploy/upgrade.sh                  # to the newest release
#   deploy/upgrade.sh --to 1.2.3       # to this release
#   deploy/upgrade.sh --build          # builds the images on this machine instead of downloading them
#   deploy/upgrade.sh --recover        # after a run that was cut off (a power cut, kill -9): goes back by itself
#                                      # when the database was not touched yet; else it prints what to do
#
# What it does: checks everything first, stops core so nothing is written, makes a backup
# (deploy/backups), switches this folder to the release, gets its images, updates the database, starts,
# and checks that ZTR is healthy and reports the new version. ZTR does not answer while this runs: nobody
# reaches the new version, and it sends no messages, before those checks have passed.
#
# When a step fails after the backup, it goes back: the old code, settings and images, and the database
# from that backup (when the update had touched it). The logs of the failed version are kept in
# deploy/upgrade-failed.log.
#
# It refuses, before anything stops: a version older than the installed one, a folder with changed files,
# too little disk space, and a folder that is not a git clone.
#
# Exit codes (fixed; other programs rely on them):
#   0  done, or already at that version
#   1  refused by a check, or stopped before the backup was made: nothing was changed
#   2  refused because of a wrong option: nothing was changed
#   3  the update failed and it went back: the old version runs again with the data from the backup
#   4  a person is needed: going back failed too, or an earlier run was cut off. Nothing was removed, and
#      the commands to run are printed
#
# Options may also come from the environment: ZTR_HEALTH_TIMEOUT (seconds, default 300), ZTR_DEPLOY_DIR
# (default: this folder; where .env and backups are). Keep it working with bash 3.2.
set -euo pipefail

# The update replaces this very file, so it runs from a copy outside the folder.
if [ "${1:-}" != --copied ]; then
  for arg in "$@"; do
    case "$arg" in -h|--help) sed -n '2,/^set /{/^set /!p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;; esac
  done
  root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  copy="$(mktemp -d "${TMPDIR:-/tmp}/ztr-upgrade.XXXXXX")"
  cp "$root/deploy/upgrade.sh" "$root/deploy/address.sh" "$root/deploy/lib/stack.sh" "$copy/"
  exec bash "$copy/upgrade.sh" --copied "$root" "$@"
fi
COPY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "$COPY" in */ztr-upgrade.*) ;; *) echo "upgrade.sh: --copied is not an option" >&2; exit 2 ;; esac
ROOT="$2"
shift 2

DEPLOY_DIR="$(cd "${ZTR_DEPLOY_DIR:-$ROOT/deploy}" && pwd)"
cd "$ROOT"
HEALTH_TIMEOUT="${ZTR_HEALTH_TIMEOUT:-300}"
STATE="$DEPLOY_DIR/upgrade.state" # exists from just before core stops until the end; also the lock
LOGS="$DEPLOY_DIR/upgrade-failed.log"
DB_ASIDE=ztr_failed_upgrade
IMAGES_MB=1800       # room for the new images when they are downloaded (measured: 1630 MB)
BUILD_IMAGES_MB=2000 # and when they are built here
# shellcheck source=deploy/address.sh
. "$COPY/address.sh" # env_get, env_set
# shellcheck source=deploy/lib/stack.sh
. "$COPY/stack.sh"

# --- how it ends ------------------------------------------------------------------------------------
PHASE=checks # checks: nothing touched; stopped: core is stopped; changed: there is a backup to go back to
ENDED=0      # 1 when this script chose the exit code itself
OLD_REF=""   # the branch or commit this folder was on
OLD_VERSION=""
NEW_VERSION=""
DUMP=""
TAGGED=0     # 1 when the old images have a tag of their own
MIGRATED=0   # 1 once the update may have touched the database
OPENED=0     # 1 once people may have reached the new version: what they did is not in the backup
SENDING=0    # 1 once the new version may have sent messages, which the backup does not know either
say() { echo "upgrade.sh: $*" >&2; }
leave() { # CODE: removes this copy and ends
  ENDED=1
  rm -f "$COPY/upgrade.sh" "$COPY/address.sh" "$COPY/stack.sh"
  rmdir "$COPY" 2>/dev/null || true
  exit "$1"
}
refuse() { say "$*"; say "Nothing was changed."; leave 1; }
wrong() { say "$*"; say "Nothing was changed."; leave 2; }
state_save() { # what a later run needs to say how to go back by hand
  local k tmp
  tmp="$(mktemp "$STATE.XXXXXX")"
  { echo "PID=$$"; for k in PHASE OLD_REF OLD_VERSION NEW_VERSION DUMP TAGGED MIGRATED OPENED SENDING; do echo "$k=${!k}"; done; } >"$tmp"
  mv "$tmp" "$STATE"
}
warn_lost() { # going back forgets what happened with the new version
  [ "$SENDING" != 1 ] || say "ZTR $NEW_VERSION may have sent messages before it was stopped. $OLD_VERSION does not know about them, so they can be sent again."
  [ "$OPENED" != 1 ] || say "People may have reached ZTR $NEW_VERSION before it was stopped. Replies, unsubscribes and changes from that time are not in the data from before the update, so someone who unsubscribed then can get mail again."
}
failed() { # REASON: undoes what was done so far, and ends
  local reason="$*"
  unstoppable # going back is not interrupted
  set +e
  case "$PHASE" in
    checks) refuse "$reason" ;;
    stopped)
      say "$reason"
      say "No backup was made, so the update did not start. Starting ZTR again."
      if compose start core && stack_healthy; then
        forget
        say "ZTR $OLD_VERSION runs again. Nothing was changed."
        leave 1
      fi
      by_hand "ZTR did not start again." ;;
  esac
  say "the update to $NEW_VERSION failed: $reason"
  say "Going back to $OLD_VERSION."
  (umask 077; compose logs --no-color --tail 300 core web >"$LOGS" 2>&1)
  if go_back; then
    forget
    say "ZTR $OLD_VERSION runs again, with the data from before the update."
    warn_lost
    say "The backup is kept: $DUMP"
    say "What the failed version logged: $LOGS"
    leave 3
  fi
  by_hand "going back did not work either."
}
go_back() {
  local aside=0
  compose stop core # with the new files; again below with the old ones, in case these are the problem
  git checkout -q "$OLD_REF" || return 1
  cp -p "${DUMP%.dump}.env" "$ENV_FILE" || return 1
  stack_open || return 1
  compose stop core || return 1
  if [ "$TAGGED" = 1 ]; then
    docker tag "$PROJECT-core:before-upgrade" "$(image_name core)" || return 1
    docker tag "$PROJECT-web:before-upgrade" "$(image_name web)" || return 1
  fi
  if [ "$MIGRATED" = 1 ]; then
    compose up -d --wait postgres || return 1
    db_load "$DUMP" || return 1
    db_drop "$DB_ASIDE" || return 1
    db_put "$DB_LOADING" "$DB_ASIDE" || return 1
    # The old data is live again. If the old version now fails to start, the commands for a person must not
    # load the backup a second time: that would forget what comes in from here on.
    aside=1
    MIGRATED=0
    state_save
  fi
  stack_start || return 1
  [ "$aside" != 1 ] || db_drop "$DB_ASIDE" || say "the database $DB_ASIDE is left over and can be dropped."
}
forget() { # everything ended well: drop what only going back needed
  rm -f "$STATE"
  [ "$TAGGED" != 1 ] || docker image rm "$PROJECT-core:before-upgrade" "$PROJECT-web:before-upgrade" >/dev/null 2>&1 || true
}
by_hand() { # REASON: nothing is removed; prints the exact commands
  local dir=""
  say "$*"
  say "A person is needed. Nothing was removed.${DUMP:+ Your data from before the update is in $DUMP}"
  warn_lost
  say "Fix what the lines above say, then run these commands one after the other:"
  {
    printf '  cd %q\n' "$ROOT"
    if [ "$PHASE" = changed ]; then
      printf '  %s\n' "$(compose_line stop core)"
      printf '  git checkout %q\n' "$OLD_REF"
      printf '  cp -p %q %q\n' "${DUMP%.dump}.env" "$ENV_FILE"
      if [ "$TAGGED" = 1 ]; then
        ENV_FILE_NOW="$ENV_FILE"; ENV_FILE="${DUMP%.dump}.env"
        printf '  docker tag %q %q\n' "$PROJECT-core:before-upgrade" "$(image_name core)" "$PROJECT-web:before-upgrade" "$(image_name web)"
        ENV_FILE="$ENV_FILE_NOW"
      fi
    fi
    if [ "$PHASE" = changed ] && [ "$MIGRATED" = 1 ]; then
      [ "$DEPLOY_DIR" = "$ROOT/deploy" ] || dir="$(printf 'ZTR_DEPLOY_DIR=%q ' "$DEPLOY_DIR")"
      printf '  %s\n' "$(compose_line up -d --wait postgres)"
      printf '  %sdeploy/restore.sh --yes %q\n' "$dir" "$DUMP"
    elif [ "$PHASE" = changed ]; then
      stack_start_lines
    else
      printf '  %s\n' "$(compose_line up -d)"
    fi
    [ "$TAGGED" != 1 ] || printf '  docker image rm %q %q\n' "$PROJECT-core:before-upgrade" "$PROJECT-web:before-upgrade"
    printf '  rm %q\n' "$STATE"
  } >&2
  leave 4
}
trap '[ "$ENDED" = 1 ] || failed "an unexpected error stopped the update (the lines above say more)."' EXIT
trap 'failed "it was stopped."' INT TERM HUP

# --- versions ---------------------------------------------------------------------------------------
is_version() { # the whole text, not one of its lines: the installed version comes from core
  case "$1" in *[!0-9.]*) return 1 ;; esac
  printf '%s\n' "$1" | grep -Eq '^(0|[1-9][0-9]{0,5})(\.(0|[1-9][0-9]{0,5})){2}$'
}
newest() { sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1; }
older() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | newest)" = "$2" ]; } # A B: A is older than B
package_version() { sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1; }

BUILD=0
RECOVER=0
TO=""
while [ $# -gt 0 ]; do
  case "$1" in
    --to) [ $# -ge 2 ] || wrong "--to needs a version, for example --to 1.2.3"; TO="${2:-none}"; shift 2 ;;
    --to=*) TO="${1#*=}"; TO="${TO:-none}"; shift ;;
    --build) BUILD=1; shift ;;
    --recover) RECOVER=1; shift ;;
    *) wrong "unknown option $1 (see --help)" ;;
  esac
done
TO="${TO#v}"
[ -z "$TO" ] || is_version "$TO" || wrong "--to needs a version with three numbers, for example --to 1.2.3"

# --- checks: nothing is touched before all of them pass ---------------------------------------------
stack_open || refuse "ZTR is not installed here ($ENV_FILE is missing). Run ./install.sh"
if [ -e "$STATE" ]; then
  ! upgrade_running || refuse "another update is running (process $(env_get PID "$STATE")). Wait until it ends."
  for k in PHASE OLD_REF OLD_VERSION NEW_VERSION DUMP TAGGED MIGRATED OPENED SENDING; do printf -v "$k" '%s' "$(env_get "$k" "$STATE")"; done
  if [ "$RECOVER" = 1 ] && [ "$MIGRATED" != 1 ]; then # nothing that came in since can be lost
    state_save # this run is the one that works on it now
    failed "it was cut off in the middle."
  fi
  if [ "$MIGRATED" = 1 ]; then
    passed="$OPENED"
    OPENED=1; SENDING=1 # not known what ran since then (a restart of the machine, ./install.sh), so assume it
    release="$(git rev-parse --verify --quiet "refs/tags/v$NEW_VERSION^{commit}" || true)"
    if [ -n "$release" ] && [ "$(git rev-parse HEAD)" = "$release" ]; then # going back had not begun
      say "the last update (from $OLD_VERSION to $NEW_VERSION) was cut off, but ZTR $NEW_VERSION is in place."
      [ "$passed" != 1 ] || say "It had passed its checks, so keeping it is better than going back."
      say "If ZTR works and shows the right data now, keep it, and nothing is lost. Run these commands and ignore the rest:"
      { stack_start_lines
        [ "$TAGGED" != 1 ] || printf '  docker image rm %q %q\n' "$PROJECT-core:before-upgrade" "$PROJECT-web:before-upgrade"
        printf '  rm %q\n' "$STATE"; } >&2
      by_hand "Otherwise go back to $OLD_VERSION."
    fi
  fi
  by_hand "the last update (from $OLD_VERSION to $NEW_VERSION) was cut off in the middle."
fi
[ "$RECOVER" != 1 ] || { echo "No update was cut off. Nothing to do."; leave 0; }
command -v git >/dev/null 2>&1 || refuse "git is missing. Install it with your package manager (for example: sudo apt install git)."
docker version >/dev/null 2>&1 || refuse "Docker does not answer. Start it, or run this as a user who may use Docker."
[ -e "$ROOT/.git" ] || refuse "$ROOT is not a git clone, so it cannot switch to a release by itself. Install from a clone of the repository to use this."
changed="$(git status --porcelain --untracked-files=no)" || refuse "git cannot read $ROOT (its message is above)."
[ -z "$changed" ] || refuse "files of ZTR were changed in $ROOT, and an update would lose that. See them with: git -C $ROOT status"
GIT_TERMINAL_PROMPT=0 git fetch --quiet --tags origin || refuse "could not get the list of releases (git's message is above). Check the internet connection and run this again."
NEW_VERSION="$TO"
if [ -z "$NEW_VERSION" ]; then
  NEW_VERSION="$(git tag --list 'v*' | sed 's/^v//' | while read -r v; do if is_version "$v"; then echo "$v"; fi; done | newest)"
  [ -n "$NEW_VERSION" ] || refuse "there is no numbered version to install. To get newer code, run this in $ROOT: ./ztr backup && git pull && git -C tools pull && ./install.sh"
fi
TAG="refs/tags/v$NEW_VERSION"
git rev-parse --verify --quiet "$TAG^{commit}" >/dev/null || refuse "there is no release $NEW_VERSION."

# The version that runs now; this folder may be ahead of it (git pull without an update).
OLD_VERSION="$(stack_version || true)"
[ -n "$OLD_VERSION" ] || OLD_VERSION="$(package_version <apps/core/package.json)"
is_version "$OLD_VERSION" || refuse "could not tell which version is installed."
if [ "$NEW_VERSION" = "$OLD_VERSION" ]; then
  if [ -n "$TO" ]; then echo "ZTR $OLD_VERSION is already installed. Nothing to do."
  else echo "ZTR $OLD_VERSION is the newest release. Nothing to do."; fi
  leave 0
fi
older "$OLD_VERSION" "$NEW_VERSION" || refuse "$NEW_VERSION is older than the installed version $OLD_VERSION, and an older version cannot read the newer database."
[ "$(git show "$TAG:apps/core/package.json" 2>/dev/null | package_version)" = "$NEW_VERSION" ] || refuse "the release $NEW_VERSION is broken: its files carry another version."
in_the_way="$(git ls-files --others --exclude-standard | while IFS= read -r f; do if git cat-file -e "$TAG:$f" 2>/dev/null; then echo "$f"; fi; done)"
[ -z "$in_the_way" ] || refuse "these files are yours, but the release has files with the same names. Move them away first: $(printf '%s' "$in_the_way" | tr '\n' ' ')"

db_bytes="$(pg_sql '' 'select pg_database_size(current_database())')" || db_bytes=""
case "$db_bytes" in ''|*[!0-9]*) refuse "the database does not answer, so no backup can be made. Start ZTR first: ./install.sh" ;; esac
db_mb=$((db_bytes / 1048576 + 1))
# Docker's disk gets the images and, when it has to go back, a second copy of the database. The backup may
# be on the same disk.
need="$IMAGES_MB"
if [ "$BUILD" = 1 ] || [ -z "$(env_get ZTR_IMAGE_ADDRESS "$ENV_FILE")" ]; then need="$BUILD_IMAGES_MB"; fi
docker_dir="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
[ -n "$docker_dir" ] && [ -d "$docker_dir" ] || docker_dir="$ROOT" # Docker Desktop keeps its files inside its own machine
check_disk() { # DIR MB
  local free
  free="$(free_mb "$1")"
  if [ -n "$free" ] && [ "$free" -lt "$2" ]; then
    refuse "only $free MB of disk space is free in $1 and the update needs $2 MB. Free some space (docker system df shows what Docker uses; docker image prune -a removes images no container uses)."
  fi
}
check_disk "$docker_dir" $((need + 2 * db_mb))
check_disk "$DEPLOY_DIR" "$db_mb"

OLD_REF="$(git symbolic-ref --quiet --short HEAD || git rev-parse HEAD)"

# --- 1. backup --------------------------------------------------------------------------------------
STEP=0
step() { STEP=$((STEP + 1)); echo "==> step $STEP/6: $*"; }
step "stop core and make a backup"
(set -C; echo "PID=$$" >"$STATE") 2>/dev/null || refuse "another update has just started, or $DEPLOY_DIR cannot be written to."
PHASE=stopped
state_save
if [ "$BUILD" = 1 ] || [ -z "$(env_get ZTR_IMAGE_ADDRESS "$ENV_FILE")" ]; then
  # A build gives its images the names of the old ones: those keep a tag of their own.
  for s in core web; do
    id="$(compose ps -aq "$s" | head -n 1)"
    [ -z "$id" ] || id="$(docker inspect --format '{{.Image}}' "$id")"
    docker tag "${id:-$(image_name "$s")}" "$PROJECT-$s:before-upgrade" || failed "could not keep the old $s image."
  done
  TAGGED=1
  state_save
fi
compose stop core || failed "could not stop core."
DUMP="$(env -u ZTR_BACKUP_EXEC -u ZTR_BACKUP_ENV ZTR_DEPLOY_DIR="$DEPLOY_DIR" bash "$ROOT/deploy/backup.sh" | tail -n 1)" || { DUMP=""; failed "the backup failed."; }
if [ ! -s "$DUMP" ] || [ ! -s "${DUMP%.dump}.env" ] || ! db_readable "$DUMP"; then DUMP=""; failed "the backup is not complete."; fi
echo "    backup: $DUMP"
PHASE=changed
state_save

# --- 2-6. the new version ---------------------------------------------------------------------------
step "switch to release $NEW_VERSION (from $OLD_VERSION)"
git -c advice.detachedHead=false checkout -q --detach "$TAG" || failed "git could not switch to the release."
ZTR_DEPLOY_DIR="$DEPLOY_DIR" bash "$ROOT/install.sh" --env-only >/dev/null || failed "could not add the new settings to $ENV_FILE."
stack_open || failed "$ENV_FILE is missing."

if [ "$BUILD" != 1 ] && [ -n "$(env_get ZTR_IMAGE_ADDRESS "$ENV_FILE")" ]; then
  step "download the images"
  image_version="$NEW_VERSION"
  (export ZTR_VERSION="$image_version"; compose pull core web) || failed "could not download the images."
else
  step "build the images on this machine"
  image_version=local
  (export ZTR_VERSION="$image_version"; compose build core web) || failed "could not build the images."
fi
env_set ZTR_VERSION "$image_version" "$ENV_FILE"

step "update the database"
MIGRATED=1
state_save
compose up -d --wait postgres || failed "the database did not start."
compose run --rm --no-deps core ztr migrate || failed "the database could not be updated."

step "start"
stack_try || failed "the new version did not start, or it is not healthy."

step "check the version and open ZTR again"
reported="$(stack_version || true)"
[ "$reported" = "$NEW_VERSION" ] || failed "it reports version ${reported:-unknown} instead of $NEW_VERSION."

# The new version works: only now people may reach it, and then it may send. From here a signal or a closed
# terminal does not go back any more, because going back would forget what came in and what was sent.
unstoppable
OPENED=1
state_save
stack_open_door || failed "the new version cannot be reached through Caddy."
SENDING=1
state_save
stack_send || failed "the new version is not healthy with its workers."
ENDED=1
forget
echo "ZTR $NEW_VERSION runs. The backup from before the update is kept: $DUMP" || true
leave 0
