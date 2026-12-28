#!/usr/bin/env bash
# Puts a backup made by deploy/backup.sh back into ZTR. Everything saved after that backup is lost.
#
#   deploy/restore.sh deploy/backups/ztr-<time>.dump          # asks first
#   deploy/restore.sh --yes deploy/backups/ztr-<time>.dump    # asks nothing (also when there is no terminal)
#   deploy/restore.sh                                         # lists the backups in deploy/backups
#
# The backup is loaded beside the live data first, so a broken file changes nothing. Then core stops, the
# loaded data takes the place of the live data, and ZTR starts again. The live data is removed only when
# ZTR is healthy with the restored data; if it is not, the live data goes back into place. Nobody reaches
# ZTR, and it sends no messages, before those checks have passed.
#
# The key: ztr-<time>.env beside the backup holds the key its data was made with. When that differs from
# the one in deploy/.env (a backup from another server), the keys ZTR_SECRET_KEY and BETTER_AUTH_SECRET
# are taken from it. The passwords and the address of this installation stay.
#
# A backup holds the database. Files of installed tools are not in it: on a new server those tools are paused.
# The last lines name them. Settings, Workspace, Updates and modules fetches their files again; they keep their data,
# settings and keys.
#
# Exit codes:
#   0  restored
#   1  refused by a check, or you did not answer yes: nothing was changed
#   2  a wrong option or no file: nothing was changed
#   3  ZTR did not work with the backup: the data from before is back
#   4  a person is needed: nothing was removed, and the commands to run are printed
#
# Options may also come from the environment: ZTR_HEALTH_TIMEOUT (seconds, default 300), ZTR_DEPLOY_DIR
# (default: this folder). Keep it working with bash 3.2.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY_DIR="${ZTR_DEPLOY_DIR:-$ROOT/deploy}"
HEALTH_TIMEOUT="${ZTR_HEALTH_TIMEOUT:-300}"
DB_ASIDE=ztr_before_restore
# shellcheck source=deploy/address.sh
. "$ROOT/deploy/address.sh" # env_get, env_set
# shellcheck source=deploy/lib/stack.sh
. "$ROOT/deploy/lib/stack.sh"

PHASE=checks # checks, loading: ZTR runs untouched; stopped: core is stopped; swapped: the restored data is live
ENDED=0
ENV_BEFORE="" # a copy of deploy/.env while its keys are changed
OPENED=0      # 1 once people may have reached ZTR with the backup's data
SENDING=0     # 1 once ZTR may have sent messages with the backup's data
say() { echo "restore.sh: $*" >&2; }
leave() { ENDED=1; exit "$1"; }
refuse() { say "$*"; say "Nothing was changed."; leave 1; }
wrong() { say "$*"; leave 2; }
warn_lost() { # the data from before does not know what happened with the backup's data
  [ "$SENDING" != 1 ] || say "ZTR may have sent messages with the backup's data. The data from before does not know about them, so they can be sent again."
  [ "$OPENED" != 1 ] || say "People may have reached ZTR with the backup's data. Replies, unsubscribes and changes from that time are not in the data from before, so someone who unsubscribed then can get mail again."
}
by_hand() { # REASON
  say "$*"
  warn_lost
  say "A person is needed. Nothing was removed. Fix what the lines above say, then run these commands one after the other:"
  {
    printf '  %s\n' "$(compose_line stop core)"
    [ -z "$ENV_BEFORE" ] || printf '  mv %q %q\n' "$ENV_BEFORE" "$ENV_FILE"
    if [ "$PHASE" = swapped ]; then
      # The restored data steps aside again; the next restore clears it.
      printf '  %s\n' "$(compose_line exec -T postgres psql -U ztr_owner -d postgres -c "drop database if exists $DB_LOADING")"
      printf '  %s\n' "$(compose_line exec -T postgres psql -U ztr_owner -d postgres -c "alter database ztr rename to $DB_LOADING")"
      printf '  %s\n' "$(compose_line exec -T postgres psql -U ztr_owner -d postgres -c "alter database $DB_ASIDE rename to ztr")"
    fi
    stack_start_lines
  } >&2
  leave 4
}
failed() { # REASON: puts the data from before back
  local reason="$*"
  unstoppable
  set +e
  [ "$PHASE" != loading ] || db_drop "$DB_LOADING" >/dev/null 2>&1
  case "$PHASE" in checks|loading) refuse "$reason" ;; esac
  say "$reason"
  say "Putting the data from before back."
  if put_back; then
    say "ZTR runs again with the data from before."
    warn_lost
    leave 3
  fi
  by_hand "that did not work either."
}
put_back() {
  local aside
  compose stop core || return 1
  aside="$(pg_sql postgres "select count(*) from pg_database where datname = '$DB_ASIDE'")" || return 1
  if [ -n "$ENV_BEFORE" ]; then mv "$ENV_BEFORE" "$ENV_FILE" || return 1; ENV_BEFORE=""; fi
  if [ "$aside" = 1 ]; then PHASE=swapped; db_put "$DB_ASIDE" "$DB_LOADING" || return 1; PHASE=stopped; fi
  db_drop "$DB_LOADING" || say "the database $DB_LOADING is left over; the next restore clears it."
  stack_start
}

YES=0
FILE=""
while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) YES=1; shift ;;
    -h|--help) sed -n '2,/^set /{/^set /!p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) wrong "unknown option $1 (see --help)" ;;
    *) [ -z "$FILE" ] || wrong "give one backup file, not two"; FILE="$1"; shift ;;
  esac
done
if [ -z "$FILE" ]; then
  say "which backup? Give the file, for example: deploy/restore.sh deploy/backups/ztr-<time>.dump"
  list="$(find "$DEPLOY_DIR/backups" -maxdepth 1 -type f -name 'ztr-*.dump' 2>/dev/null | sort -r)" || list=""
  if [ -n "$list" ]; then say "These are here, the newest first:"; printf '%s\n' "$list" | sed 's/^/  /' >&2
  else say "There is none in $DEPLOY_DIR/backups."; fi
  leave 2
fi

# --- checks -----------------------------------------------------------------------------------------
trap '[ "$ENDED" = 1 ] || failed "an unexpected error stopped the restore (the lines above say more)."' EXIT
trap 'failed "it was stopped."' INT TERM HUP
[ -f "$FILE" ] && [ -r "$FILE" ] || refuse "there is no file $FILE that can be read."
stack_open || refuse "ZTR is not installed here ($ENV_FILE is missing). Run ./install.sh first, then restore into it."
docker version >/dev/null 2>&1 || refuse "Docker does not answer. Start it, or run this as a user who may use Docker."
! upgrade_running || refuse "an update is running. Wait until it ends."
live="$(pg_sql '' 'select current_database()')" && [ -n "$live" ] || refuse "the database does not answer. Start ZTR first: ./install.sh"
if db_exists "$DB_ASIDE"; then
  by_hand_drop="$(compose_line exec -T postgres psql -U ztr_owner -d postgres -c "drop database $DB_ASIDE")"
  say "an earlier restore was cut off: the data from before it is still in the database $DB_ASIDE."
  say "If ZTR shows the right data now, keep that data: remove the copy and start ZTR normally with these commands. Then you can run this again."
  { printf '  %s\n' "$by_hand_drop"
    [ ! -e "$ENV_FILE.before-restore" ] || printf '  rm %q\n' "$ENV_FILE.before-restore"
    stack_start_lines; } >&2
  PHASE=swapped
  OPENED=1; SENDING=1 # not known, so assume it
  [ ! -e "$ENV_FILE.before-restore" ] || ENV_BEFORE="$ENV_FILE.before-restore"
  by_hand "To get the data from before that restore back instead, use the commands below."
fi
db_readable "$FILE" || refuse "$FILE is not a complete ZTR backup."

BACKUP_KEYS="${FILE%.dump}.env"
new_keys=""
if [ "$BACKUP_KEYS" != "$FILE" ] && [ -f "$BACKUP_KEYS" ]; then
  for k in ZTR_SECRET_KEY BETTER_AUTH_SECRET; do
    v="$(env_get "$k" "$BACKUP_KEYS")"
    if [ -n "$v" ] && [ "$v" != "$(env_get "$k" "$ENV_FILE")" ]; then new_keys="$new_keys $k"; fi
  done
  unset v
else
  say "note: there is no key file $BACKUP_KEYS. That is fine when this installation made the backup. Otherwise ZTR will not start with it, and the data from before comes back."
fi

{
  echo "This replaces all data of the ZTR at $PUBLIC_URL (project $PROJECT, database $live) with the backup"
  echo "  $FILE"
  echo "- Everything saved after that backup is removed for good: contacts, messages, replies, unsubscribes, deals and settings."
  echo "  To keep a copy, answer no and run deploy/backup.sh first."
  echo "- ZTR then no longer knows what it sent after that backup. Campaigns that were running then go on from"
  echo "  that point, so some people can get the same message again, and so can people who unsubscribed since."
  [ -z "$new_keys" ] || echo "- In deploy/.env, the backup's values replace:$new_keys"
} >&2
confirm "Replace the data?" || refuse "you did not answer yes."

# --- the work ---------------------------------------------------------------------------------------
echo "==> step 1/3: load the backup beside the live data"
PHASE=loading
db_load "$FILE" || failed "the backup could not be loaded."

echo "==> step 2/3: stop core and put the backup into place"
PHASE=stopped
compose stop core || failed "core could not be stopped."
db_put "$DB_LOADING" "$DB_ASIDE" || failed "the backup could not be put into place."
PHASE=swapped
if [ -n "$new_keys" ]; then
  cp -p "$ENV_FILE" "$ENV_FILE.before-restore" || failed "$ENV_FILE could not be copied."
  ENV_BEFORE="$ENV_FILE.before-restore"
  for k in $new_keys; do env_set "$k" "$(env_get "$k" "$BACKUP_KEYS")" "$ENV_FILE"; done
fi

echo "==> step 3/3: update the database to this version, start and check"
compose run --rm --no-deps core ztr migrate || failed "the restored database could not be updated to this version."
stack_try || failed "ZTR did not start with the backup, or it is not healthy."

# The backup works: only now people may reach ZTR, and then it may send. From here a signal or a closed
# terminal does not put the earlier data back any more, because that would forget what came in and was sent.
unstoppable
OPENED=1
stack_open_door || failed "ZTR cannot be reached through Caddy."
SENDING=1
stack_send || failed "ZTR is not healthy with the backup and its workers."
ENDED=1
db_drop "$DB_ASIDE" || say "the data from before is still in the database $DB_ASIDE and can be dropped."
[ -z "$ENV_BEFORE" ] || rm -f "$ENV_BEFORE"
echo "ZTR runs with the data of $FILE." || true
# Core has just looked for the files of every installed tool, and wrote down which ones it did not find.
missing="$(pg_sql '' "select string_agg(distinct tool_id, ', ' order by tool_id) from tool_install where reason like '%tool files are missing%'")" || missing=""
[ -z "$missing" ] || say "The files of these tools are not on this server, so they are paused: $missing. Open Settings, Workspace, Updates and modules and press Update all: ZTR fetches the files again, and the tools keep their data, settings and keys." || true
leave 0
