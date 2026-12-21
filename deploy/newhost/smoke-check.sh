#!/usr/bin/env bash
# Leeway new host: smoke check. Read-only: it changes nothing, restarts nothing, prints no secret.
#
#   sudo /opt/leeway/bin/smoke-check.sh            the public site over HTTPS (after DNS points here)
#   sudo /opt/leeway/bin/smoke-check.sh --local    the same routes on 127.0.0.1:8081 with Host: leeway.icu (before DNS)
#   options: --host NAME (default leeway.icu), --no-bot (skip the Telegram getMe call)
#
# Root is needed to read the env files (the bot token for getMe, the proxy secrets for the match check). The token is
# handed to curl as a config file on stdin (curl -K -), never on a command line and never on disk. Exit status: the number of failures.
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
. "$HERE/lib.sh"
load_conf

HOST=leeway.icu
LOCAL=0
BOT=1
while [ $# -gt 0 ]; do
  case "$1" in
    --local) LOCAL=1; shift ;;
    --host) HOST=${2:?}; shift 2 ;;
    --no-bot) BOT=0; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) die "unknown option $1" ;;
  esac
done
need_root

FAIL=0
WARNS=0
ok() { printf '  ok    %s\n' "$*"; }
bad() { printf '  FAIL  %s\n' "$*"; FAIL=$((FAIL + 1)); }
soft() { printf '  warn  %s\n' "$*"; WARNS=$((WARNS + 1)); }

if [ "$LOCAL" = 1 ]; then
  BASE=http://127.0.0.1:8081
  CURL=(curl -sS --max-time 20 -H "Host: $HOST")
else
  BASE=https://$HOST
  CURL=(curl -sS --max-time 20)
fi
# code PATH [curl args...]: the HTTP status of BASE+PATH
code() { local p=$1; shift; "${CURL[@]}" -o /dev/null -w '%{http_code}' "$@" "$BASE$p" 2>/dev/null || echo 000; }
body() { local p=$1; shift; "${CURL[@]}" "$@" "$BASE$p" 2>/dev/null; }
expect() { # expect WANT PATH [label] [curl args...]
  local want=$1 p=$2 label=${3:-$2} got; shift 3 2>/dev/null || shift $#
  got=$(code "$p" "$@")
  case " $want " in
    *" $got "*|*" ${got%??}xx "*) ok "$label -> $got" ;;
    *) bad "$label -> $got (want $want)" ;;
  esac
}

echo "Leeway smoke check: $BASE (host $HOST)$( [ "$LOCAL" = 1 ] && echo ', local listener')"

echo "[containers]"
check_container() { # name, required(1/0)
  local st health
  st=$(docker inspect -f '{{.State.Status}}' "$1" 2>/dev/null || echo missing)
  health=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$1" 2>/dev/null || echo none)
  if [ "$st" = running ] && [ "$health" = healthy ]; then ok "$1 running (healthy)"
  elif [ "$st" = running ] && [ "$health" = none ]; then ok "$1 running"
  elif [ "$st" = running ] && [ "$health" = starting ]; then soft "$1 running, health still starting: run again in a minute"
  elif [ "$2" = 1 ]; then bad "$1: $st / health $health"
  else soft "$1: $st (optional)"; fi
}
check_container leeway-web-1 1
check_container leeway-agent-files-1 1
check_container leeway-goaccess-1 1
if crew_token_set; then check_container leeway-crew 1; else soft "leeway-crew not expected yet: no bot token in $CREW_DIR/bot.env"; fi
[ "$WITH_OPS" = 1 ] && check_container leeway-ops 0
if docker inspect leeway-probot >/dev/null 2>&1; then bad "leeway-probot exists: only leeway-crew may poll the bot token (remove it)"; fi

echo "[site]"
expect 200 / "/"
expect 404 /no-such-page-smoke "/no-such-page-smoke (404)"
if grep -qi '<title>' <<<"$(body /no-such-page-smoke)"; then ok "404 serves the site's 404.html"; else bad "404 page has no <title>"; fi
expect 200 /crew/join.html
expect 200 /crew.html
expect 200 /token.html
expect 200 /api/supply/circulating.txt "/api/supply/circulating.txt (CoinGecko/CMC endpoint)"
expect 200 /agent/smoke-check-none "/agent/<name> (pretty URL -> agent/index.html)"
expect 404 /agent/smoke-check-none.json "/agent/<name>.json (agent-files, nothing published under that name)"
expect 404 /agent/badge/smoke-check-none.svg "/agent/badge/<name>.svg"
if [ -e "$CADDY_D/routes-stats.caddy" ]; then expect 401 /_stats/ "/_stats/ (basic auth)"; else soft "/_stats/ not configured (stats-password.sh)"; fi

echo "[crew API]"
if crew_token_set; then
  H=$(body /api/crew/health)
  case "$H" in *'"ok":true'*) ok "/api/crew/health: $(printf '%s' "$H" | head -c 120)" ;; *) bad "/api/crew/health: $(printf '%s' "$H" | head -c 120)" ;; esac
  expect 4xx /api/crew/nonce "POST /api/crew/nonce without Origin (refused)" -X POST -H 'content-type: application/json' -d '{}'
else
  expect "502 503 504" /api/crew/health "/api/crew/health (crew not started yet: Caddy answers, upstream down)"
fi
if [ "$WITH_OPS" = 1 ]; then
  H=$(body /api/health)
  case "$H" in *'"ok":true'*) ok "/api/health (Leeway Ops)" ;; *) soft "/api/health (Leeway Ops): $(printf '%s' "$H" | head -c 80)" ;; esac
fi

if [ "$LOCAL" = 0 ]; then
  echo "[TLS and redirects]"
  # shellcheck disable=SC2016
  V=$(curl -sS --max-time 20 -o /dev/null -w '%{ssl_verify_result} %{http_version}' "https://$HOST/" 2>/dev/null || echo "x x")
  [ "${V%% *}" = 0 ] && ok "certificate verifies for $HOST (HTTP/${V##* })" || bad "certificate for $HOST does not verify ($V)"
  L=$(curl -sS --max-time 20 -o /dev/null -w '%{http_code} %{redirect_url}' "https://www.$HOST/smoke?x=1" 2>/dev/null || echo 000)
  case "$L" in 301*"https://$HOST/smoke?x=1"|308*"https://$HOST/smoke?x=1") ok "www.$HOST -> $L" ;; *) bad "www.$HOST redirect: $L" ;; esac
  L=$(curl -sS --max-time 20 -o /dev/null -w '%{http_code} %{redirect_url}' "http://$HOST/" 2>/dev/null || echo 000)
  case "$L" in 30[178]*"https://$HOST/") ok "http -> https ($L)" ;; *) bad "http redirect: $L" ;; esac
  for d in "$HOST" "www.$HOST"; do
    A=$(getent ahostsv4 "$d" | awk 'NR == 1 { print $1 }')
    note "DNS $d -> ${A:-nothing}"
  done
fi

echo "[secrets and files]"
for f in "$CREW_DIR/crew.env" "$CREW_DIR/bot.env" "$LEEWAY_DIR/caddy.env"; do
  if [ -e "$f" ]; then
    m=$(stat -c '%U:%G %a' "$f"); [ "$m" = "root:root 600" ] && ok "$f $m" || bad "$f is $m (want root:root 600)"
  else bad "$f missing"; fi
done
for k in CREW_PROXY_SECRET CREW_ALERTS_FEED_KEY CREW_LEDGER_KEY; do
  n=$(env_count "$CREW_DIR/crew.env" "$k")
  if env_has "$CREW_DIR/crew.env" "$k" && [ "$n" = 1 ]; then ok "crew.env $k set (once)"; else bad "crew.env $k: $n line(s), set=$(env_has "$CREW_DIR/crew.env" "$k" && echo yes || echo no)"; fi
done
env_has "$CREW_DIR/crew.env" CREW_OWNER_ID && ok "crew.env CREW_OWNER_ID set" || soft "crew.env CREW_OWNER_ID empty: no owner alarms, profiles cannot be approved"
TOK_FILES=0
env_has "$CREW_DIR/bot.env" CREW_BOT_TOKEN && TOK_FILES=$((TOK_FILES + 1))
env_has "$CREW_DIR/crew.env" CREW_BOT_TOKEN && TOK_FILES=$((TOK_FILES + 1))
[ "$TOK_FILES" -le 1 ] || soft "CREW_BOT_TOKEN is in both bot.env and crew.env (bot.env wins); drop it from crew.env"
# the proxy secret Caddy sends must be the one the crew service expects (compared here, never printed)
if [ "$(env_get "$CREW_DIR/crew.env" CREW_PROXY_SECRET | sha256sum)" = "$(env_get "$LEEWAY_DIR/caddy.env" CREW_PROXY_SECRET | sha256sum)" ]; then
  ok "caddy.env CREW_PROXY_SECRET matches crew.env"
else bad "caddy.env CREW_PROXY_SECRET differs from crew.env: rerun bootstrap.sh"; fi
if container_running leeway-web-1; then
  if docker exec leeway-web-1 sh -c '[ -n "$CREW_PROXY_SECRET" ]'; then ok "web container has CREW_PROXY_SECRET in its environment"
  else bad "web container has no CREW_PROXY_SECRET: docker compose -f $LEEWAY_DIR/docker-compose.yml up -d --force-recreate web"; fi
fi
for d in "$CREW_DATA" "$CREW_PUBLIC/agent"; do
  m=$(stat -c '%u:%g' "$d" 2>/dev/null || echo missing); [ "$m" = "$APP_UID:$APP_GID" ] && ok "$d owned $m" || bad "$d owned $m (want $APP_UID:$APP_GID)"
done

echo "[repository and pull gate]"
BADF=$(find "$REPO_DIR" ! -user "$DEPLOY_USER" -print -quit 2>/dev/null)
[ -z "$BADF" ] && ok "$REPO_DIR owned by $DEPLOY_USER" || bad "$REPO_DIR has files not owned by $DEPLOY_USER (first: $BADF)"
HEADL=$(sudo -u "$DEPLOY_USER" git -C "$REPO_DIR" log -1 --format='%h %cI %s' 2>/dev/null | cut -c1-90)
note "repo HEAD: $HEADL"
grep -q "^\*/10 .* $DEPLOY_USER .*pull-if-green.py" /etc/cron.d/leeway-site 2>/dev/null && ok "/etc/cron.d/leeway-site runs the gate as $DEPLOY_USER" || bad "/etc/cron.d/leeway-site missing or not as $DEPLOY_USER"
LAST=$(tail -n 1 "$LEEWAY_DIR/pull.log" 2>/dev/null)
note "pull.log last line: ${LAST:-(empty: no new commit on main since setup)}"

echo "[traffic report]"
for k in country asn; do
  f=$LEEWAY_DIR/geoip/dbip-$k-lite.mmdb
  if [ -s "$f" ]; then
    age=$(( ($(date +%s) - $(stat -c %Y "$f")) / 86400 ))
    [ "$age" -le 70 ] && ok "GeoIP $k database present (${age} days old)" || soft "GeoIP $k database is ${age} days old: sudo $LEEWAY_DIR/bin/geoip-update.sh"
  else soft "GeoIP $k database missing: the report has no countries/networks (sudo $LEEWAY_DIR/bin/geoip-update.sh)"; fi
done
grep -q 'geoip-update.sh' /etc/cron.d/leeway-geoip 2>/dev/null && ok "/etc/cron.d/leeway-geoip refreshes the databases monthly" || soft "/etc/cron.d/leeway-geoip missing (rerun bootstrap.sh)"
[ -x "$LEEWAY_DIR/bin/traffic-json.sh" ] && ok "bin/traffic-json.sh present (the owner's HQ reads it over SSH)" || soft "bin/traffic-json.sh missing (rerun bootstrap.sh)"

if [ "$BOT" = 1 ] && crew_token_set; then
  echo "[bot]"
  TOKFILE=$CREW_DIR/bot.env; env_has "$TOKFILE" CREW_BOT_TOKEN || TOKFILE=$CREW_DIR/crew.env
  # tg METHOD: the token reaches curl only as a config file on stdin (curl -K -), written by the printf builtin, so it is
  # never in a process's argv (ps) and never on disk
  tg() { printf 'url = "https://api.telegram.org/bot%s/%s"\nsilent\nmax-time = 20\n' "$(env_get "$TOKFILE" CREW_BOT_TOKEN)" "$1" | curl -K - 2>/dev/null; }
  R=$(tg getMe)
  U=$(printf '%s' "$R" | grep -oE '"username":"[^"]+"' | head -n 1)
  case "$R" in *'"ok":true'*) [ "$U" = '"username":"LeewayProBot"' ] && ok "getMe: @LeewayProBot" || bad "getMe answers for another bot: $U" ;; *) bad "getMe failed: $(printf '%s' "$R" | grep -oE '"description":"[^"]*"' | head -n 1)" ;; esac
  R=$(tg getWebhookInfo)
  case "$R" in *'"url":""'*) ok "no webhook set (polling works)" ;; *) bad "a webhook is set or the call failed: the crew service polls, see RUNBOOK (deleteWebhook)" ;; esac
  if container_running leeway-crew; then
    LOGS=$(docker logs --tail 400 leeway-crew 2>&1)
    grep -q 'polling' <<<"$LOGS" && ok "crew log: the bot is polling" || soft "crew log: no 'polling' line in the last 400 lines yet"
    grep -q 'Conflict' <<<"$LOGS" && bad "crew log mentions 409 Conflict: another process polls the token (the old host?)" || ok "no 409 Conflict in the crew log"
    n=$(grep -cE '[0-9]{8,}:[A-Za-z0-9_-]{30,}' <<<"$LOGS" || true)
    [ "$n" = 0 ] && ok "the token never appears in the crew log" || bad "something that looks like a bot token is in the crew log ($n lines)"
  fi
fi

echo
if [ "$FAIL" = 0 ]; then echo "RESULT: all checks passed ($WARNS warning(s))"; else echo "RESULT: $FAIL check(s) FAILED, $WARNS warning(s)"; fi
exit "$FAIL"
