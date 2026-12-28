#!/usr/bin/env bash
# The updater: carries out the update the owner asked for with "Install" in Settings.
#
#   deploy/updater.sh              # carries out a waiting request, once, and ends (the service runs this)
#   deploy/updater.sh --install    # sets the updater up on this server (./install.sh does it for you)
#   deploy/updater.sh --remove     # takes it away again; ZTR itself is not touched
#   deploy/updater.sh --check      # says whether it can be set up here, and changes nothing
#
# To update by hand, use deploy/upgrade.sh. The updater does not need to be there for that.
#
# How it works. ZTR runs in containers, and none of them can control Docker. So core only leaves a small
# file with a version number, systemd on this server notices it (<project>-updater.path) and starts this
# script (<project>-updater.service) as the user who installed ZTR. The script checks the request and runs
# deploy/upgrade.sh --to <version>: backup, download, database, start, checks, and back to the old version
# when something fails.
#
#   deploy/update/request/   core writes request.json here:
#                            {"id":"<uuid>","version":"1.2.3","requestedAt":"<ISO time, UTC>"}
#   deploy/update/status/    core only reads here: status.json, which is there only while the updater is
#                            {"updater":1,"id","state","step","from","to","reason","finishedAt"}
#   deploy/update/private/   no container sees this: the request that was taken, the lock, last-update.log
#
#   state    idle, running, done, went_back (the old version runs again) or failed
#   step     backup, download, migrate, start or check
#   reason   with went_back:  update_failed   a step failed
#                             interrupted     it was cut off (a power cut, a restart of the server)
#            with failed:     needs_person    going back needs a person: deploy/upgrade.sh prints the commands
#            with failed, and nothing was changed:
#              bad_request       not a request as above
#              not_newer         that version is not newer than the installed one
#              unknown_version   there is no such release
#              other_repository  this copy is not from the account in ZTR_IMAGE_ADDRESS
#              no_connection     the list of releases does not answer
#              changed_files     files of ZTR were changed in this folder
#              busy              deploy/upgrade.sh is running already
#              refused           upgrade.sh said no before it began (last-update.log says why)
#              interrupted       it was cut off before it began
#
# Whoever controls core controls the request, so nothing in it is trusted: at most 1 KB of a regular file,
# exactly these three fields, not older than 15 minutes, and a version that is newer than the one this
# folder is at and that the repository in ZTR_IMAGE_ADDRESS has released. What core says about its own
# version does not count. The request is removed before the work starts.
#
# Exit codes: 0 the request was dealt with (status.json says how), or there was none; 1 it could not run,
# or (--check, --install) the updater cannot be set up here; 2 a wrong option.
#
# It needs Linux with systemd. ZTR_UNIT_DIR (default /etc/systemd/system) is where the units go.
set -euo pipefail

usage() { sed -n '2,/^set /{/^set /!p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY_DIR="${ZTR_DEPLOY_DIR:-$ROOT/deploy}"
ENV_FILE="$DEPLOY_DIR/.env"
UNIT_DIR="${ZTR_UNIT_DIR:-/etc/systemd/system}"
UPDATE_DIR="$ROOT/deploy/update"
STATUS="$UPDATE_DIR/status/status.json"
TAKEN="$UPDATE_DIR/private/request.json"
LOG="$UPDATE_DIR/private/last-update.log"
CORE_USER=10001       # the user of the core container (deploy/Dockerfile)
MAX_BYTES=1024
MAX_AGE=900           # seconds a request is good for
PAUSE=5               # after a request that is not carried out, so that a flood of them stays cheap
SHELL_PROJECT="${COMPOSE_PROJECT_NAME:-}"
unset COMPOSE_PROJECT_NAME COMPOSE_FILE # deploy/.env has the only copy
LC_ALL=C              # [0-9] and lengths mean bytes
# shellcheck source=deploy/address.sh
. "$ROOT/deploy/address.sh" # env_get
# shellcheck source=deploy/lib/stack.sh
. "$ROOT/deploy/lib/stack.sh" # upgrade_running
say() { echo "updater.sh: $*" >&2; }

# --- what this installation is ------------------------------------------------------------------------
setting() { # KEY -> its value in deploy/.env, else the template's
  local v=""
  [ ! -f "$ENV_FILE" ] || v="$(env_get "$1" "$ENV_FILE")"
  [ -n "$v" ] || v="$(env_get "$1" "$ROOT/deploy/.env.template")"
  printf '%s\n' "$v"
}
project() { local v; v="$(setting COMPOSE_PROJECT_NAME)"; printf '%s\n' "${v:-ztr-stack}"; }
account() { # the GitHub account that publishes ZTR; core reads the same setting the same way (env.ts)
  local v
  v="$(setting ZTR_IMAGE_ADDRESS)"
  [[ "$v" =~ ^ghcr\.io/([a-z0-9](-?[a-z0-9]){0,38})/?$ ]] || return 1
  printf '%s\n' "${BASH_REMATCH[1]}"
}
from_that_repository() { # is `origin`, the only place upgrade.sh gets releases from, that account's ProjectZTR?
  local owner url
  owner="$(account)" || return 1
  url="$(git -C "$ROOT" config --get-all remote.origin.url | tr '[:upper:]' '[:lower:]')" || return 1
  # The whole value must match, so two addresses do not pass either.
  [[ "$url" =~ ^(https://([^/@[:space:]]+@)?github\.com/|git@github\.com:|ssh://git@github\.com/)"$owner"/projectztr(\.git)?/?$ ]]
}
is_version() { [[ "$1" =~ ^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$ ]]; }
newer() { # A B: A is newer than B
  [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)" = "$1" ]
}
installed_version() { # as this server knows it; core is not asked, because it could name an older one
  local v
  v="$(env_get ZTR_VERSION "$ENV_FILE")"
  is_version "$v" || v="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/apps/core/package.json" | head -n 1)"
  is_version "$v" && printf '%s\n' "$v"
}
owner_of() { stat -c %U "$1"; }
changed_files() { [ -n "$(git -C "$ROOT" status --porcelain --untracked-files=no 2>/dev/null || echo unreadable)" ]; }

# --- status.json --------------------------------------------------------------------------------------
ID=""; FROM=""; TO=""; STEP=""
quoted() { if [ -n "$1" ]; then printf '"%s"' "$1"; else printf null; fi; }
status_write() { # STATE [REASON]: every value is a fixed word or was checked, so none needs escaping
  local tmp end=""
  case "$1" in idle|running) ;; *) end="$(date -u +%Y-%m-%dT%H:%M:%SZ)" ;; esac
  tmp="$(mktemp "$UPDATE_DIR/status/.status.XXXXXX")"
  printf '{"updater":1,"id":%s,"state":"%s","step":%s,"from":%s,"to":%s,"reason":%s,"finishedAt":%s}\n' "$(quoted "$ID")" "$1" \
    "$(quoted "$STEP")" "$(quoted "$FROM")" "$(quoted "$TO")" "$(quoted "${2:-}")" "$(quoted "$end")" >"$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$STATUS"
}
status_get() { sed -n "s/.*\"$1\":\"\([A-Za-z0-9_.:-]*\)\".*/\1/p" "$STATUS"; }
status_again() { ID="$(status_get id)"; FROM="$(status_get from)"; TO="$(status_get to)"; STEP="$(status_get step)"; }

# --- the request --------------------------------------------------------------------------------------
no() { # REASON TEXT: this request is not carried out, and nothing was changed
  say "$2 Nothing was changed."
  status_write failed "$1"
  sleep "$PAUSE"
  exit 0
}
REQUEST=""
WAITING=0
take_request() { # the file, whatever it is -> REQUEST, its text; the file is gone afterwards
  local from="$UPDATE_DIR/request/request.json" text=""
  if [ -e "$from" ] || [ -L "$from" ]; then # started by hand; the service has moved it already
    rm -rf "${TAKEN:?}"
    mv -T -- "$from" "$TAKEN"
  fi
  [ -e "$TAKEN" ] || [ -L "$TAKEN" ] || return 0
  WAITING=1
  # In this folder nobody can swap the file any more. It is read once: core may still have it open.
  if [ ! -L "$TAKEN" ] && [ -f "$TAKEN" ]; then
    text="$(head -c $((MAX_BYTES + 1)) -- "$TAKEN" | tr '\000' '\001'; printf .)"
    text="${text%.}"
    [ "${#text}" -gt "$MAX_BYTES" ] || REQUEST="$text"
  fi
  # Of a folder core made, this user may not be able to remove everything. It is refused all the same, and the
  # next start of the service removes the rest as root.
  rm -rf "${TAKEN:?}" 2>/dev/null || [ -d "$TAKEN" ]
}
REQUEST_ID=""; REQUEST_VERSION=""; REQUEST_TIME=""
read_request() { # REQUEST -> the three above; false unless it is an object with exactly these three strings
  local rest="$REQUEST" more=, field
  # Kept in variables: bash reads a quoted pattern as plain text.
  local open='^[[:space:]]*\{(.*)$' close='^[[:space:]]*\}[[:space:]]*$'
  local pair='^[[:space:]]*"(id|version|requestedAt)"[[:space:]]*:[[:space:]]*"([0-9A-Za-z.:-]{1,40})"[[:space:]]*(.*)$'
  [[ "$rest" =~ $open ]] || return 1
  rest="${BASH_REMATCH[1]}"
  while [ "$more" = , ]; do
    [[ "$rest" =~ $pair ]] || return 1
    field="${BASH_REMATCH[1]}"; rest="${BASH_REMATCH[3]}"
    case "$field" in
      id) [ -z "$REQUEST_ID" ] || return 1; REQUEST_ID="${BASH_REMATCH[2]}" ;;
      version) [ -z "$REQUEST_VERSION" ] || return 1; REQUEST_VERSION="${BASH_REMATCH[2]}" ;;
      requestedAt) [ -z "$REQUEST_TIME" ] || return 1; REQUEST_TIME="${BASH_REMATCH[2]}" ;;
    esac
    more="${rest:0:1}"
    [ "$more" != , ] || rest="${rest:1}"
  done
  [[ "$rest" =~ $close ]] || return 1
  [[ "$REQUEST_ID" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || return 1
  is_version "$REQUEST_VERSION" || return 1
  [[ "$REQUEST_TIME" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z$ ]]
}

# --- the update ---------------------------------------------------------------------------------------
CHILD=""
STOPPED=0
pass_on() { # a signal: upgrade.sh goes back, or finishes when going back would lose something
  STOPPED=1
  [ -z "$CHILD" ] || kill -TERM "$CHILD" 2>/dev/null || true
}
upgrade() { # ARGS...: runs upgrade.sh, keeps STEP and status.json up to date, sets CODE
  local n step
  CODE=0
  : >"$LOG"
  # In a session of its own: Ctrl-C in a terminal reaches it only through pass_on. It keeps the lock (file
  # 9) open, so while it works no other updater starts, even when this script is gone.
  setsid bash "$ROOT/deploy/upgrade.sh" "$@" >"$LOG" 2>&1 </dev/null &
  CHILD=$!
  [ "$STOPPED" != 1 ] || pass_on
  while kill -0 "$CHILD" 2>/dev/null; do
    sleep 1 || true
    n="$(sed -n 's/^==> step \([1-6]\)\/6: .*/\1/p' "$LOG" | tail -n 1)"
    case "$n" in 1) step=backup ;; 2|3) step=download ;; 4) step=migrate ;; 5) step=start ;; 6) step=check ;; *) step="$STEP" ;; esac
    if [ "$step" != "$STEP" ]; then STEP="$step"; status_write running; fi
  done
  wait "$CHILD" || CODE=$?
  CHILD=""
  cat "$LOG"
}
recover() { # an update was cut off: goes back when that loses nothing, else says what a person has to do
  say "an update was cut off in the middle."
  status_again
  [ -n "$TO" ] || TO="$(env_get NEW_VERSION "$DEPLOY_DIR/upgrade.state")"
  is_version "$TO" || TO=""
  STEP="${STEP:-backup}"
  status_write running
  upgrade --recover
  if [ -e "$DEPLOY_DIR/upgrade.state" ]; then
    say "a person is needed. Run deploy/upgrade.sh in $ROOT: it prints the commands, as above."
    status_write failed needs_person
  else
    status_write went_back interrupted
  fi
}

run() {
  local me age now found=0
  [ -f "$ENV_FILE" ] || { say "ZTR is not installed here. Run ./install.sh"; exit 1; }
  [ -f "$STATUS" ] || { say "the updater is not set up here. To update ZTR, run deploy/upgrade.sh"; exit 1; }
  me="$(owner_of "$ENV_FILE")"
  if [ "$(id -un)" != "$me" ] || { [ "$me" != root ] && [ -t 0 ]; }; then # only the service can take the request for another user than root
    say "start the updater like this: sudo systemctl start $(project)-updater.service"
    exit 1
  fi
  exec 9>>"$UPDATE_DIR/private/lock"
  if ! flock -n 9; then
    say "another update is running. This request is dropped."
    rm -rf "${TAKEN:?}"
    sleep "$PAUSE"
    exit 0
  fi
  trap pass_on INT TERM HUP
  find "$UPDATE_DIR/status" -maxdepth 1 -name '.status.*' -type f -delete
  take_request

  if [ -e "$DEPLOY_DIR/upgrade.state" ]; then
    if ! upgrade_running; then recover; exit 0; fi
    [ "$WAITING" = 1 ] || exit 0
    if read_request; then ID="$REQUEST_ID"; TO="$REQUEST_VERSION"; fi
    no busy "deploy/upgrade.sh is running already."
  fi
  if [ "$(status_get state)" = running ]; then # cut off just before or just after upgrade.sh worked
    status_again
    if [ -n "$TO" ] && [ "$(installed_version || true)" = "$TO" ]; then status_write "done"; else status_write failed interrupted; fi
  fi
  if [ "$WAITING" != 1 ]; then echo "No update was asked for."; exit 0; fi

  ID=""; TO=""; STEP=""
  FROM="$(installed_version)" || no refused "could not tell which version is installed."
  read_request || no bad_request "the request is not one of ZTR."
  now="$(date +%s)"
  age="$(date -u -d "$REQUEST_TIME" +%s 2>/dev/null)" || no bad_request "the request has no usable time."
  age=$((now - age))
  if [ "$age" -gt "$MAX_AGE" ]; then
    say "the request is older than 15 minutes, so it is ignored. Ask again in Settings."
    sleep "$PAUSE"
    exit 0
  fi
  [ "$age" -ge -60 ] || no bad_request "the request comes from the future."
  if [ "$REQUEST_VERSION" = "$FROM" ] && [ "$(status_get state)" = "done" ] && [ "$(status_get to)" = "$FROM" ]; then
    say "ZTR $FROM is installed already." # a second click; the answer to the first one stays
    sleep "$PAUSE"
    exit 0
  fi
  ID="$REQUEST_ID"; TO="$REQUEST_VERSION"
  newer "$TO" "$FROM" || no not_newer "$TO is not newer than the installed version $FROM."
  from_that_repository || no other_repository "this copy of ZTR does not come from the ProjectZTR of the account in ZTR_IMAGE_ADDRESS."
  ! changed_files || no changed_files "files of ZTR were changed in $ROOT."
  # Asks the repository itself: a tag that only this copy has does not count.
  GIT_TERMINAL_PROMPT=0 git -C "$ROOT" ls-remote --exit-code --tags origin "refs/tags/v$TO" >/dev/null || found=$?
  case "$found" in
    0) ;;
    2) no unknown_version "there is no release $TO." ;;
    *) no no_connection "the list of releases does not answer (git's message is above)." ;;
  esac
  if [ "$STOPPED" = 1 ]; then no interrupted "it was stopped."; fi

  say "updating ZTR from $FROM to $TO."
  STEP=backup
  status_write running
  set -- --to "$TO"
  # A ZTR whose images are built here keeps doing that, although there are images to download.
  is_version "$(env_get ZTR_VERSION "$ENV_FILE")" || set -- "$@" --build
  upgrade "$@"
  case "$CODE" in
    0) # it also ends with 0 when core says it has that version already
      if [ "$(installed_version || true)" = "$TO" ]; then status_write "done"; say "done."
      else no refused "ZTR reports another version than the one installed here."; fi ;;
    1|2) no refused "upgrade.sh did not start the update (the lines above say why)." ;;
    3) status_write went_back update_failed; say "the update failed, and ZTR $FROM runs again." ;;
    *) # 4, or it was killed
      if [ -e "$DEPLOY_DIR/upgrade.state" ] && [ "$CODE" != 4 ]; then recover
      else status_write failed needs_person; say "a person is needed. The lines above say what to do."; fi ;;
  esac
}

# --- setting it up ------------------------------------------------------------------------------------
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n "$@"; fi; }
unit_is_ours() { grep -qxF "WorkingDirectory=$ROOT" "$UNIT_DIR/$1.service" 2>/dev/null; }
cannot() { # prints why the updater cannot be set up here; false when it can
  local owner name docker_mode
  name="$(project)"
  case "$(systemctl is-system-running 2>/dev/null || true)" in
    running|degraded|starting|initializing|maintenance) ;;
    *) echo "this computer has no systemd"; return 0 ;;
  esac
  [ "$(cd "$DEPLOY_DIR" 2>/dev/null && pwd -P)" = "$(cd "$ROOT/deploy" && pwd -P)" ] || { echo "the settings are kept outside $ROOT/deploy"; return 0; }
  [[ "$ROOT" =~ ^/[A-Za-z0-9/._+-]+$ ]] || { echo "the path $ROOT has a space or another special character"; return 0; }
  [[ "$name" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { echo "the project name in deploy/.env is not a valid one"; return 0; }
  [ -z "$SHELL_PROJECT" ] || [ "$SHELL_PROJECT" = "$name" ] || { echo "the project name comes from the shell and not from deploy/.env"; return 0; }
  owner="$(id -un)"
  [ ! -e "$ENV_FILE" ] || owner="$(owner_of "$ENV_FILE")"
  [[ "$owner" =~ ^[A-Za-z_][A-Za-z0-9_.-]*$ ]] || { echo "the user $owner cannot run a service"; return 0; }
  # git refuses to work in another user's folder, and a service of root must not run files others can change.
  [ "$(owner_of "$ROOT")" = "$owner" ] && [ "$(owner_of "$ROOT/deploy")" = "$owner" ] \
    || { echo "the folder $ROOT belongs to another user than $owner, who installed ZTR (sudo chown -R $owner $ROOT changes that)"; return 0; }
  [ -e "$ROOT/.git" ] && command -v git >/dev/null 2>&1 || { echo "$ROOT is not a git clone"; return 0; }
  account >/dev/null || { echo "no releases are published yet (ZTR_IMAGE_ADDRESS is empty, or not on ghcr.io)"; return 0; }
  from_that_repository || { echo "this copy does not come from the ProjectZTR of the account in ZTR_IMAGE_ADDRESS"; return 0; }
  ! changed_files || { echo "files of ZTR were changed in $ROOT"; return 0; }
  command -v flock >/dev/null 2>&1 && command -v setsid >/dev/null 2>&1 || { echo "the programs flock and setsid (util-linux) are missing"; return 0; }
  docker_mode="$(docker info --format '{{.SecurityOptions}}' 2>/dev/null || true)"
  case "$docker_mode" in *name=rootless*|*name=userns*) echo "Docker gives containers other user numbers here (rootless or userns-remap)"; return 0 ;; esac
  [ ! -e "$UNIT_DIR/$name-updater.service" ] || unit_is_ours "$name-updater" || { echo "another folder has a ZTR with the project name $name and its own updater"; return 0; }
  as_root true 2>/dev/null || { echo "setting up a service needs root (sudo $ROOT/deploy/updater.sh --install)"; return 0; }
  return 1
}
fill_in() { # path|service -> the unit; every value was checked in cannot()
  sed -e "s|@ROOT@|$ROOT|g" -e "s|@USER@|$(owner_of "$ENV_FILE")|g" -e "s|@PROJECT@|$(project)|g" -e "s|@NAME@|$(project)-updater|g" "$ROOT/deploy/updater/updater.$1"
}
install_updater() {
  local why name owner
  [ -f "$ENV_FILE" ] || { say "ZTR is not installed here. Run ./install.sh"; exit 1; }
  if why="$(cannot)"; then say "the updater cannot be set up: $why. To update ZTR, run deploy/upgrade.sh"; exit 1; fi
  if [ "$(id -u)" != 0 ]; then as_root env ZTR_UNIT_DIR="$UNIT_DIR" bash "$ROOT/deploy/updater.sh" --install; exit; fi
  name="$(project)-updater"; owner="$(owner_of "$ENV_FILE")"
  if [ "$owner" != root ] && ! runuser -u "$owner" -- docker version >/dev/null 2>&1; then
    say "the updater cannot be set up: the user $owner may not use Docker."; exit 1
  fi
  mkdir -p "$UPDATE_DIR/request" "$UPDATE_DIR/status" "$UPDATE_DIR/private"
  chown -h "$owner" "$UPDATE_DIR" "$UPDATE_DIR/status" "$UPDATE_DIR/private"
  chmod 0755 "$UPDATE_DIR" "$UPDATE_DIR/status"
  chmod 0700 "$UPDATE_DIR/private"
  if ! unit_is_ours "$name"; then find "$UPDATE_DIR/request" -mindepth 1 -delete; fi # nothing from before may start an update
  chown -h "$CORE_USER:$CORE_USER" "$UPDATE_DIR/request"
  chmod 0700 "$UPDATE_DIR/request"
  if ! { fill_in service >"$UNIT_DIR/$name.service" && fill_in path >"$UNIT_DIR/$name.path" \
    && chmod 0644 "$UNIT_DIR/$name.service" "$UNIT_DIR/$name.path" \
    && systemctl daemon-reload && systemctl enable "$name.service" && systemctl enable --now "$name.path"; }; then
    say "systemd did not accept the updater (the lines above say why)."
    remove_updater
    exit 1
  fi
  # Last, because this file is what makes Settings offer the button.
  [ -f "$STATUS" ] || { status_write idle; chown -h "$owner" "$STATUS"; }
  echo "The updater is set up ($name.path and $name.service in $UNIT_DIR). Settings can install updates now."
}
remove_updater() { # the empty folders stay, because the core container has them mounted
  local name ours=0
  name="$(project)-updater"
  if unit_is_ours "$name"; then ours=1; fi
  if [ "$ours" = 0 ] && [ ! -e "$STATUS" ] && [ ! -d "$UPDATE_DIR/private" ]; then
    echo "The updater is not set up here."
    return 0
  fi
  if [ "$(id -u)" != 0 ]; then
    as_root true 2>/dev/null || { say "removing the updater needs root. Run: sudo $ROOT/deploy/updater.sh --remove"; exit 1; }
    as_root env ZTR_UNIT_DIR="$UNIT_DIR" bash "$ROOT/deploy/updater.sh" --remove
    return
  fi
  rm -f "${STATUS:?}"
  if [ "$ours" = 1 ]; then
    systemctl disable --now "$name.path" "$name.service" || { say "systemd could not stop the updater (the lines above say why)."; exit 1; }
    rm -f "${UNIT_DIR:?}/${name:?}.path" "${UNIT_DIR:?}/${name:?}.service"
    systemctl daemon-reload || true
  fi
  if [ -d "$UPDATE_DIR/request" ]; then
    chown -h "$(owner_of "$ROOT/deploy")" "$UPDATE_DIR/request"
    chmod 0755 "$UPDATE_DIR/request"
    find "$UPDATE_DIR/request" -mindepth 1 -delete
  fi
  if [ -d "$UPDATE_DIR/private" ]; then find "$UPDATE_DIR/private" -delete; fi
  echo "The updater is removed. To update ZTR, run deploy/upgrade.sh"
}

# All of it is read before anything runs: an update replaces this very file.
main() {
  local why
  [ $# -le 1 ] || { say "one option at a time (see --help)"; exit 2; }
  case "${1:---run}" in
    --run) run ;;
    --install) install_updater ;;
    --remove) remove_updater ;;
    --check) if why="$(cannot)"; then echo "$why"; exit 1; fi ;;
    -h|--help) usage ;;
    *) say "unknown option $1 (see --help)"; exit 2 ;;
  esac
  exit 0
}
main "$@"
