# What the deploy scripts share about the running stack: Docker Compose for this installation, the health
# checks, disk space, the question before data goes, and putting a backup into the database. install.sh,
# deploy/upgrade.sh, deploy/restore.sh, deploy/uninstall.sh and ./ztr source this file, after
# deploy/address.sh; nothing runs then. Keep it working with bash 3.2.

# Reads this installation from deploy/.env. Needs ROOT and DEPLOY_DIR; sets ENV_FILE, BEHIND_PROXY,
# COMPOSE_FILE_ARGS, PROJECT and PUBLIC_URL. False when ZTR is not installed here.
stack_open() {
  ENV_FILE="$DEPLOY_DIR/.env"
  [ -f "$ENV_FILE" ] || return 1
  BEHIND_PROXY=0
  COMPOSE_FILE_ARGS=(-f "$ROOT/deploy/docker-compose.yml")
  case "$(env_get COMPOSE_FILE "$ENV_FILE")" in *docker-compose.behind-proxy.yml*)
    BEHIND_PROXY=1
    COMPOSE_FILE_ARGS=(-f "$ROOT/deploy/docker-compose.yml" -f "$ROOT/deploy/docker-compose.behind-proxy.yml") ;;
  esac
  PROJECT="${COMPOSE_PROJECT_NAME:-$(env_get COMPOSE_PROJECT_NAME "$ENV_FILE")}"; PROJECT="${PROJECT:-ztr-stack}"
  PUBLIC_URL="$(env_get ZTR_BASE_URL "$ENV_FILE")"; PUBLIC_URL="${PUBLIC_URL%/}"
  # deploy/.env has the only copy: Docker Compose would prefer a value from this shell.
  unset ZTR_SITE_ADDRESS ZTR_BASE_URL ZTR_WEB_ORIGIN ZTR_HTTP_PORT ZTR_HTTPS_PORT ZTR_BIND_ADDRESS ZTR_PROXY_PORT ZTR_IMAGE_ADDRESS ZTR_VERSION ZTR_CORE_ROLE ZTR_CORE_MEMORY_MB
}
compose() {
  if [ "${UNSTOPPABLE:-0}" = 1 ]; then # in a process group of its own, which Ctrl-C in the terminal does not reach
    # Bash gives a command in the background no input unless told to, and set +m keeps it from reporting "Done".
    (set -m; docker compose "${COMPOSE_FILE_ARGS[@]}" --env-file "$ENV_FILE" "$@" <&3 3<&- & set +m; wait $!) 3<&0
  else
    docker compose "${COMPOSE_FILE_ARGS[@]}" --env-file "$ENV_FILE" "$@"
  fi
}
unstoppable() { # from here on Ctrl-C, TERM and a closed terminal stop nothing (Docker Compose stops even when they are ignored)
  trap '' INT TERM HUP PIPE TTIN TTOU
  UNSTOPPABLE=1
}
compose_line() { # the same command as text, to run by hand
  local a
  printf 'docker compose'
  for a in "${COMPOSE_FILE_ARGS[@]}" --env-file "$ENV_FILE" "$@"; do printf ' %q' "$a"; done
}
stack_cli() { # ARGS...: the ztr command inside the core container, with this terminal when there is one
  # Without a terminal it gets no input, so it cannot eat the lines of a script that calls it in a loop.
  # An API key goes along by its name only: its value would show in the list of processes.
  local opts=(-e ZTR_URL=http://127.0.0.1:8787)
  [ -z "${ZTR_API_KEY:-}" ] || { export ZTR_API_KEY; opts+=(-e ZTR_API_KEY); }
  if [ -t 0 ] && [ -t 1 ]; then
    [ -z "${TERM:-}" ] || opts+=(-e "TERM=$TERM")
    [ -z "${NO_COLOR:-}" ] || opts+=(-e "NO_COLOR=$NO_COLOR")
    compose exec "${opts[@]}" core ztr "$@"
  else
    compose exec -T "${opts[@]}" core ztr "$@" </dev/null
  fi
}
image_name() { # core|web -> the name in docker-compose.yml, with the settings in deploy/.env
  local address version
  address="$(env_get ZTR_IMAGE_ADDRESS "$ENV_FILE")"; version="$(env_get ZTR_VERSION "$ENV_FILE")"
  printf '%s\n' "${address:+$address/project}ztr-$1:${version:-local}"
}

# --- health -----------------------------------------------------------------------------------------
fetch() { # PATH: GET through Caddy on this host, whatever DNS says about the public name
  local scheme host port
  if [ "$BEHIND_PROXY" = 1 ]; then
    # Ask from inside the compose network (the Caddy container itself, busybox wget).
    compose exec -T caddy wget -q -T 5 -O - "http://127.0.0.1:8088$1" </dev/null
    return
  fi
  scheme="${PUBLIC_URL%%://*}"
  host="${PUBLIC_URL#*://}"; host="${host%%/*}"
  port="${host##*:}"
  if [ "$port" = "$host" ]; then [ "$scheme" = https ] && port=443 || port=80; else host="${host%:*}"; fi
  curl -fsS --max-time 5 -k --resolve "$host:$port:127.0.0.1" "$PUBLIC_URL$1"
}
probe() { fetch "$1" >/dev/null; }
stack_version() { # what core reports, asked in its container
  compose exec -T core node -e 'fetch("http://127.0.0.1:8787/api/v1/system/status", { signal: AbortSignal.timeout(5000) }).then(async (r) => console.log(await r.text())).catch(() => process.exit(1))' </dev/null 2>/dev/null \
    | sed -n '/.*"version":"\([0-9A-Za-z.+-]\{1,40\}\)".*/{s//\1/p;q;}' # one short word: it is printed and saved
}
core_healthy() { # asks core itself, in its container
  # "job_stuck" counts as healthy: stopping core can cut a job off, and only core with its workers clears it.
  compose exec -T core node -e 'fetch("http://127.0.0.1:8787/healthz", { signal: AbortSignal.timeout(5000) }).then(async (r) => process.exit(r.ok || (await r.text()).includes("job_stuck: ") ? 0 : 1)).catch(() => process.exit(1))' </dev/null
}
wait_for() { # SECONDS CHECK...: until every check passes; false after that time
  local ask seconds="$1" deadline=$(( $(date +%s) + $1 )); shift
  for ask in "$@"; do
    until ($ask) >/dev/null 2>&1; do # in a subshell: a signal's message must not go to /dev/null too
      [ "$(date +%s)" -lt "$deadline" ] || { echo "no healthy answer from ZTR at $PUBLIC_URL within ${seconds}s ($ask)" >&2; return 1; }
      sleep 3
    done
  done
}
stack_healthy() { wait_for "$HEALTH_TIMEOUT" core_healthy "probe /api/v1/system/status" "probe /web-health"; } # core, then core and web through Caddy

# --- starting ---------------------------------------------------------------------------------------
# While the data may still be replaced by older data, nobody may reach core: an unsubscribe that core
# confirms then would be forgotten. So a version or a backup that is being tried starts in three steps:
#   stack_try   Caddy stops, web and core start; core answers inside its container and has no workers
#   stack_open_door   Caddy starts: people, webhooks and unsubscribe links reach ZTR again
#   stack_send  core starts again with its workers: messages go out
# stack_start does it all at once, for data that stays.
# Containers are new, because Caddy keeps the old Caddyfile until it gets one. Web first: when it cannot
# start, that shows before core runs. Caddy does not wait for Docker's health check of core, which fails on
# a job that was cut off; core_healthy checks core instead.
stack_try() {
  compose stop caddy \
    && compose up -d --no-deps --force-recreate --wait web \
    && ZTR_CORE_ROLE=api compose up -d --force-recreate core \
    && wait_for "$HEALTH_TIMEOUT" core_healthy
}
stack_open_door() { # core works already, so Caddy gets a minute at most: what arrives now is lost when it fails
  compose up -d --no-deps --force-recreate caddy \
    && wait_for $(( HEALTH_TIMEOUT < 60 ? HEALTH_TIMEOUT : 60 )) "probe /api/v1/system/status" "probe /web-health"
}
stack_send() { compose up -d --no-deps --force-recreate core && stack_healthy; }
stack_start() {
  compose up -d --no-deps --force-recreate --wait web \
    && compose up -d --force-recreate core \
    && compose up -d --no-deps --force-recreate caddy \
    && stack_healthy
}
stack_start_lines() { # the commands that do that by hand
  printf '  %s\n' "$(compose_line up -d --force-recreate core web)" "$(compose_line up -d --no-deps --force-recreate caddy)"
}
free_mb() { # DIR -> free megabytes there ('' when unknown)
  df -Pk "$1" 2>/dev/null | awk 'NR == 2 { print int($4 / 1024) }' || true
}

upgrade_running() { # true while deploy/upgrade.sh works on this installation (its state file names it)
  local pid=""
  [ ! -f "$DEPLOY_DIR/upgrade.state" ] || pid="$(env_get PID "$DEPLOY_DIR/upgrade.state")"
  [ -n "$pid" ] || return 1
  case "$(ps -p "$pid" -o args= 2>/dev/null || true)" in *upgrade.sh*) return 0 ;; *) return 1 ;; esac
}

# --- the question -----------------------------------------------------------------------------------
confirm() { # QUESTION: only the whole word "yes" goes on; YES=1 (--yes) answers it
  local answer=""
  [ "$YES" != 1 ] || return 0
  if [ ! -t 0 ] || [ ! -t 2 ]; then
    echo "There is no terminal to ask in. If you are sure, run it again with --yes." >&2
    return 1
  fi
  printf '%s Type yes to go on: ' "$1" >&2
  read -r answer || true
  [ "$answer" = yes ]
}

# --- the database -----------------------------------------------------------------------------------
# A backup is loaded into a second database and takes the place of the live one only when it is complete.
# The replaced one keeps its data under another name until the caller drops it.
DB_LOADING=ztr_loading
pg() { compose exec -T postgres "$@"; }
pg_sql() { # DATABASE SQL ('' = the live database)
  # shellcheck disable=SC2016
  pg sh -c 'exec psql -v ON_ERROR_STOP=1 -Atq -U "$POSTGRES_USER" -d "${1:-$POSTGRES_DB}" -c "$2"' sh "$1" "$2" </dev/null
}
db_exists() { [ "$(pg_sql postgres "select 1 from pg_database where datname = '$1'")" = 1 ]; }
db_readable() { pg pg_restore --list <"$1" >/dev/null; } # FILE is a whole backup file
db_load() { # FILE
  pg_sql postgres "drop database if exists $DB_LOADING" || return 1
  pg_sql postgres "create database $DB_LOADING" || return 1
  # shellcheck disable=SC2016
  pg sh -c 'exec pg_restore --exit-on-error --no-owner -U "$POSTGRES_USER" -d "$1"' sh "$DB_LOADING" <"$1"
}
db_put() { # NAME ASIDE: NAME becomes the live database and the live one is kept as ASIDE, both or neither
  local live
  live="$(pg_sql '' 'select current_database()')" && [ -n "$live" ] || return 1
  pg_sql postgres "select pg_terminate_backend(pid) from pg_stat_activity where datname in ('$live', '$1') and pid <> pg_backend_pid();
    alter database \"$live\" rename to \"$2\"; alter database \"$1\" rename to \"$live\"" >/dev/null
}
db_drop() { pg_sql postgres "drop database if exists \"$1\""; }
