# The questions ./install.sh asks a person in a terminal. install.sh sources this file, after
# deploy/address.sh; nothing runs then. Everything is written to stderr, so `./install.sh | tee log`
# still shows the questions. Keep it working with bash 3.2.

say() { printf '%s\n' "$*" >&2; }
ask() { # PROMPT -> ANSWER, without the spaces around it; the end of the input (Ctrl-D) stops the run
  printf '%s' "$1" >&2
  ANSWER=""
  read -r ANSWER || [ -n "$ANSWER" ] || stopped
}

ask_address() { # sets ADDRESS to one that works
  if [ "$BEHIND_PROXY" = 1 ]; then
    say "Which address does the web server in front pass on to ZTR? For example ztr.mysite.com"
    ask_domain
    return 0
  fi
  say "Where should ZTR live?"
  say "  1) At my own web address, like ztr.mysite.com  (best: any assistant can connect, and you can send email)"
  say "  2) On this server, without a web address yet   (assistants can connect; add an address before sending campaigns)"
  say "  3) Only on this computer, to try it            (only assistants on this computer can connect)"
  while :; do
    ask "[1] "
    case "$ANSWER" in
      ''|1) ask_domain; return 0 ;;
      2) ask_server_ip; return 0 ;;
      3) ADDRESS=localhost; return 0 ;;
      *) say "Type 1, 2 or 3. Enter alone means 1." ;;
    esac
  done
}

ask_domain() { # a name that leads here; Enter alone looks the last one up again
  local last=""
  while :; do
    ask "Which address?  "
    ANSWER="${ANSWER:-$last}"
    if [ -z "$ANSWER" ]; then say "Type the address, for example ztr.mysite.com"; continue; fi
    if ! addr_plan "$(addr_expand "$ANSWER" "$HTTP_PORT")" "$BEHIND_PROXY" "$HTTP_PORT" "$HTTPS_PORT"; then
      say "$ADDR_ERROR"
      continue
    fi
    if [ "$BEHIND_PROXY" = 1 ] || addr_is_local "$ADDR_HOST"; then break; fi
    if addr_check_points_here "$ADDR_HOST"; then
      if [ -n "$ADDR_NOTE" ]; then say "warning: $ADDR_NOTE"; else say "... it points to this server. Good."; fi
      ADDRESS_CHECKED="$ADDR_URL"
      break
    fi
    say "$ADDR_ERROR"
    last="$ANSWER"
    say "Press Enter to check $last again, or type another address."
  done
  ADDRESS="$ANSWER"
}

ask_server_ip() { # a server without a domain gets <its public IP address>.sslip.io
  local ip
  ip="$(addr_public_ip)"
  if [ -z "$ip" ]; then
    say "This server does not know its own public IP address. Your hosting company shows it."
    while :; do
      ask "Which IP address?  "
      ip="$ANSWER"
      if ! addr_is_ipv4 "$ip"; then say "Type four numbers with dots, for example 203.0.113.5"
      elif addr_plan "$ip.sslip.io" 0 "$HTTP_PORT" "$HTTPS_PORT"; then break
      else say "$ADDR_ERROR"; fi
    done
  fi
  ADDRESS="$ip.sslip.io"
  say "Your address will be https://$ADDRESS"
}

ask_start() { # the last question; everything before it only looked
  local get="download ZTR" ports http https where=""
  [ "$DOWNLOAD" = 1 ] || get="build ZTR on this machine, which can take a quarter of an hour or longer,"
  if [ "$PLANNED" = 1 ]; then http="$ADDR_HTTP"; https="$ADDR_HTTPS"; ports="$ADDR_BIND"
  else
    http="$(addr_current ZTR_HTTP_PORT "$ENV_FILE")"; https="$(addr_current ZTR_HTTPS_PORT "$ENV_FILE")"
    ports="$(addr_current ZTR_BIND_ADDRESS "$ENV_FILE")"
  fi
  [ -z "$ports" ] || where=" of this computer only"
  ports="use ports ${http:-80} and ${https:-443}$where"
  [ "$BEHIND_PROXY" != 1 ] || ports="open no port to the internet, because your own web server is in front of it"
  [ ! -f "$ENV_FILE" ] || say "ZTR was installed or started here before, for $CURRENT_URL. This continues it; its data and passwords stay."
  [ "$ADDRESS_CHANGES" != 1 ] || say "Its address changes to $ADDR_URL."
  while :; do
    ask "I will $get and $ports. Nothing is sent to anyone. Start? (Y/n) "
    case "$ANSWER" in
      ''|[Yy]|[Yy][Ee][Ss]) return 0 ;;
      [Nn]|[Nn][Oo]) die "nothing was changed." ;;
      *) say "Type y or n. Enter alone means yes." ;;
    esac
  done
}
