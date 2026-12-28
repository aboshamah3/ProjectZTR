#!/usr/bin/env bash
# Installs ZTR on this machine (postgres, core and web behind Caddy, one address). Run it again at any
# time: it continues where it stopped, updates, and never replaces the passwords it made.
#
#   ./install.sh                                   # asks a few questions, installs, starts ./ztr setup
#   ./install.sh --yes --address ztr.example.com   # asks nothing (also when there is no terminal)
#   ./install.sh --yes --json --address A          # the same, for programs: one JSON object on stdout
#   ./install.sh --dry-run [...]                   # prints every step, changes nothing
#
# --address A is one of
#   ztr.example.com          a domain that points to this server
#   203.0.113.5.sslip.io     a server without a domain: its IP address, then .sslip.io (gets a real
#                            certificate)
#   http://localhost:8080    this computer only (bound to 127.0.0.1); `localhost` means the same
#
# Other options:
#   --behind-proxy             an existing reverse proxy terminates TLS for the address: Caddy listens on
#                              :8088, for a proxy in Docker as ztr-caddy on the network <project>_app and
#                              for a proxy on this host as 127.0.0.1:8088 (see deploy/edge-caddy.snippet;
#                              ZTR_PROXY_PORT chooses another port on the host); the mode is kept in
#                              deploy/.env (COMPOSE_FILE)
#   --http-port N, --https-port N
#                              other host ports (a domain needs 80 or 443)
#   --build                    builds the images on this machine instead of downloading them (also the
#                              update of an install that runs its own build). A copy without a fixed list of
#                              modules (registry/pinned/) has no images to download and always builds
#   --no-updater, --updater    the updater installs an update when the owner asks for it in Settings: two
#                              systemd units on this server (deploy/updater.sh). A first install sets it up
#                              where that works, unless --no-updater; a later run only with --updater
#   --migrate-env-only [--env-file F]
#                              only the checks and the legacy env-key rename
#   --env-only                 only fills in what deploy/.env lacks (deploy/upgrade.sh uses this)
#
# Questions are asked only in a terminal, and never with --yes, --json or the three owner options below.
# Without questions a first install needs --address.
#
# Exit codes:
#   0    ready, or it already has an owner (or the dry run is done)
#   1    a check stopped it, or you answered no: nothing was changed
#   2    wrong options, no address, or an address that cannot work: nothing was changed
#   3    a step failed after the work began: fix what the last lines say and run it again
#   130  stopped with Ctrl-C (or by a signal): run it again to continue
#
# --json prints exactly one object on stdout, also when it fails; everything else goes to stderr:
#   {"status":"ready","url":"https://...","mcpUrl":"https://.../mcp","setupUrl":"https://...","next":"..."}
#   status    ready     running and waiting for its owner: setupUrl is the link that makes one (works once)
#             claimed   running and it has an owner; setupUrl is null
#             refused   exit 1 or 2    failed    exit 3    stopped    exit 130    dry-run    nothing done
#   next      what to do now, one or two plain sentences; url and mcpUrl are null while no address is known
#
# For automation, the owner can be made without the setup link:
#   --owner-email E --owner-password P --workspace W
#                              claims the instance, writes deploy/operator-key (0600), prints its path
# Options may also come from the environment:
#   ZTR_OWNER_EMAIL, ZTR_OWNER_PASSWORD, ZTR_WORKSPACE, ZTR_SITE_ADDRESS, ZTR_BASE_URL,
#   ZTR_BEHIND_PROXY=1, ZTR_PROXY_PORT, ZTR_HEALTH_TIMEOUT (seconds, default 300), ZTR_DEPLOY_DIR (default ./deploy).
# --site-address and --base-url are the older names of --address and keep working.
#
# The address, ports, memory, disk and processor are checked before anything is changed.
# deploy/.env is created once (mode 0600) from deploy/.env.template with generated secrets and is never
# overwritten: later runs fill in missing or empty keys, and a new --address or port changes the address
# keys (deploy/address.sh does only that).
# The images are downloaded from ZTR_IMAGE_ADDRESS (deploy/.env.template), in the version of this copy
# of the code (kept as ZTR_VERSION). While that address is empty, or this copy has no fixed list of modules
# (registry/pinned/), they are built here, with all modules inside; the repository of the modules is cloned
# into tools/ when it is not there. Keys still named with the legacy prefix are renamed to ZTR_* in place
# first (values untouched, never printed).
# Keep this file and deploy/lib/ask.sh working with bash 3.2 and the tools of macOS.
set -euo pipefail

usage() {
  sed -n '2,/^set /{/^set /!p;}' "$0" | sed 's/^# \{0,1\}//'
}

DRY_RUN=0
YES=0
JSON=0
MIGRATE_ONLY=0
ENV_ONLY=0
ENV_FILE_ARG=""
OWNER_EMAIL="${ZTR_OWNER_EMAIL:-}"
OWNER_PASSWORD="${ZTR_OWNER_PASSWORD:-}"
WORKSPACE="${ZTR_WORKSPACE:-}"
SITE_ADDRESS="${ZTR_SITE_ADDRESS:-}"
BASE_URL="${ZTR_BASE_URL:-}"
ADDRESS="" # --address; wins over the two above
HTTP_PORT=""
HTTPS_PORT=""
HEALTH_TIMEOUT="${ZTR_HEALTH_TIMEOUT:-300}"
BEHIND_PROXY=0
[ "${ZTR_BEHIND_PROXY:-}" = 1 ] && BEHIND_PROXY=1
PROXY_PORT="${ZTR_PROXY_PORT:-}"
BUILD=0
UPDATER="" # 1 with --updater, 0 with --no-updater
PROJECT_DEFAULT=ztr-stack
MIN_MEMORY_MB=1700      # the containers may use 1600 MB together; a "2 GB" server reports about 1900
MIN_BUILD_MEMORY_MB=2800 # building the images takes 2500 MB (measured), and the system needs some too
BUILD_MEMORY_MB=3500    # below this, building the images can take very long
MIN_DISK_MB=3000        # a first install: downloaded images and an empty database (measured: 2400 MB), and room for data
MIN_DISK_AGAIN_MB=1800  # a later run: newer images (measured: 1630 MB, when they share nothing with the old ones)
MIN_BUILD_DISK_MB=7000  # the same two when the images are built here, with their build files
MIN_BUILD_DISK_AGAIN_MB=2000
PROXY_SITE_ADDRESS="http://:8088" # behind-proxy: the compose Caddy's plain-HTTP listener
PROXY_COMPOSE_FILE="docker-compose.yml:docker-compose.behind-proxy.yml" # relative to deploy/

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# --json holds for every way this can end, a wrong option included, so it is looked for first. From here
# file 3 is the caller's stdout; with --json everything but the one object goes to stderr.
exec 3>&1
for arg in "$@"; do [ "$arg" != --json ] || JSON=1; done
[ "$JSON" != 1 ] || exec 1>&2

# --- how it ends ------------------------------------------------------------------------------------
WORKING=0     # 1 once something may have been changed
ENDED=0       # 1 when this script chose the exit code itself
STATUS=""     # ready, claimed or dry-run; a run that ends early gets its status from the exit code
MESSAGE=""    # the problem lines, for `next`
WARNINGS=""   # what may go wrong later, for `next` too
NEXT=""
RESULT_URL="" # the address, once it is known to be usable
SETUP_URL=""
NEW_ENV=""    # the unfinished deploy/.env of a first install
STEP_NAME=""
note() { MESSAGE="$MESSAGE${MESSAGE:+ }$*"; echo "install.sh: $*" >&2; }
wrong() { note "$*"; ENDED=1; exit 2; }                                            # the options cannot work
die() { note "$*"; ENDED=1; if [ "$WORKING" = 1 ]; then exit 3; else exit 1; fi; } # a check or a step failed
json_string() { # TEXT -> a JSON string, or null when empty
  [ -n "$1" ] || { printf null; return 0; }
  printf '"%s"' "$(printf '%s' "$1" | tr '\000-\037' ' ' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
}
finish() { # the EXIT trap: fixed exit codes and the one JSON object
  local code="$1"
  trap - EXIT INT TERM HUP
  set +e
  [ -z "$NEW_ENV" ] || rm -f "$NEW_ENV" "$NEW_ENV".* # env_set's own unfinished copy too
  if [ "$code" != 0 ] && [ "$ENDED" != 1 ]; then # a command failed by itself; its own message is above
    if [ "$WORKING" = 1 ]; then
      code=3
      note "this step failed: $STEP_NAME. The lines above say why. Fix that and run ./install.sh again: it continues where it stopped."
    else
      code=1
      note "an unexpected error stopped the checks. Nothing was changed."
    fi
  fi
  if [ "$JSON" = 1 ]; then
    case "$code" in
      0) ;;
      3) STATUS=failed ;;
      130) STATUS=stopped ;;
      *) STATUS=refused ;;
    esac
    if [ "$code" != 0 ]; then NEXT="$MESSAGE"; SETUP_URL=""; fi
    if [ "$STATUS" = dry-run ] || [ "$STATUS" = failed ]; then NEXT="$NEXT$WARNINGS"; fi
    printf '{"status":%s,"url":%s,"mcpUrl":%s,"setupUrl":%s,"next":%s}\n' "$(json_string "$STATUS")" \
      "$(json_string "$RESULT_URL")" "$(json_string "${RESULT_URL:+$RESULT_URL/mcp}")" "$(json_string "$SETUP_URL")" "$(json_string "$NEXT")" >&3
  fi
  exit "$code"
}
stopped() { # Ctrl-C or a signal
  echo >&2
  if [ "$WORKING" = 1 ]; then note "stopped. Run ./install.sh again: it continues where it stopped."
  else note "stopped. Nothing was changed."; fi
  ENDED=1
  exit 130
}
trap 'finish $?' EXIT
trap stopped INT TERM HUP

need_arg() { [ $# -ge 2 ] && [ -n "$2" ] || wrong "$1 needs a value"; }
while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) YES=1; shift ;;
    --json) shift ;; # found above
    --dry-run) DRY_RUN=1; shift ;;
    --behind-proxy) BEHIND_PROXY=1; shift ;;
    --migrate-env-only) MIGRATE_ONLY=1; shift ;;
    --env-only) ENV_ONLY=1; shift ;;
    --build) BUILD=1; shift ;;
    --updater) UPDATER=1; shift ;;
    --no-updater) UPDATER=0; shift ;;
    --env-file) need_arg "$@"; ENV_FILE_ARG="$2"; shift 2 ;;
    --env-file=*) ENV_FILE_ARG="${1#*=}"; shift ;;
    --owner-email) need_arg "$@"; OWNER_EMAIL="$2"; shift 2 ;;
    --owner-email=*) OWNER_EMAIL="${1#*=}"; shift ;;
    --owner-password) need_arg "$@"; OWNER_PASSWORD="$2"; shift 2 ;;
    --owner-password=*) OWNER_PASSWORD="${1#*=}"; shift ;;
    --workspace) need_arg "$@"; WORKSPACE="$2"; shift 2 ;;
    --workspace=*) WORKSPACE="${1#*=}"; shift ;;
    --address) need_arg "$@"; ADDRESS="$2"; shift 2 ;;
    --address=*) need_arg --address "${1#*=}"; ADDRESS="${1#*=}"; shift ;;
    --http-port) need_arg "$@"; HTTP_PORT="$2"; shift 2 ;;
    --http-port=*) need_arg --http-port "${1#*=}"; HTTP_PORT="${1#*=}"; shift ;;
    --https-port) need_arg "$@"; HTTPS_PORT="$2"; shift 2 ;;
    --https-port=*) need_arg --https-port "${1#*=}"; HTTPS_PORT="${1#*=}"; shift ;;
    --site-address) need_arg "$@"; SITE_ADDRESS="$2"; shift 2 ;;
    --site-address=*) SITE_ADDRESS="${1#*=}"; shift ;;
    --base-url) need_arg "$@"; BASE_URL="$2"; shift 2 ;;
    --base-url=*) BASE_URL="${1#*=}"; shift ;;
    -h|--help) JSON=0; usage >&3; exit 0 ;;
    *) wrong "unknown option $1 (see --help)" ;;
  esac
done

AGENT=0
if [ -n "$OWNER_EMAIL$OWNER_PASSWORD$WORKSPACE" ]; then
  if [ -z "$OWNER_EMAIL" ] || [ -z "$OWNER_PASSWORD" ] || [ -z "$WORKSPACE" ]; then
    wrong "the agent path needs all of --owner-email, --owner-password and --workspace"
  fi
  AGENT=1
fi
[ "$JSON$MIGRATE_ONLY" != 11 ] || wrong "--json does not go with --migrate-env-only"
[ "$JSON$ENV_ONLY" != 11 ] || wrong "--json does not go with --env-only"
# Questions need a person: a terminal to type in and one to read (they are written to stderr).
ASK=0
if [ "$YES$JSON$AGENT$MIGRATE_ONLY$ENV_ONLY" = 00000 ] && [ -t 0 ] && [ -t 2 ]; then ASK=1; fi

DEPLOY_DIR="${ZTR_DEPLOY_DIR:-$ROOT/deploy}"
COMPOSE_FILE="$ROOT/deploy/docker-compose.yml"
PROXY_OVERRIDE="$ROOT/deploy/docker-compose.behind-proxy.yml"
TEMPLATE="$DEPLOY_DIR/.env.template"
[ -f "$TEMPLATE" ] || TEMPLATE="$ROOT/deploy/.env.template"
ENV_FILE="${ENV_FILE_ARG:-$DEPLOY_DIR/.env}"
KEY_FILE="$DEPLOY_DIR/operator-key"
LEGACY_ENV_PREFIX=GTM_ # legacy env-key prefix, renamed to ZTR_ by migrate_env
# shellcheck source=deploy/address.sh
. "$ROOT/deploy/address.sh" # env_get, env_set and the addr_* functions
# shellcheck source=deploy/lib/stack.sh
. "$ROOT/deploy/lib/stack.sh" # compose, probe, free_mb
# shellcheck source=deploy/lib/ask.sh
. "$ROOT/deploy/lib/ask.sh" # ask_address, ask_start
SECRET_KEYS="ZTR_SECRET_KEY BETTER_AUTH_SECRET ZTR_PG_OWNER_PASSWORD ZTR_PG_APP_PASSWORD"

# A deploy/.env written in behind-proxy mode keeps that mode on re-runs without the flag.
if [ -f "$ENV_FILE" ]; then
  case "$(awk 'index($0, "COMPOSE_FILE=") == 1 { v = substr($0, 14) } END { print v }' "$ENV_FILE")" in
    *docker-compose.behind-proxy.yml*) BEHIND_PROXY=1 ;;
  esac
fi

if [ "$BEHIND_PROXY" = 1 ]; then
  COMPOSE_FILE_ARGS=(-f "$COMPOSE_FILE" -f "$PROXY_OVERRIDE")
else
  COMPOSE_FILE_ARGS=(-f "$COMPOSE_FILE")
fi

[ "$BEHIND_PROXY" = 1 ] || { HTTP_PORT="${HTTP_PORT:-${ZTR_HTTP_PORT:-}}"; HTTPS_PORT="${HTTPS_PORT:-${ZTR_HTTPS_PORT:-}}"; }
# From here deploy/.env has the only copy: Docker Compose would prefer a value from this shell.
unset ZTR_SITE_ADDRESS ZTR_BASE_URL ZTR_WEB_ORIGIN ZTR_HTTP_PORT ZTR_HTTPS_PORT ZTR_BIND_ADDRESS ZTR_PROXY_PORT ZTR_IMAGE_ADDRESS ZTR_VERSION ZTR_CORE_MEMORY_MB

# Where the images come from: deploy/.env, else the template (which fills it into deploy/.env below).
# Empty means nothing is published yet, so they are built here. The same goes for a copy without the fixed list
# of modules: every release has one, so for this copy nothing was published.
IMAGE_ADDRESS=""
[ ! -f "$ENV_FILE" ] || IMAGE_ADDRESS="$(env_get ZTR_IMAGE_ADDRESS "$ENV_FILE")"
TEMPLATE_IMAGE_ADDRESS=""
[ ! -f "$TEMPLATE" ] || TEMPLATE_IMAGE_ADDRESS="$(env_get ZTR_IMAGE_ADDRESS "$TEMPLATE")"
IMAGE_ADDRESS="${IMAGE_ADDRESS:-$TEMPLATE_IMAGE_ADDRESS}"
RELEASED=0
[ ! -f "$ROOT/registry/pinned/index.json" ] || RELEASED=1
DOWNLOAD=0
[ "$BUILD" = 1 ] || [ -z "$IMAGE_ADDRESS" ] || [ "$RELEASED" = 0 ] || DOWNLOAD=1
# Without that list the image can only be built with the modules inside, from tools/.
has_tools() { local f; for f in "$ROOT"/tools/*/tool.json; do [ ! -f "$f" ] || return 0; done; return 1; }
TOOLS_FROM="" # the repository to clone into tools/, when they are missing
if [ "$RELEASED$MIGRATE_ONLY$ENV_ONLY" = 000 ]; then
  [ -n "${ZTR_TOOLS:-}" ] || [ ! -f "$ENV_FILE" ] || ZTR_TOOLS="$(env_get ZTR_TOOLS "$ENV_FILE")"
  export ZTR_TOOLS="${ZTR_TOOLS:-bundled}"
  if [ "$ZTR_TOOLS" = bundled ] && [ -f "$TEMPLATE" ] && ! has_tools; then
    TOOLS_FROM="$(env_get ZTR_TOOLS_ADDRESS "$TEMPLATE" | sed -e "s|{account}|${TEMPLATE_IMAGE_ADDRESS##*/}|" -e 's|/releases/download$||')"
  fi
fi

# The address: one public origin. --address, else --base-url, else --site-address; when none is given,
# the one in deploy/.env, else the template's. deploy/address.sh has the rules. An address that cannot
# work stops here, before any step.
bad_address() { wrong "$*"; }
CURRENT_URL=""   # the address this install has now
ADDRESS_CHECKED="" # an address the questions have looked up already
ADDRESS_GIVEN=0  # the caller named one
PLANNED=0        # ADDR_* hold the settings to write
ADDRESS_CHANGES=0
plan_address() {
  local want="" keep_http="" keep_https="" k
  CURRENT_URL="$(addr_current ZTR_BASE_URL "$ENV_FILE")"; CURRENT_URL="${CURRENT_URL%/}"
  if [ -n "$ADDRESS" ]; then
    want="$(addr_expand "$ADDRESS" "$HTTP_PORT")"
  else
    # The compose Caddy's own listener is no public name (a shell that sourced deploy/.env has it).
    [ "$SITE_ADDRESS" != "$PROXY_SITE_ADDRESS" ] || SITE_ADDRESS=""
    [ "$BASE_URL" != "$PROXY_SITE_ADDRESS" ] || BASE_URL=""
    SITE_ADDRESS="${SITE_ADDRESS%%,*}" # it may be a list whose first name is the address
    want="${BASE_URL:-$SITE_ADDRESS}"
    if [ -n "$BASE_URL" ] && [ -n "$SITE_ADDRESS" ] && addr_split "$SITE_ADDRESS"; then
      k="$ADDR_HOST"
      if addr_split "$BASE_URL" && [ "$ADDR_HOST" != "$k" ]; then
        bad_address "the site address ($SITE_ADDRESS) and the base URL ($BASE_URL) name two different addresses. Give one: --address <address>"
      fi
    fi
  fi
  if [ -n "$want" ]; then
    ADDRESS_GIVEN=1
  else
    if [ -f "$ENV_FILE" ] && [ -z "$HTTP_PORT$HTTPS_PORT" ]; then
      for k in ZTR_SITE_ADDRESS ZTR_BASE_URL ZTR_WEB_ORIGIN; do
        [ -n "$(addr_current "$k" "$ENV_FILE")" ] || want=missing
      done
      if [ -z "$want" ]; then # nothing to change; only refuse what core would refuse later
        case "$CURRENT_URL" in http://*)
          addr_plan "$CURRENT_URL" 0 "" "" || bad_address "$ENV_FILE: $ADDR_ERROR Run this again with --address <address>." ;;
        esac
        if [ "$BEHIND_PROXY" = 1 ]; then
          addr_plan "$CURRENT_URL" 1 "" "" || bad_address "$ADDR_ERROR"
        fi
        return 0
      fi
    fi
    want="$(addr_url_for_ports "${CURRENT_URL:-$(env_get ZTR_BASE_URL "$TEMPLATE")}" "$HTTP_PORT" "$HTTPS_PORT")"
  fi
  if [ -f "$ENV_FILE" ]; then
    # Only an http address on this computer has ports of its own; every other address keeps the ones in use.
    if ! addr_url_is_local_http "$CURRENT_URL"; then
      keep_http="$(addr_current ZTR_HTTP_PORT "$ENV_FILE")"; keep_https="$(addr_current ZTR_HTTPS_PORT "$ENV_FILE")"
    elif [ "$ADDRESS_GIVEN" = 0 ] && [ -z "$HTTPS_PORT" ]; then
      HTTPS_PORT="$(addr_current ZTR_HTTPS_PORT "$ENV_FILE")"
    fi
  fi
  addr_plan "$want" "$BEHIND_PROXY" "$HTTP_PORT" "$HTTPS_PORT" "$keep_http" "$keep_https" || bad_address "$ADDR_ERROR"
  PLANNED=1
  if [ -n "$CURRENT_URL" ] && [ "$CURRENT_URL" != "$ADDR_URL" ]; then ADDRESS_CHANGES=1; fi
}
address_known() { # an option names the address, or an earlier run saved it
  [ -n "$ADDRESS" ] && return 0
  [ -n "$SITE_ADDRESS" ] && [ "$SITE_ADDRESS" != "$PROXY_SITE_ADDRESS" ] && return 0
  [ -n "$BASE_URL" ] && [ "$BASE_URL" != "$PROXY_SITE_ADDRESS" ] && return 0
  [ -n "$(addr_current ZTR_BASE_URL "$ENV_FILE")" ]
}

STEP=0
TOTAL=9
[ "$MIGRATE_ONLY$ENV_ONLY" = 00 ] || TOTAL=2
step() {
  STEP=$((STEP + 1)); STEP_NAME="$*"
  if [ "$DRY_RUN" = 1 ]; then echo "==> [dry-run] step $STEP/$TOTAL: $*"; else echo "==> step $STEP/$TOTAL: $*"; fi
}
info() { echo "    $*"; }
warn() { WARNINGS="$WARNINGS Warning: $*"; info "warning: $*"; }

# Runs (or, in dry-run, prints) a compose command. The printed form never carries secrets.
run_compose() {
  if [ "$DRY_RUN" = 1 ]; then info "would run: docker compose ${COMPOSE_FILE_ARGS[*]} --env-file $ENV_FILE $*"; else compose "$@"; fi
}
# Sets a non-secret mode key (prints it); a no-op when it already has that value.
set_mode_key() { # KEY VALUE FILE
  [ "$(env_get "$1" "$3")" = "$2" ] && return 0
  if [ "$DRY_RUN" = 1 ]; then info "would set $1=$2 (behind-proxy mode)"; else env_set "$1" "$2" "$3"; info "set $1=$2 (behind-proxy mode)"; fi
}

rand_b64_32() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -base64 32; else head -c 32 /dev/urandom | base64; fi
}
rand_hex() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex 24; else head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; fi
}
gen_value() {
  case "$1" in
    ZTR_SECRET_KEY) rand_b64_32 ;;
    *) rand_hex ;;
  esac
}
add_secret() { # KEY FILE: a new generated value; never an empty one
  local v
  v="$(gen_value "$1")" || v=""
  [ -n "$v" ] || die "could not make a random value for $1 (is openssl working?). Fix that and run ./install.sh again."
  env_set "$1" "$v" "$2"
}
legacy_key() { echo "$LEGACY_ENV_PREFIX${1#ZTR_}"; } # ZTR_X -> its legacy name
env_has() { # KEY FILE: KEY has a value (in dry-run, also counts its legacy name, renamed first)
  [ -n "$(env_get "$1" "$2")" ] && return 0
  case "$1" in ZTR_*) [ "$DRY_RUN" = 1 ] && [ -n "$(env_get "$(legacy_key "$1")" "$2")" ] ;; *) return 1 ;; esac
}
migrate_env() { # FILE: renames legacy-prefixed keys to ZTR_* in place; values are never read out
  local file="$1" keys k new tmp n=0
  if [ ! -f "$file" ]; then info "no $file: no env keys to migrate"; return 0; fi
  keys="$(awk -v p="$LEGACY_ENV_PREFIX" 'index($0, p) == 1 { k = substr($0, 1, index($0, "=") - 1); if (k ~ /^[A-Za-z0-9_]+$/) print k }' "$file")"
  for k in $keys; do
    new="ZTR_${k#"$LEGACY_ENV_PREFIX"}"
    if awk -v k="$new" 'index($0, k "=") == 1 { f = 1 } END { exit !f }' "$file"; then
      info "keep $k: $new is already set (remove $k by hand)"
      continue
    fi
    n=$((n + 1))
    if [ "$DRY_RUN" = 1 ]; then info "would rename $k -> $new"; continue; fi
    tmp="$(mktemp "$file.XXXXXX")"
    chmod 0600 "$tmp"
    awk -v o="$k" -v n="$new" 'index($0, o "=") == 1 { print n substr($0, length(o) + 1); next } { print }' "$file" >"$tmp"
    mv "$tmp" "$file"
    chmod 0600 "$file"
    info "rename $k -> $new"
  done
  [ "$n" -gt 0 ] || info "no legacy env keys in $file"
}

# --- 1. prerequisites ---------------------------------------------------------------------------
# Every problem is one line that says what to do; all of them are shown before the run stops.
PROBLEMS=0
MACHINE_CHECKED=0
problem() {
  PROBLEMS=$((PROBLEMS + 1))
  if [ "$DRY_RUN" = 1 ]; then WARNINGS="$WARNINGS Would stop: $*"; info "would stop: $*"; else note "$*"; fi
}
check_programs() {
  command -v curl >/dev/null 2>&1 || problem "curl is missing. Install it with your package manager (for example: sudo apt install curl)."
  if [ -n "$TOOLS_FROM" ]; then
    command -v git >/dev/null 2>&1 || problem "git is missing. Install it with your package manager (for example: sudo apt install git)."
    [ -z "$(ls -A "$ROOT/tools" 2>/dev/null)" ] || problem "the folder $ROOT/tools is there, but no modules are in it. Move it away and run this again: ZTR then gets them by itself."
  fi
  if ! command -v docker >/dev/null 2>&1; then
    problem "Docker is missing. Install it (https://docs.docker.com/engine/install/) and run this again."
    return 0
  fi
  docker version >/dev/null 2>&1 || problem "Docker is installed but does not answer. Start it (sudo systemctl start docker, or open Docker Desktop), or run this as a user who may use Docker."
  docker compose version >/dev/null 2>&1 || problem "Docker Compose v2 is missing ('docker compose' does not work). Install it: https://docs.docker.com/compose/install/"
}
check_machine() { # memory, processor and disk as Docker sees them (on macOS and Windows it has its own share)
  local facts mem arch dir free need="$MIN_BUILD_DISK_MB" again="$MIN_BUILD_DISK_AGAIN_MB"
  [ "$DOWNLOAD" != 1 ] || { need="$MIN_DISK_MB"; again="$MIN_DISK_AGAIN_MB"; }
  facts="$(docker info --format '{{.MemTotal}}|{{.Architecture}}|{{.DockerRootDir}}' 2>/dev/null || true)"
  mem="${facts%%|*}"; facts="${facts#*|}"; arch="${facts%%|*}"; dir="${facts#*|}"
  [ -n "$arch" ] || arch="$(uname -m 2>/dev/null || true)"
  case "$arch" in
    ''|x86_64|amd64|aarch64|arm64) ;;
    *) problem "this processor ($arch) is not supported. Use a 64-bit Intel, AMD or ARM machine (x86_64 or arm64)." ;;
  esac
  case "$mem" in ''|*[!0-9]*) mem="" ;; *) mem=$((mem / 1048576)) ;; esac
  if [ -n "$mem" ] && [ "$mem" -gt 0 ]; then
    if [ "$DOWNLOAD" != 1 ] && [ "$mem" -lt "$MIN_BUILD_MEMORY_MB" ]; then
      if [ "$BUILD$RELEASED" = 11 ] && [ -n "$IMAGE_ADDRESS" ]; then
        problem "building ZTR needs a machine with 4 GB of memory, and Docker has only $mem MB here. Run this again without --build: ZTR is then downloaded, and 2 GB is enough."
      else
        problem "ZTR has to be built on this machine, which needs 4 GB of memory, and Docker has only $mem MB here. Use a machine with 4 GB or more and run this again. Many hosting companies can give a server more memory in their panel; in Docker Desktop it is under Settings, Resources."
      fi
    elif [ "$mem" -lt "$MIN_MEMORY_MB" ]; then
      problem "Docker has $mem MB of memory and ZTR needs $MIN_MEMORY_MB MB. Use a machine with 2 GB or more (in Docker Desktop: Settings, Resources)."
    elif [ "$DOWNLOAD" != 1 ] && [ "$mem" -lt "$BUILD_MEMORY_MB" ]; then
      warn "Docker has $mem MB of memory. ZTR runs with that, but building the images can take very long; 4 GB is comfortable."
    fi
  fi
  # The database is made after the images, so where it exists an earlier run had room for them.
  if [ -e "$ENV_FILE" ] && docker volume inspect "${PROJECT}_pg-data" >/dev/null 2>&1; then need="$again"; fi
  [ -n "$dir" ] && [ -d "$dir" ] || dir="$ROOT" # Docker Desktop keeps its files inside its own machine
  free="$(free_mb "$dir")"
  if [ -n "$free" ] && [ "$free" -lt "$need" ]; then
    problem "only $free MB of disk space is free in $dir and ZTR needs $need MB. Free some space (docker system df shows what Docker uses) or use a larger disk."
  fi
}
check_old_data() { # new passwords would not open the database of an earlier install
  local volume="${PROJECT}_pg-data"
  [ ! -e "$ENV_FILE" ] && docker volume inspect "$volume" >/dev/null 2>&1 || return 0
  problem "the data of an earlier install is still here (Docker volume $volume), but $ENV_FILE with its passwords is missing. Put that file back and run this again. To start empty instead, remove the old data yourself first."
}
check_address() { # does the name lead here, and are its ports free?
  local http https bind line
  if [ "$BEHIND_PROXY" = 1 ]; then
    line="${PROXY_PORT:-$(addr_current ZTR_PROXY_PORT "$ENV_FILE")}"; line="${line:-8088}"
    ! addr_port_taken "$line" 127.0.0.1 "$PROJECT" \
      || problem "port $line of this computer is already used by $ADDR_HOLDER. Stop that, or choose another one for your proxy: ZTR_PROXY_PORT=<number> ./install.sh ..."
    return 0
  fi
  if [ "$PLANNED" = 1 ]; then
    http="$ADDR_HTTP"; https="$ADDR_HTTPS"; bind="$ADDR_BIND"
    if [ "$ADDRESS_GIVEN" = 1 ] && [ "$ADDR_URL" != "$CURRENT_URL" ] && [ "$ADDR_URL" != "$ADDRESS_CHECKED" ] && ! addr_is_local "$ADDR_HOST"; then
      if ! addr_check_points_here "$ADDR_HOST"; then problem "$ADDR_ERROR"
      elif [ -n "$ADDR_NOTE" ]; then warn "$ADDR_NOTE"; fi
    fi
  else
    http="$(addr_current ZTR_HTTP_PORT "$ENV_FILE")"; https="$(addr_current ZTR_HTTPS_PORT "$ENV_FILE")"
    bind="$(addr_current ZTR_BIND_ADDRESS "$ENV_FILE")"
  fi
  for line in "http ${http:-80}" "https ${https:-443}"; do
    line="$(addr_port_problem "${line% *}" "${line#* }" "$bind" "$PROJECT" "${ADDR_HOST:-}")"
    [ -z "$line" ] || problem "$line"
  done
}
PROJECT="${COMPOSE_PROJECT_NAME:-$(addr_current COMPOSE_PROJECT_NAME "$ENV_FILE")}"
PROJECT="${PROJECT:-$PROJECT_DEFAULT}"

if [ "$MIGRATE_ONLY" != 1 ]; then
  [ -f "$ENV_FILE" ] || [ -f "$TEMPLATE" ] || die "template not found: $TEMPLATE"
  [ "$ENV_ONLY" != 1 ] || [ -f "$ENV_FILE" ] || die "$ENV_FILE is missing. Run ./install.sh"
  for k in "$HTTP_PORT" "$HTTPS_PORT" "$PROXY_PORT"; do
    [ -z "$k" ] || addr_is_port "$k" || bad_address "$k is not a port: use a number from 1 to 65535."
  done
  if ! address_known; then
    [ "$ASK$BEHIND_PROXY" != 01 ] || wrong "--behind-proxy needs the public name: pass --address <domain>"
    [ "$ASK" = 1 ] || wrong "which address? Pass one: --address ztr.example.com (a domain that points to this server), --address <IP address>.sslip.io (a server without a domain), or --address localhost (this computer only). In a terminal, ./install.sh without --yes asks."
    if [ "$DRY_RUN" != 1 ]; then # a machine that cannot run ZTR is named before the questions, not after them
      check_programs
      [ "$PROBLEMS" != 0 ] || { check_machine; check_old_data; }
      [ "$PROBLEMS" = 0 ] || die "nothing was changed. Fix the line(s) above and run this again."
      MACHINE_CHECKED=1
    fi
    ask_address
  fi
  plan_address
  if [ "$PLANNED" = 1 ]; then RESULT_URL="$ADDR_URL"; else RESULT_URL="$CURRENT_URL"; fi
fi

if [ "$MIGRATE_ONLY$ENV_ONLY" != 00 ]; then
  step "check Docker, Docker Compose and curl"
  check_programs
else
  step "check Docker, Docker Compose and curl, then processor, memory, disk, address and ports"
  if [ "$MACHINE_CHECKED" != 1 ]; then
    check_programs
    check_machine
    check_old_data
  fi
  check_address
fi
if [ "$PROBLEMS" = 0 ]; then info "all checks passed"
elif [ "$DRY_RUN" != 1 ]; then die "nothing was changed. Fix the line(s) above and run this again."; fi

if [ "$MIGRATE_ONLY" = 1 ]; then
  step "rename legacy env keys to ZTR_* in $ENV_FILE (values untouched)"
  migrate_env "$ENV_FILE"
  [ "$DRY_RUN" = 1 ] && echo "dry-run: nothing was changed."
  exit 0
fi
# The updater: with a first install (also one that was stopped and goes on now), or when asked for.
UPDATER_WANTED="$DEPLOY_DIR/update/wanted" # exists from the start of a first install until it is set up
if [ -z "$UPDATER" ]; then
  UPDATER=0
  if [ "$ENV_ONLY" != 1 ] && { [ ! -e "$ENV_FILE" ] || [ -e "$UPDATER_WANTED" ]; }; then UPDATER=first; fi
fi
if [ "$UPDATER" != 0 ] && [ "$ENV_ONLY" != 1 ] && ! UPDATER_WHY="$(bash "$ROOT/deploy/updater.sh" --check)"; then
  [ "$UPDATER" != 1 ] || [ "$DRY_RUN" = 1 ] || die "the updater cannot be set up: ${UPDATER_WHY:-its check failed}. Nothing was changed. Without --updater this works, and deploy/upgrade.sh updates ZTR."
  info "without the updater, because ${UPDATER_WHY:-its check failed}. To update ZTR later, run deploy/upgrade.sh"
  UPDATER=0
fi
if [ "$ASK$DRY_RUN" = 10 ]; then
  [ "$UPDATER" = 0 ] || say "I also set up a small service on this server that updates ZTR when you press Install in Settings (--no-updater leaves it out)."
  ask_start
fi
[ "$DRY_RUN" = 1 ] || WORKING=1

# --- 2. deploy/.env -----------------------------------------------------------------------------
step "create deploy/.env with generated secrets (mode 0600, never overwritten)"
if [ -e "$ENV_FILE" ]; then
  info "keep existing $ENV_FILE (never overwritten)"
  migrate_env "$ENV_FILE"
  for k in $SECRET_KEYS; do
    if ! env_has "$k" "$ENV_FILE"; then
      if [ "$DRY_RUN" = 1 ]; then info "would add missing $k (generated)"; else add_secret "$k" "$ENV_FILE"; info "added missing $k"; fi
    fi
  done
  if [ -n "$TEMPLATE_IMAGE_ADDRESS" ] && [ -z "$(env_get ZTR_IMAGE_ADDRESS "$ENV_FILE")" ]; then
    if [ "$DRY_RUN" = 1 ]; then info "would set ZTR_IMAGE_ADDRESS=$TEMPLATE_IMAGE_ADDRESS"
    else env_set ZTR_IMAGE_ADDRESS "$TEMPLATE_IMAGE_ADDRESS" "$ENV_FILE"; info "set ZTR_IMAGE_ADDRESS=$TEMPLATE_IMAGE_ADDRESS"; fi
  fi
  [ "$PLANNED" != 1 ] || addr_write "$ENV_FILE" "$BEHIND_PROXY" "$DRY_RUN"
  if [ "$BEHIND_PROXY" = 1 ]; then
    set_mode_key ZTR_SITE_ADDRESS "$PROXY_SITE_ADDRESS" "$ENV_FILE"
    set_mode_key COMPOSE_FILE "$PROXY_COMPOSE_FILE" "$ENV_FILE"
    [ -z "$PROXY_PORT" ] || set_mode_key ZTR_PROXY_PORT "$PROXY_PORT" "$ENV_FILE"
  fi
  [ "$ADDRESS_CHANGES" != 1 ] || addr_change_warning "$CURRENT_URL" "$ADDR_URL" "$BEHIND_PROXY" 0
  if [ "$DRY_RUN" != 1 ]; then chmod 0600 "$ENV_FILE"; fi
else
  if [ "$DRY_RUN" = 1 ]; then
    info "would create $ENV_FILE from $TEMPLATE (mode 0600)"
    info "would generate: $SECRET_KEYS"
    info "would set ZTR_SITE_ADDRESS=$ADDR_SITE ZTR_BASE_URL=ZTR_WEB_ORIGIN=$ADDR_URL"
    [ "$BEHIND_PROXY" = 1 ] || info "would publish ports $ADDR_HTTP and $ADDR_HTTPS on ${ADDR_BIND:-every network interface}"
    [ "$BEHIND_PROXY" != 1 ] || info "would set COMPOSE_FILE=$PROXY_COMPOSE_FILE (behind-proxy mode: only a port on 127.0.0.1)"
  else
    # Finished under another name first: a run that is stopped here leaves no half-made deploy/.env.
    NEW_ENV="$(mktemp "$ENV_FILE.XXXXXX")"
    chmod 0600 "$NEW_ENV"
    cat "$TEMPLATE" >"$NEW_ENV"
    for k in $SECRET_KEYS; do add_secret "$k" "$NEW_ENV"; done
    addr_write "$NEW_ENV" "$BEHIND_PROXY" 0
    if [ "$BEHIND_PROXY" = 1 ]; then
      env_set ZTR_SITE_ADDRESS "$PROXY_SITE_ADDRESS" "$NEW_ENV"
      env_set COMPOSE_FILE "$PROXY_COMPOSE_FILE" "$NEW_ENV"
      [ -z "$PROXY_PORT" ] || env_set ZTR_PROXY_PORT "$PROXY_PORT" "$NEW_ENV"
      info "behind-proxy mode: ZTR_SITE_ADDRESS=$PROXY_SITE_ADDRESS, COMPOSE_FILE=$PROXY_COMPOSE_FILE"
    fi
    mv "$NEW_ENV" "$ENV_FILE"
    NEW_ENV=""
    info "created $ENV_FILE (mode 0600); secrets generated, not shown"
  fi
fi

if [ "$DRY_RUN" != 1 ]; then
  # The core container mounts these two. Docker would make them itself, but as root.
  mkdir -p "$DEPLOY_DIR/update/request" "$DEPLOY_DIR/update/status"
  if [ "$UPDATER" = first ]; then : >"$UPDATER_WANTED"; else rm -f "${UPDATER_WANTED:?}"; fi
fi
if [ "$ENV_ONLY" = 1 ]; then
  [ "$DRY_RUN" != 1 ] || echo "dry-run: nothing was changed."
  exit 0
fi
PUBLIC_URL="$RESULT_URL"
BUILD_TAKES="ZTR is built on this machine. That can take a quarter of an hour or longer; let it run."

# --- 3-6. images, database, migrations, stack -----------------------------------------------------
# Clones the modules into tools/, on its branch, at the newest commit that belongs to this copy of the code: each
# names one of ours in .github/projectztr-commit. When none is known here (a clone with --depth 1), the newest.
fetch_tools() {
  local dir="$ROOT/.tools-download" commit own # becomes tools/ when it is complete, so a run that is cut off leaves no half of it
  if [ "$DRY_RUN" = 1 ]; then info "would get the modules (tools) from $TOOLS_FROM into tools/"; return 0; fi
  info "getting the modules (tools) from $TOOLS_FROM into tools/"
  rm -rf "${dir:?}"
  GIT_TERMINAL_PROMPT=0 git clone --quiet "$TOOLS_FROM" "$dir" \
    || die "could not get the modules from $TOOLS_FROM (git's message is above). Check the internet connection and run ./install.sh again: it continues where it stopped."
  for commit in $(git -C "$dir" rev-list HEAD); do
    own="$(git -C "$dir" show "$commit:.github/projectztr-commit" 2>/dev/null | sed -n '/^[0-9a-f]\{40\}$/p')" || own=""
    if [ -n "$own" ] && git -C "$ROOT" merge-base --is-ancestor "$own" HEAD 2>/dev/null; then
      git -C "$dir" reset --quiet --hard "$commit"
      break
    fi
  done
  [ ! -d "$ROOT/tools" ] || rmdir "$ROOT/tools" # it is empty: check_programs looked
  mv "$dir" "$ROOT/tools"
}
# ZTR_VERSION is the tag Compose uses: this copy's version for downloaded images, "local" (the default)
# for images built here. It is written only once the images are there, so a failed run keeps the old one.
IMAGE_VERSION=local
if [ "$DOWNLOAD" = 1 ]; then
  IMAGE_VERSION="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/apps/core/package.json" | head -n 1)"
  [ -n "$IMAGE_VERSION" ] || die "could not read the version from $ROOT/apps/core/package.json. Run ./install.sh --build instead."
  step "download the core and web images"
  (export ZTR_VERSION="$IMAGE_VERSION"; run_compose pull core web) \
    || die "could not download the images $IMAGE_ADDRESS/projectztr-core and $IMAGE_ADDRESS/projectztr-web, version $IMAGE_VERSION. Nothing was started or stopped. Check the internet connection and run this again, or build them on this machine: ./install.sh --build"
else
  step "build the core and web images"
  [ "$BUILD" = 1 ] || [ -n "$IMAGE_ADDRESS" ] || info "no image address yet (ZTR_IMAGE_ADDRESS is empty): building the images on this machine"
  info "$BUILD_TAKES"
  [ -z "$TOOLS_FROM" ] || fetch_tools
  (export ZTR_VERSION="$IMAGE_VERSION"; run_compose build core web)
fi
CURRENT_VERSION=""
[ ! -f "$ENV_FILE" ] || CURRENT_VERSION="$(env_get ZTR_VERSION "$ENV_FILE")"
if [ "${CURRENT_VERSION:-local}" != "$IMAGE_VERSION" ]; then
  if [ "$DRY_RUN" = 1 ]; then info "would set ZTR_VERSION=$IMAGE_VERSION"; else env_set ZTR_VERSION "$IMAGE_VERSION" "$ENV_FILE"; fi
fi

step "start postgres and wait until it is healthy"
run_compose up -d --wait postgres

# Core and `ztr setup-link` need the schema: migrate before core starts.
step "run ztr migrate in the core container"
run_compose run --rm --no-deps core ztr migrate

step "start the stack (core, web, caddy)"
run_compose up -d

# --- 7-8. health through Caddy ----------------------------------------------------------------------
wait_for() { # PATH LABEL
  if [ "$DRY_RUN" = 1 ]; then
    if [ "$BEHIND_PROXY" = 1 ]; then
      info "would wait up to ${HEALTH_TIMEOUT}s for GET http://127.0.0.1:8088$1 ($2) via Caddy inside the compose network"
    else
      info "would wait up to ${HEALTH_TIMEOUT}s for GET $PUBLIC_URL$1 ($2) via Caddy on 127.0.0.1"
    fi
    return 0
  fi
  local deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
  until probe "$1" 2>/dev/null; do
    [ "$(date +%s)" -lt "$deadline" ] || die "$2 did not become healthy at $PUBLIC_URL$1 within ${HEALTH_TIMEOUT}s (see: docker compose ${COMPOSE_FILE_ARGS[*]} logs)"
    sleep 3
  done
  info "$2 healthy"
}

step "wait for core: GET /healthz through Caddy"
wait_for /healthz core

step "wait for web: GET /web-health through Caddy"
wait_for /web-health web

if [ "$UPDATER" != 0 ]; then
  if [ "$DRY_RUN" = 1 ]; then info "would set up the updater: $PROJECT-updater.path and $PROJECT-updater.service (systemd)"
  elif bash "$ROOT/deploy/updater.sh" --install; then rm -f "${UPDATER_WANTED:?}"
  else info "warning: ZTR runs, but without the updater (the lines above say why). To update ZTR, run deploy/upgrade.sh"; fi
fi

# --- 9. the owner -----------------------------------------------------------------------------------
setup_link() { # sets STATUS, and SETUP_URL when the instance has no owner yet
  local out code=0
  out="$(compose exec -T core ztr setup-link --json)" || code=$?
  case "$code" in
    0) SETUP_URL="$(printf '%s\n' "$out" | sed -n 's/.*"setupUrl":"\([^"]*\)".*/\1/p')"
      [ -n "$SETUP_URL" ] || return 1
      STATUS=ready ;;
    3) STATUS=claimed ;;
    *) return 1 ;;
  esac
}
if [ "$AGENT" = 1 ]; then
  step "agent path: ztr init in the core container, operator key to $KEY_FILE (mode 0600)"
  if [ "$DRY_RUN" = 1 ]; then
    info "would run: docker compose ... exec -T core ztr init --email $OWNER_EMAIL --password [REDACTED] --workspace $WORKSPACE --print-operator-key"
    info "would write the operator key to $KEY_FILE (mode 0600) and print only its path"
  elif [ -s "$KEY_FILE" ]; then
    info "operator key already present; instance already initialised"
  else
    if ! out="$(compose exec -T core ztr init --email "$OWNER_EMAIL" --password "$OWNER_PASSWORD" --workspace "$WORKSPACE" --print-operator-key)"; then
      if setup_link && [ "$STATUS" = claimed ]; then
        die "this ZTR already has an owner, so no operator key was made. Sign in at $PUBLIC_URL/sign-in and make one there (Settings, Workspace), or use the one you have."
      fi
      die "ztr init failed (see the lines above). Run this again, or run ./install.sh without the owner options to get a setup link."
    fi
    key="$(printf '%s' "$out" | sed -n 's/.*"operatorKey":"\([^"]*\)".*/\1/p')"
    [ -n "$key" ] || die "ztr init returned no operator key"
    (umask 077; printf '%s\n' "$key" >"$KEY_FILE")
    chmod 0600 "$KEY_FILE"
    unset key out
  fi
  STATUS=claimed
else
  step "make the setup link"
  if [ "$DRY_RUN" = 1 ]; then
    info "would run: docker compose ... exec -T core ztr setup-link --json"
    info "would print the link: $PUBLIC_URL/first-run#token=..."
  else
    setup_link || die "ZTR is running, but the setup link could not be made. Run ./install.sh again, or make one with: ./ztr setup-link"
  fi
fi

# --- the last screen --------------------------------------------------------------------------------
if [ "$BEHIND_PROXY" = 1 ]; then
  PROXY_PORT="${PROXY_PORT:-$(addr_current ZTR_PROXY_PORT "$ENV_FILE")}"
  echo "Behind-proxy mode: pass $PUBLIC_URL on to ZTR (Caddy: deploy/edge-caddy.snippet)."
  echo "  A proxy on this computer: http://127.0.0.1:${PROXY_PORT:-8088} (only this computer can reach it)."
  echo "  A proxy in Docker: attach the external network ${PROJECT}_app and proxy to ztr-caddy:8088."
fi
if [ "$DRY_RUN" = 1 ]; then
  STATUS=dry-run
  if [ "$PROBLEMS" = 0 ]; then
    NEXT="Nothing was changed. Run it again without --dry-run to install."
    [ "$DOWNLOAD" = 1 ] || NEXT="$NEXT $BUILD_TAKES"
  else NEXT="Nothing was changed. The lines that start with 'would stop' say what to fix first."; fi
  echo "dry-run: nothing was changed."
  exit 0
fi
echo
# A person in a terminal goes on in the guided setup, which waits until the password is chosen and ends with
# lines 2 and 3 of the screen below. ZTR is installed by now: stopping the setup is no failure of the install.
if [ "$ASK$STATUS" = 1ready ]; then
  echo "ZTR is running. Open this link in your browser and choose your password. It works once:"
  echo
  echo "$SETUP_URL"
  trap : INT # until the setup has the terminal, Ctrl-C ends only the setup; ignoring it would reach Docker too
  if stack_cli setup --link-shown; then exit 0; fi
  trap stopped INT
  echo
  case "$(fetch /api/v1/system/status 2>/dev/null || true)" in *'"initialized":true'*) STATUS=claimed ;; esac
fi
if [ "$STATUS" = ready ]; then
  NEXT="Open setupUrl in a browser and choose your password (the link works once). Then give your AI assistant the address in mcpUrl."
  echo "ZTR is ready."
  if [ "$JSON" = 1 ]; then echo "1. Open the link in setupUrl and choose your password (works once)." # stderr is often kept in a log
  else echo "1. Open this link and choose your password (works once):   $SETUP_URL"; fi
  echo "2. Give your AI assistant this address:                    $PUBLIC_URL/mcp"
  echo "   Steps for each assistant: $PUBLIC_URL/connect   or: ./ztr connect"
  echo '3. Then say: "Connect to my ZTR and help me get my first customers. I have never done sales."'
else
  NEXT="This ZTR already has an owner, so there is no setup link. Sign in at $PUBLIC_URL/sign-in, or give your AI assistant the address in mcpUrl."
  echo "ZTR is running, and it already has an owner, so there is no setup link."
  echo "Sign in here:                             $PUBLIC_URL/sign-in"
  echo "The address for your AI assistant:        $PUBLIC_URL/mcp"
  if [ "$AGENT" = 1 ]; then
    NEXT="The owner exists and can sign in at $PUBLIC_URL/sign-in. The operator key is in $KEY_FILE."
    echo "Operator key: $KEY_FILE"
    echo "Check it: ZTR_API_KEY=\"\$(cat $KEY_FILE)\" ./ztr tools list"
  fi
fi
# Only Caddy itself was asked whether ZTR answers, not the web server in front.
[ "$BEHIND_PROXY" != 1 ] || NEXT="First make sure that your own web server passes $PUBLIC_URL on to http://127.0.0.1:${PROXY_PORT:-8088} (or, in Docker, to ztr-caddy:8088): ZTR did not check that. $NEXT"
exit 0
