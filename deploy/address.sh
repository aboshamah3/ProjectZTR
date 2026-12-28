#!/usr/bin/env bash
# The public address of this install: the rules for it, the checks, and the one place that writes it.
#
#   deploy/address.sh set <address> [--http-port N] [--https-port N] [--forget-old] [--no-restart] [--dry-run]
#
# <address> is one of
#   ztr.example.com          a domain that points to this server (free certificate, https)
#   203.0.113.5.sslip.io     a server without a domain: its own IP address, then .sslip.io
#   http://localhost:8080    this computer only (`localhost` means the same); bound to 127.0.0.1
#
# `set` changes ZTR_SITE_ADDRESS, ZTR_BASE_URL and ZTR_WEB_ORIGIN (and the ports) together in deploy/.env,
# then restarts the containers if they run. A previous domain stays in ZTR_SITE_ADDRESS, so unsubscribe
# links in messages already sent keep working while that name points here; --forget-old drops it.
# ZTR_DEPLOY_DIR (default: this folder) is where .env lives. No outside service is asked: only DNS and
# this machine's own network interfaces.
# Exit codes: 0 done, 1 refused by a check or failed, 2 wrong arguments or an address that cannot work.
#
# install.sh sources this file for its functions (nothing runs then). Keep it working with bash 3.2.

# --- deploy/.env ------------------------------------------------------------------------------------
env_get() { # KEY FILE -> value ('' when absent)
  awk -v k="$1" 'index($0, k "=") == 1 { v = substr($0, length(k) + 2) } END { print v }' "$2"
}
env_set() { # KEY VALUE FILE: replaces KEY's line or appends it; keeps mode 0600
  local tmp
  tmp="$(mktemp "$3.XXXXXX")"
  chmod 0600 "$tmp"
  KV_VALUE="$2" awk -v k="$1" '
    BEGIN { v = ENVIRON["KV_VALUE"]; done = 0 }
    index($0, k "=") == 1 { print k "=" v; done = 1; next }
    { print }
    END { if (!done) print k "=" v }' "$3" >"$tmp"
  mv "$tmp" "$3"
  chmod 0600 "$3"
}
addr_current() { # KEY FILE -> value, also under its name from before the rename (install.sh sets the prefix)
  local v
  [ -f "$2" ] || return 0
  v="$(env_get "$1" "$2")"
  if [ -z "$v" ] && [ -n "${LEGACY_ENV_PREFIX:-}" ]; then v="$(env_get "$LEGACY_ENV_PREFIX${1#ZTR_}" "$2")"; fi
  printf '%s\n' "$v"
}

# --- reading an address -----------------------------------------------------------------------------
ADDR_ERROR="" # why the last addr_* call refused, one line that says what to do

addr_is_ipv4() {
  printf '%s\n' "$1" | awk -F. 'NF != 4 { exit 1 } { for (i = 1; i <= 4; i++) if ($i !~ /^[0-9]+$/ || $i > 255) exit 1 }'
}
addr_is_ip() { case "$1" in *:*) return 0 ;; *) addr_is_ipv4 "$1" ;; esac; }
addr_is_loopback_ip() { case "$1" in 127.*|::1) return 0 ;; *) return 1 ;; esac; }
addr_is_private_ip() { # an address the internet cannot reach
  case "$1" in
    0.*|10.*|127.*|169.254.*|192.168.*|::1|[Ff][CcDd]??:*|[Ff][Ee][89AaBb]?:*) return 0 ;;
    172.1[6-9].*|172.2[0-9].*|172.3[01].*) return 0 ;;
    100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*) return 0 ;;
    *) return 1 ;;
  esac
}
addr_is_local() { case "$1" in localhost|127.0.0.1) return 0 ;; *) return 1 ;; esac; }
addr_is_port() { case "$1" in ''|0*|*[!0-9]*|??????*) return 1 ;; *) [ "$1" -le 65535 ] ;; esac; }
addr_sslip_ip() { # HOST -> the IPv4 address inside <ip>.sslip.io ('' when it is another name)
  local ip
  case "$1" in *.sslip.io) ;; *) return 0 ;; esac
  ip="$(printf '%s\n' "${1%.sslip.io}" | sed -n 's/^\(.*[.-]\)\{0,1\}\([0-9]\{1,3\}\)[.-]\([0-9]\{1,3\}\)[.-]\([0-9]\{1,3\}\)[.-]\([0-9]\{1,3\}\)$/\2.\3.\4.\5/p')"
  if [ -n "$ip" ] && addr_is_ipv4 "$ip"; then printf '%s\n' "$ip"; fi
}
addr_expand() { # VALUE HTTP_PORT -> the short form `localhost[:port]` written out as http://localhost:<port>
  case "$1" in
    localhost) echo "http://localhost:${2:-8080}" ;;
    localhost:*) echo "http://$1" ;;
    *) printf '%s\n' "$1" ;;
  esac
}
addr_split() { # ADDRESS -> ADDR_SCHEME ADDR_HOST ADDR_PORT ('' when not given)
  local rest
  ADDR_ERROR=""; ADDR_PORT=""
  rest="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  case "$rest" in
    http://*) ADDR_SCHEME=http; rest="${rest#http://}" ;;
    https://*) ADDR_SCHEME=https; rest="${rest#https://}" ;;
    *://*) ADDR_ERROR="$1 is not a web address. Give a domain such as ztr.example.com."; return 1 ;;
    *) ADDR_SCHEME=https ;;
  esac
  rest="${rest%/}"
  case "$rest" in
    \[*\]) ADDR_HOST="${rest#\[}"; ADDR_HOST="${ADDR_HOST%\]}" ;;
    \[*\]:*) ADDR_PORT="${rest##*\]:}"; ADDR_HOST="${rest#\[}"; ADDR_HOST="${ADDR_HOST%%\]*}" ;;
    *:*:*) ADDR_HOST="$rest" ;;
    *:*) ADDR_HOST="${rest%:*}"; ADDR_PORT="${rest##*:}"
      addr_is_port "$ADDR_PORT" || { ADDR_ERROR="$1 has a port that is not a number from 1 to 65535."; return 1; } ;;
    *) ADDR_HOST="$rest" ;;
  esac
  if [ -n "$ADDR_PORT" ] && ! addr_is_port "$ADDR_PORT"; then
    ADDR_ERROR="$1 has a port that is not a number from 1 to 65535."; return 1
  fi
  addr_is_ip "$ADDR_HOST" && return 0
  if ! printf '%s\n' "$ADDR_HOST" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$'; then
    ADDR_ERROR="$1 is not an address ZTR can use. Give only the name, without a path: for example ztr.example.com."
    return 1
  fi
}

# Works out every setting that belongs to an address, or refuses it (returns 1, reason in ADDR_ERROR).
# Results: ADDR_URL (the public origin), ADDR_SITE (what Caddy serves), ADDR_HTTP and ADDR_HTTPS (host
# ports), ADDR_BIND ('' = every interface). KEEP_* are the ports of the current install, used when neither
# the address nor a flag names one.
addr_plan() { # ADDRESS BEHIND_PROXY(0|1) HTTP_PORT HTTPS_PORT [KEEP_HTTP KEEP_HTTPS]
  local address="$1" proxy="$2" http="$3" https="$4" keep_http="${5:-}" keep_https="${6:-}" p
  addr_split "$address" || return 1
  for p in "$http" "$https"; do
    if [ -n "$p" ] && ! addr_is_port "$p"; then ADDR_ERROR="$p is not a port: use a number from 1 to 65535."; return 1; fi
  done

  if [ "$proxy" = 1 ]; then
    if [ -n "$http$https" ]; then
      ADDR_ERROR="--http-port and --https-port do not go with --behind-proxy: the proxy in front owns the public ports."; return 1
    fi
    if addr_is_local "$ADDR_HOST"; then
      ADDR_ERROR="--behind-proxy needs the public name: pass --address <domain>"; return 1
    fi
    case "$ADDR_HOST" in *:*) p="[$ADDR_HOST]" ;; *) p="$ADDR_HOST" ;; esac
    ADDR_URL="https://$p${ADDR_PORT:+:$ADDR_PORT}"
    ADDR_URL="${ADDR_URL%:443}"
    ADDR_SITE="http://:8088"; ADDR_HTTP=""; ADDR_HTTPS=""; ADDR_BIND=""
    return 0
  fi

  if ! addr_is_local "$ADDR_HOST"; then
    if addr_is_ip "$ADDR_HOST"; then
      if addr_is_loopback_ip "$ADDR_HOST"; then p="Use http://localhost:8080 for this computer."
      elif addr_is_private_ip "$ADDR_HOST" || ! addr_is_ipv4 "$ADDR_HOST"; then p="Use a domain that points to this server, or http://localhost:8080 for this computer only."
      else p="Use $ADDR_HOST.sslip.io instead: it leads to the same server and gets a real certificate."; fi
      if [ "$ADDR_SCHEME" = http ]; then ADDR_ERROR="$address cannot work: signing in and assistants need https on a public address. $p"
      else ADDR_ERROR="$address cannot work: a bare IP address gets no certificate that browsers and assistants trust. $p"; fi
      return 1
    fi
    if [ "$ADDR_SCHEME" = http ]; then
      ADDR_ERROR="$address cannot work: signing in and assistants need https on a public address, and ZTR does not start without it. Use $ADDR_HOST (the certificate is free and automatic), or http://localhost:8080 for this computer only."
      return 1
    fi
    case "$ADDR_HOST" in
      *.localhost) ADDR_ERROR="$ADDR_HOST only exists on this computer. Use http://localhost:8080."; return 1 ;;
      *.*[a-z]*) ;;
      *) ADDR_ERROR="$ADDR_HOST is not a full domain name. Use one such as ztr.example.com, or http://localhost:8080 for this computer only."; return 1 ;;
    esac
    p="$(addr_sslip_ip "$ADDR_HOST")"
    if [ -n "$p" ] && addr_is_private_ip "$p"; then
      ADDR_ERROR="$ADDR_HOST cannot work: $p is a private address, so no certificate can be issued. Use the server's public IP address, a domain, or http://localhost:8080 for this computer only."
      return 1
    fi
  elif [ "$ADDR_SCHEME:$ADDR_HOST" = https:127.0.0.1 ]; then
    ADDR_ERROR="$address cannot work: a bare IP address gets no certificate that browsers and assistants trust. Use http://localhost:8080 for this computer."
    return 1
  fi

  if [ "$ADDR_SCHEME" = http ]; then p="$http"; else p="$https"; fi
  if [ -n "$ADDR_PORT" ] && [ -n "$p" ] && [ "$ADDR_PORT" != "$p" ]; then
    ADDR_ERROR="$address says port $ADDR_PORT, but --$ADDR_SCHEME-port says $p. Give only one of them."; return 1
  fi
  if [ "$ADDR_SCHEME" = http ]; then
    ADDR_HTTP="${ADDR_PORT:-${http:-80}}"
    # Nothing answers on the https port of an http address; 8443 leaves 443 alone.
    ADDR_HTTPS="$https"
    if [ -z "$ADDR_HTTPS" ]; then if [ "$ADDR_HTTP" = 8443 ]; then ADDR_HTTPS=8444; else ADDR_HTTPS=8443; fi; fi
    p="$ADDR_HTTP"; [ "$p" != 80 ] || p=""
  else
    ADDR_HTTPS="${ADDR_PORT:-${https:-${keep_https:-443}}}"
    ADDR_HTTP="${http:-${keep_http:-80}}"
    p="$ADDR_HTTPS"; [ "$p" != 443 ] || p=""
  fi
  if [ "$ADDR_HTTP" = "$ADDR_HTTPS" ]; then
    ADDR_ERROR="The http port and the https port are both $ADDR_HTTP. Choose two different ports with --http-port and --https-port."; return 1
  fi
  if addr_is_local "$ADDR_HOST"; then
    ADDR_BIND=127.0.0.1
  else
    ADDR_BIND=""
    if [ "$ADDR_HTTP" != 80 ] && [ "$ADDR_HTTPS" != 443 ]; then
      ADDR_ERROR="$ADDR_HOST gets its certificate through port 80 or port 443, and neither is used (http $ADDR_HTTP, https $ADDR_HTTPS). Keep one of them, or put ZTR behind the web server that has them: ./install.sh --behind-proxy --address $ADDR_HOST"
      return 1
    fi
  fi
  ADDR_URL="$ADDR_SCHEME://$ADDR_HOST${p:+:$p}"
  if [ "$ADDR_SCHEME" = http ]; then ADDR_SITE="$ADDR_URL"; else ADDR_SITE="$ADDR_HOST${p:+:$p}"; fi
}

addr_url_for_ports() { # URL HTTP_PORT HTTPS_PORT -> URL without the port that a flag is about to replace
  case "$1" in
    http://*) if [ -n "$2" ]; then printf '%s\n' "$1" | sed 's|^\(http://[^/]*\):[0-9]*/*$|\1|'; return; fi ;;
    https://*) if [ -n "$3" ]; then printf '%s\n' "$1" | sed 's|^\(https://[^/]*\):[0-9]*/*$|\1|'; return; fi ;;
  esac
  printf '%s\n' "$1"
}

# Domains the install answered to before and still should, for ZTR_SITE_ADDRESS (it takes a list).
addr_with_old_names() { # NEW_SITE CURRENT_SITE -> NEW_SITE[, old...]
  local new="$1" out="$1" t host port new_port=""
  case "$new" in http://*|localhost|localhost:*) printf '%s\n' "$new"; return ;; *:*) new_port="${new##*:}" ;; esac
  for t in $(printf '%s' "$2" | tr ',' ' '); do
    t="${t#https://}"; t="${t%/}"; host="${t%:*}"; port=""
    case "$t" in http://*|:*|*\**|\[*|localhost|localhost:*) continue ;; *:*) port="${t##*:}" ;; esac
    if addr_is_ip "$host" || [ "$t" = "$new" ] || [ "${port:-443}" != "${new_port:-443}" ]; then continue; fi
    out="$out, $t"
  done
  printf '%s\n' "$out"
}

# --- checks -----------------------------------------------------------------------------------------
addr_own_ips() { # this machine's own addresses, one per line
  if command -v ip >/dev/null 2>&1; then
    ip -o addr show scope global 2>/dev/null | awk '{ split($4, a, "/"); print a[1] }'
  elif command -v ifconfig >/dev/null 2>&1; then
    ifconfig 2>/dev/null | awk '$1 == "inet" || $1 == "inet6" { sub(/^addr:/, "", $2); sub(/%.*/, "", $2); print $2 }' \
      | grep -Eiv '^(127\.|::1$|fe[89ab])' || true
  fi
}
addr_public_ip() { # the first public IPv4 address of this machine ('' behind a router or a cloud network)
  local ip
  for ip in $(addr_own_ips); do
    if addr_is_ipv4 "$ip" && ! addr_is_private_ip "$ip"; then printf '%s\n' "$ip"; return 0; fi
  done
}
addr_lookup() { # HOST -> its addresses, one per line; returns 1 when no lookup tool exists
  if command -v getent >/dev/null 2>&1; then getent ahosts "$1" 2>/dev/null | awk '!seen[$1]++ { print $1 }' || true
  elif command -v dscacheutil >/dev/null 2>&1; then dscacheutil -q host -a name "$1" 2>/dev/null | awk '/^ip(v6)?_address:/ { print $2 }' || true
  elif command -v dig >/dev/null 2>&1; then { dig +short "$1" A; dig +short "$1" AAAA; } 2>/dev/null | grep -E '^[0-9a-fA-F.:]+$' | grep -v '\.$' || true
  else return 1; fi
}
# Does HOST lead to this machine? Returns 1 with ADDR_ERROR when it surely does not; ADDR_NOTE holds a
# warning when it cannot be told from here (a server whose public address belongs to a router).
addr_check_points_here() { # HOST
  local host="$1" ips own mine ip o here="" other="" unsure="" family public
  ADDR_ERROR=""; ADDR_NOTE=""
  own="$(addr_own_ips)"
  mine="$(addr_public_ip)"
  ips="$(addr_sslip_ip "$host")"
  if [ -z "$ips" ] && ! ips="$(addr_lookup "$host")"; then
    ADDR_NOTE="could not look up $host here. Make sure it points to this server."; return 0
  fi
  if [ -z "$ips" ]; then
    ADDR_ERROR="$host leads nowhere yet: DNS has no address for it. Add an A record for it that points to ${mine:-the public IP address of this server}, wait a few minutes and run this again."
    return 1
  fi
  if [ -z "$own" ]; then
    ADDR_NOTE="could not read this machine's own addresses. Make sure $host points to this server."; return 0
  fi
  for ip in $ips; do
    if addr_is_loopback_ip "$ip"; then unsure="$ip"; continue; fi
    family=v4; case "$ip" in *:*) family=v6 ;; esac
    public=0
    for o in $own; do
      if [ "$o" = "$ip" ]; then here="$ip"; continue 2; fi
      case "$family:$o" in v4:*:*) ;; v6:*:*|v4:*) addr_is_private_ip "$o" || public=1 ;; esac
    done
    if [ "$public" = 1 ] || addr_is_private_ip "$ip"; then other="${other:-$ip}"; else unsure="$ip"; fi
  done
  if [ -n "$here" ]; then
    [ -z "$other" ] || ADDR_NOTE="$host also points to $other, which is not this server. Remove that DNS record, or the certificate can fail."
    return 0
  fi
  if [ -n "$unsure" ]; then
    ADDR_NOTE="could not check that $host ($unsure) leads here, because this machine does not have that address itself (a router or a cloud network may). Make sure ports 80 and 443 reach this machine."
    return 0
  fi
  if [ -n "$(addr_sslip_ip "$host")" ]; then
    ADDR_ERROR="$host leads to $other, not to this server.${mine:+ Use $mine.sslip.io.}"
  else
    ADDR_ERROR="$host points to $other, not to this server${mine:+ ($mine)}. Change its DNS record${mine:+ to $mine}, wait a few minutes and run this again. If a proxy in front of this server answers for it, run ./install.sh --behind-proxy --address $host; if Cloudflare does, set the record to \"DNS only\"."
  fi
  return 1
}

addr_port_taken() { # PORT BIND PROJECT: true when something else has it; ADDR_HOLDER says what, if known
  local port="$1" bind="$2" project="$3" rows
  ADDR_HOLDER="another program"
  # Docker first: it can publish a port without a listening program, and our own stack may hold it.
  rows="$(docker ps --filter "publish=$port" --format '{{.Label "com.docker.compose.project"}}|{{.Names}}' 2>/dev/null || true)"
  if [ -n "$rows" ]; then
    case "
$rows" in *"
$project|"*) return 1 ;; esac
    ADDR_HOLDER="the container ${rows#*|}"; ADDR_HOLDER="${ADDR_HOLDER%%
*}"
    return 0
  fi
  if command -v ss >/dev/null 2>&1; then rows="$(ss -ltnp 2>/dev/null | awk '{ print $4, $6 }' || true)"
  elif command -v lsof >/dev/null 2>&1; then rows="$(lsof -nP "-iTCP:$port" -sTCP:LISTEN 2>/dev/null | awk 'NR > 1 { print $9, "((\"" $1 "\"" }' || true)"
  else return 1; fi
  rows="$(printf '%s\n' "$rows" | awk -v p="$port" -v bind="$bind" '
    { a = $1; if (!match(a, /:[0-9]+$/)) next
      if (substr(a, RSTART + 1) != p) next
      a = substr(a, 1, RSTART - 1)
      if (bind != "" && a != "*" && a != "0.0.0.0" && a != "[::]" && a != bind) next
      print "x" $2; exit }')"
  [ -n "$rows" ] || return 1
  case "$rows" in *'(("'*) rows="${rows#*\"}"; ADDR_HOLDER="${rows%%\"*}" ;; esac
  return 0
}
addr_port_problem() { # http|https PORT BIND PROJECT HOST -> one line when the port is taken, else nothing
  addr_port_taken "$2" "$3" "$4" || return 0
  if [ -n "$3" ]; then echo "port $2 is already used by $ADDR_HOLDER. Stop that, or choose another port: --$1-port <number>"
  else echo "port $2 is already used by $ADDR_HOLDER. Stop that, choose another port (--$1-port <number>), or if it is a web server that stays, put ZTR behind it: ./install.sh --behind-proxy --address ${5:-<domain>}"; fi
}

# --- writing it -------------------------------------------------------------------------------------
# Writes the planned address into FILE in one step (all keys or none) and prints each change; with DRY=1
# it only prints. Behind a proxy ZTR_SITE_ADDRESS and the ports are not touched.
addr_write() { # FILE BEHIND_PROXY DRY [FORGET_OLD]
  local file="$1" proxy="$2" dry="$3" forget="${4:-0}" work="" k v keys="ZTR_BASE_URL ZTR_WEB_ORIGIN"
  local http="$ADDR_HTTP" https="$ADDR_HTTPS" site="$ADDR_SITE"
  if [ "$proxy" != 1 ]; then
    keys="ZTR_SITE_ADDRESS $keys ZTR_HTTP_PORT ZTR_HTTPS_PORT ZTR_BIND_ADDRESS"
    [ "$forget" = 1 ] || site="$(addr_with_old_names "$ADDR_SITE" "$(addr_current ZTR_SITE_ADDRESS "$file")")"
  fi
  [ "$http" != 80 ] || http=""
  [ "$https" != 443 ] || https=""
  for k in $keys; do
    case "$k" in
      ZTR_SITE_ADDRESS) v="$site" ;;
      ZTR_BASE_URL|ZTR_WEB_ORIGIN) v="$ADDR_URL" ;;
      ZTR_HTTP_PORT) v="$http" ;;
      ZTR_HTTPS_PORT) v="$https" ;;
      ZTR_BIND_ADDRESS) v="$ADDR_BIND" ;;
    esac
    [ "$(addr_current "$k" "$file")" != "$v" ] || continue
    if [ "$dry" = 1 ]; then echo "    would set $k=$v"; continue; fi
    if [ -z "$work" ]; then work="$(mktemp "$file.XXXXXX")"; chmod 0600 "$work"; cat "$file" >"$work"; fi
    env_set "$k" "$v" "$work"
    echo "    set $k=$v"
  done
  [ -z "$work" ] || mv "$work" "$file"
}

addr_change_warning() { # OLD_URL NEW_URL BEHIND_PROXY FORGET_OLD: what a new address breaks
  local old="${1#*://}"
  echo "    The address changes from $1 to $2:"
  echo "    - Assistants must reconnect: give each one the new address $2/mcp."
  case "$1" in
    http://*|https://localhost|https://localhost:*) return 0 ;;
  esac
  if [ "$3" = 1 ]; then
    echo "    - Unsubscribe links in messages you already sent use $old. Keep that name on your proxy: they stop working if it goes away."
  elif [ "$4" = 1 ] || ! addr_answers_to "$old"; then
    echo "    - Unsubscribe links in messages you already sent use $old and stop working now."
  else
    echo "    - Unsubscribe links in messages you already sent use $old. ZTR still answers there, but they stop working if that name goes away: keep it pointing to this server."
  fi
  echo "    - Mailboxes signed in with Google or Microsoft, and services that send ZTR events, need the new address in their settings."
}
addr_answers_to() { # NAME[:PORT]: would the planned site still serve it?
  [ "$(addr_with_old_names "$ADDR_SITE" "$1")" != "$ADDR_SITE" ]
}

# --- deploy/address.sh set ----------------------------------------------------------------------------
addr_main() {
  set -euo pipefail
  local here dir file address="" http="" https="" dry=0 restart=1 forget=0 proxy=0 project cur host line bad=0
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  case "${1:-}" in
    set) shift ;;
    -h|--help) sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; return 0 ;;
    *) echo "usage: deploy/address.sh set <address> (see --help)" >&2; return 2 ;;
  esac
  while [ $# -gt 0 ]; do
    case "$1" in
      --http-port|--https-port)
        [ -n "${2:-}" ] || { echo "address.sh: $1 needs a value" >&2; return 2; }
        if [ "$1" = --http-port ]; then http="$2"; else https="$2"; fi; shift 2 ;;
      --http-port=*) http="${1#*=}"; shift ;;
      --https-port=*) https="${1#*=}"; shift ;;
      --forget-old) forget=1; shift ;;
      --no-restart) restart=0; shift ;;
      --dry-run) dry=1; shift ;;
      -h|--help) addr_main --help; return 0 ;;
      -*) echo "address.sh: unknown option $1 (see --help)" >&2; return 2 ;;
      *) [ -z "$address" ] || { echo "address.sh: give one address, not two" >&2; return 2; }
        address="$1"; shift ;;
    esac
  done
  [ -n "$address" ] || { echo "address.sh: which address? For example: deploy/address.sh set ztr.example.com" >&2; return 2; }
  dir="${ZTR_DEPLOY_DIR:-$here}"
  file="$dir/.env"
  [ -f "$file" ] || { echo "address.sh: ZTR is not installed here ($file is missing). Run ./install.sh --address $address" >&2; return 1; }

  case "$(env_get COMPOSE_FILE "$file")" in *docker-compose.behind-proxy.yml*) proxy=1 ;; esac
  project="${COMPOSE_PROJECT_NAME:-$(env_get COMPOSE_PROJECT_NAME "$file")}"; project="${project:-ztr-stack}"
  cur="$(env_get ZTR_BASE_URL "$file")"; cur="${cur%/}"
  address="$(addr_expand "$address" "$http")"
  local keep_http="" keep_https=""
  if ! addr_url_is_local_http "$cur"; then keep_http="$(env_get ZTR_HTTP_PORT "$file")"; keep_https="$(env_get ZTR_HTTPS_PORT "$file")"; fi
  if ! addr_plan "$address" "$proxy" "$http" "$https" "$keep_http" "$keep_https"; then
    echo "address.sh: $ADDR_ERROR" >&2; return 2
  fi
  host="$ADDR_HOST"

  if [ "$proxy" != 1 ]; then
    if ! addr_is_local "$host" && [ "$ADDR_URL" != "$cur" ]; then
      if ! addr_check_points_here "$host"; then echo "address.sh: $ADDR_ERROR" >&2; bad=1
      elif [ -n "$ADDR_NOTE" ]; then echo "    warning: $ADDR_NOTE"; fi
    fi
    for line in "http $ADDR_HTTP" "https $ADDR_HTTPS"; do
      line="$(addr_port_problem "${line% *}" "${line#* }" "$ADDR_BIND" "$project" "$host")"
      [ -z "$line" ] || { echo "address.sh: $line" >&2; bad=1; }
    done
  fi
  if [ "$bad" = 1 ]; then echo "address.sh: nothing was changed." >&2; return 1; fi

  line="$(addr_write "$file" "$proxy" "$dry" "$forget")"
  if [ -z "$line" ]; then echo "The address is already $ADDR_URL. Nothing was changed."; return 0; fi
  printf '%s\n' "$line"
  if [ -n "$cur" ] && [ "$cur" != "$ADDR_URL" ]; then addr_change_warning "$cur" "$ADDR_URL" "$proxy" "$forget"; fi
  if [ "$dry" = 1 ]; then echo "dry-run: nothing was changed."; return 0; fi

  # Docker Compose would prefer a value from this shell over the file.
  unset ZTR_SITE_ADDRESS ZTR_BASE_URL ZTR_WEB_ORIGIN ZTR_HTTP_PORT ZTR_HTTPS_PORT ZTR_BIND_ADDRESS ZTR_CORE_MEMORY_MB
  set -- -f "$here/docker-compose.yml"
  [ "$proxy" != 1 ] || set -- "$@" -f "$here/docker-compose.behind-proxy.yml"
  set -- "$@" --env-file "$file"
  if [ "$restart" = 1 ] && [ -n "$(docker compose "$@" ps -q core 2>/dev/null || true)" ]; then
    docker compose "$@" up -d || { echo "address.sh: the address is saved, but the restart failed. Run: docker compose $* up -d" >&2; return 1; }
    echo "The address is now $ADDR_URL."
  else
    echo "Saved. The new address $ADDR_URL is used from the next start: docker compose $* up -d"
  fi
}
addr_url_is_local_http() { case "$1" in http://localhost|http://localhost:*|http://127.0.0.1|http://127.0.0.1:*) return 0 ;; *) return 1 ;; esac; }

if [ "${BASH_SOURCE[0]}" = "$0" ]; then addr_main "$@"; exit $?; fi
