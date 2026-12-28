#!/usr/bin/env bash
# Removes ZTR from this machine: its containers and networks, all its data, and the updater
# (deploy/updater.sh) when it is set up. --keep-data leaves the updater.
#
#   deploy/uninstall.sh                # says exactly what goes, and asks
#   deploy/uninstall.sh --keep-data    # removes only the containers and networks; ./install.sh brings ZTR back
#   deploy/uninstall.sh --yes          # asks nothing (also when there is no terminal)
#
# It touches only the Docker Compose project of this installation (COMPOSE_PROJECT_NAME in deploy/.env).
# Backups, deploy/.env and this folder stay; the last lines say how to remove them.
#
# Exit codes:
#   0  removed
#   1  refused by a check, or you did not answer yes: nothing was changed
#   2  a wrong option: nothing was changed
#   3  something could not be removed: the last lines say what; run it again after fixing that
#
# ZTR_DEPLOY_DIR (default: this folder) is where .env and backups are. Keep it working with bash 3.2.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY_DIR="${ZTR_DEPLOY_DIR:-$ROOT/deploy}"
# shellcheck source=deploy/address.sh
. "$ROOT/deploy/address.sh" # env_get
# shellcheck source=deploy/lib/stack.sh
. "$ROOT/deploy/lib/stack.sh"
say() { echo "uninstall.sh: $*" >&2; }
refuse() { say "$*"; say "Nothing was changed."; exit 1; }

YES=0
KEEP_DATA=0
while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) YES=1; shift ;;
    --keep-data) KEEP_DATA=1; shift ;;
    -h|--help) sed -n '2,/^set /{/^set /!p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) say "unknown option $1 (see --help)"; exit 2 ;;
  esac
done
stack_open || refuse "ZTR is not installed here ($ENV_FILE is missing)."
docker version >/dev/null 2>&1 || refuse "Docker does not answer. Start it, or run this as a user who may use Docker."

project_containers() { docker ps -a --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Names}}'; }
project_volumes() { # the ones that are there; the names are those in docker-compose.yml
  local v
  for v in pg-data core-data caddy-data caddy-config; do
    if docker volume inspect "${PROJECT}_$v" >/dev/null 2>&1; then echo "${PROJECT}_$v"; fi
  done
}
about() { # VOLUME -> what is in it
  case "$1" in
    *_pg-data) echo "all contacts, messages, deals, settings and saved keys" ;;
    *_core-data) echo "installed tools" ;;
    *_caddy-data) echo "the certificate of the address" ;;
    *) echo "the web server's own settings" ;;
  esac
}
! upgrade_running || refuse "an update is running. Wait until it ends."
containers="$(project_containers)" || refuse "Docker did not list the containers."
volumes="$(project_volumes)"

{
  echo "This removes the ZTR at $PUBLIC_URL (Docker Compose project $PROJECT):"
  if [ -n "$containers" ]; then printf '%s\n' "$containers" | sed 's/^/  container  /'; else echo "  (it has no containers)"; fi
  echo "  and the networks of that project"
  if [ "$KEEP_DATA" = 1 ]; then
    echo "The data stays. ./install.sh brings ZTR back."
  else
    for v in $volumes; do echo "  volume     $v: $(about "$v")"; done
    [ ! -e "$DEPLOY_DIR/update/status/status.json" ] || echo "  service    $PROJECT-updater: it installs updates that you start in Settings"
    [ ! -e "$DEPLOY_DIR/operator-key" ] || echo "  file       $DEPLOY_DIR/operator-key: it opens only this ZTR"
    echo "This data cannot be brought back without a backup."
    last="$(find "$DEPLOY_DIR/backups" -maxdepth 1 -type f -name 'ztr-*.dump' 2>/dev/null | sort | tail -n 1)" || last=""
    if [ -n "$last" ]; then echo "The newest backup in $DEPLOY_DIR/backups is ${last##*/}. Backups stay."
    else echo "There is no backup in $DEPLOY_DIR/backups. To make one, answer no and run deploy/backup.sh first."; fi
    echo "Unsubscribe links in messages you already sent stop working."
  fi
} >&2
confirm "Remove this?" || refuse "you did not answer yes."

updater_left=0
if [ "$KEEP_DATA" != 1 ]; then ZTR_DEPLOY_DIR="$DEPLOY_DIR" bash "$ROOT/deploy/updater.sh" --remove || updater_left=1; fi
if [ "$KEEP_DATA" = 1 ]; then set -- down; else set -- down --volumes; fi
ok=1
compose "$@" || ok=0
left="$(project_containers)" || left="(Docker did not list them)"
[ "$KEEP_DATA" = 1 ] || left="$left $(project_volumes)"
if [ "$ok" = 0 ] || [ -n "${left# }" ]; then
  say "not everything could be removed (the lines above say why).${left# }"
  if [ "$BEHIND_PROXY" = 1 ]; then say "If the proxy in front is still connected to the network ${PROJECT}_app, disconnect it first: docker network disconnect ${PROJECT}_app <proxy container>"; fi
  say "Then run this again."
  exit 3
fi
if [ "$KEEP_DATA" = 1 ]; then
  echo "ZTR is stopped and its containers are removed. The data is still here: ./install.sh brings ZTR back."
  exit 0
fi
folder_left=0
if [ "$updater_left" = 0 ]; then rm -rf "${DEPLOY_DIR:?}/update" 2>/dev/null || folder_left=1; fi
rm -f "$DEPLOY_DIR/operator-key" "$DEPLOY_DIR/upgrade.state" "$DEPLOY_DIR/upgrade-failed.log"
echo "ZTR and its data are removed. Still here, for you to keep or delete:"
echo "  $ENV_FILE (the passwords and the key; a backup works only with its key)"
[ ! -d "$DEPLOY_DIR/backups" ] || echo "  $DEPLOY_DIR/backups"
echo "  the images: docker image rm $(image_name core) $(image_name web)"
echo "  this folder: $ROOT"
if [ "$updater_left" = 1 ]; then
  say "the updater could not be removed (the lines above say why). Run: sudo $ROOT/deploy/updater.sh --remove, then sudo rm -r $DEPLOY_DIR/update"
  exit 3
fi
if [ "$folder_left" = 1 ]; then # there is no updater (any more); Docker makes the folders of its mounts as root
  say "one folder is left, because Docker made it as root. Remove it with: sudo rm -r $DEPLOY_DIR/update"
  exit 3
fi
