#!/usr/bin/env bash
# Leeway new host: restore state from a tarball made by export-old-host.sh (the old VPS came back) or by backup-crew.sh
# (this host's daily backup).
#
#   sudo /opt/leeway/bin/restore.sh /root/leeway-state.tgz [--force] [--take-old-token] [--no-start]
#
#   --force           replace crew data that this host already has (it is moved aside, never deleted; see the end)
#   --take-old-token  use the bot token from the tarball even when bot.env already has one (default: keep bot.env)
#   --no-start        leave leeway-crew stopped afterwards
#
# What it restores, when the tarball has it:
#   /var/lib/leeway-crew          members, linked wallets, passes, watches, agent alert feeds, the payment ledger,
#                                 the buy feed cursor and the chat guard state (crew.db, alerts-billing/, *.json)
#   /var/lib/leeway-crew-public   published agent profiles and badges (leeway.icu/agent/...)
#   /opt/leeway/crew/crew.env     the crew secrets that belong to that data (CREW_LEDGER_KEY, CREW_ALERTS_FEED_KEY,
#                                 CREW_PROXY_SECRET, CREW_OWNER_ID, PROBOT_BUY_*, PROBOT_GUARD_*); the token goes to bot.env
#   bot-only old host             PROBOT_TOKEN, PROBOT_BUY_*/PROBOT_GUARD_* and the polling offset + buy feed state,
#                                 exactly as the hand-over in docs/OPS-DEPLOY.md 2a.7
#   /var/lib/leeway-ops, ops.env  Leeway Ops, if it ran there
#   the /_stats password hash     from the old /opt/leeway/Caddyfile
#   access logs                   the old caddy-logs volume (masked IPs; Caddy deletes them after 30 days as usual)
# Never extracted over live data: the current directories are moved aside to <dir>.pre-restore-<time>.
set -euo pipefail
umask 077

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
. "$HERE/lib.sh"
load_conf
cd /

TARBALL=""
FORCE=0
TAKE_OLD_TOKEN=0
START=1
while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    --take-old-token) TAKE_OLD_TOKEN=1; shift ;;
    --no-start) START=0; shift ;;
    -h|--help) sed -n '2,26p' "$0"; exit 0 ;;
    -*) die "unknown option $1" ;;
    *) [ -z "$TARBALL" ] || die "one tarball only"; TARBALL=$1; shift ;;
  esac
done
need_root
[ -n "$TARBALL" ] && [ -r "$TARBALL" ] || die "usage: $0 TARBALL [--force] [--take-old-token] [--no-start]"
[ -d "$CREW_DIR" ] || die "run bootstrap.sh first"

TS=$(date -u +%Y%m%dT%H%M%SZ)

log "1/8 check the tarball"
# only regular files and directories, only Leeway's paths, no absolute paths, no '..'
BADLIST=$(tar -tvzf "$TARBALL" | awk '{ t = substr($1, 1, 1); if (t != "-" && t != "d") print "type " t ": " $NF }')
[ -z "$BADLIST" ] || die "the tarball holds links or special files, refused: $(printf '%s' "$BADLIST" | head -n 3)"
BADPATH=$(tar -tzf "$TARBALL" | sed 's#^\./##' | grep -vE '^$|^(MANIFEST\.txt|caddy-logs\.tgz|var/(lib/(leeway-crew|leeway-crew-public|leeway-probot|leeway-ops)(/.*)?|lib/?)|var/?|opt/?|opt/leeway/?|opt/leeway/(crew|probot|ops)/?|opt/leeway/(crew/(crew\.env|docker-compose\.yml)|probot/probot\.env|ops/ops\.env|Caddyfile|docker-compose\.yml)|opt/edge/?|opt/edge/sites/?|opt/edge/sites/leeway(-ops)?\.caddy|etc/?|etc/cron\.d/?|etc/cron\.d/leeway-site)$' || true)
[ -z "$BADPATH" ] || die "unexpected paths in the tarball, refused: $(printf '%s' "$BADPATH" | head -n 3)"
DOTDOT=$(tar -tzf "$TARBALL" | grep -cE '(^|/)\.\.(/|$)' || true)
[ "$DOTDOT" = 0 ] || die "'..' in a path, refused"

STAGE=/root/leeway-restore-$TS
install -d -m 700 -o root -g root "$STAGE"
tar -xzf "$TARBALL" -C "$STAGE" --no-same-owner
if [ -r "$STAGE/MANIFEST.txt" ]; then sed 's/^/    /' "$STAGE/MANIFEST.txt"; else warn "no MANIFEST.txt (not made by export-old-host.sh / backup-crew.sh?)"; fi
grep -q '^format=leeway-state-1$' "$STAGE/MANIFEST.txt" 2>/dev/null || warn "unknown format; continuing with what is there"

S_CREW=$STAGE/var/lib/leeway-crew
S_PUBLIC=$STAGE/var/lib/leeway-crew-public
S_PROBOT=$STAGE/var/lib/leeway-probot
S_OPS=$STAGE/var/lib/leeway-ops
S_CREWENV=$STAGE/opt/leeway/crew/crew.env
S_PROBOTENV=$STAGE/opt/leeway/probot/probot.env
S_OPSENV=$STAGE/opt/leeway/ops/ops.env

# The data this host has now: refuse to replace a crew database unless --force (it may hold members who linked their
# wallets and payments made since the move).
if [ -d "$S_CREW" ] || [ -d "$S_PROBOT" ]; then
  if [ -e "$CREW_DATA/crew.db" ] && [ "$FORCE" != 1 ]; then
    die "this host already has $CREW_DATA/crew.db (members and payments since the move). Rerun with --force: it is moved
       aside to $CREW_DATA.pre-restore-$TS, and the end of this script prints how to reconcile payments made here."
  fi
fi

log "2/8 stop leeway-crew (and leeway-ops) here"
[ -e "$CREW_DIR/docker-compose.yml" ] && compose_crew stop >/dev/null 2>&1 || true
[ -e "$OPS_DIR/docker-compose.yml" ] && compose_ops stop >/dev/null 2>&1 || true
container_running leeway-crew && die "leeway-crew is still running"

# move_in SRC DST: DST (if it has anything) goes to DST.pre-restore-TS, SRC takes its place
MOVED_ASIDE=()
move_in() {
  local src=$1 dst=$2
  if [ -e "$dst" ]; then
    if [ -n "$(ls -A "$dst" 2>/dev/null)" ]; then mv "$dst" "$dst.pre-restore-$TS"; MOVED_ASIDE+=("$dst.pre-restore-$TS")
    else rmdir "$dst"; fi
  fi
  mv "$src" "$dst"
}

log "3/8 crew data"
if [ -d "$S_CREW" ]; then
  move_in "$S_CREW" "$CREW_DATA"
  chown -R "$APP_UID:$APP_GID" "$CREW_DATA"; chmod 700 "$CREW_DATA"
  note "$CREW_DATA restored ($(du -sh "$CREW_DATA" | cut -f1)); -wal/-shm kept as they were (the export stopped the service)"
elif [ -d "$S_PROBOT" ]; then
  # the old host ran the bot-only service: the OPS-DEPLOY 2a.7 hand-over, into a fresh crew data dir
  [ -e "$CREW_DATA" ] && [ -n "$(ls -A "$CREW_DATA" 2>/dev/null)" ] && { mv "$CREW_DATA" "$CREW_DATA.pre-restore-$TS"; MOVED_ASIDE+=("$CREW_DATA.pre-restore-$TS"); }
  install -d -m 700 -o "$APP_UID" -g "$APP_GID" "$CREW_DATA"
  [ -r "$S_PROBOT/state.json" ] && install -m 600 -o "$APP_UID" -g "$APP_GID" "$S_PROBOT/state.json" "$CREW_DATA/probot-state.json"
  for f in buys.json buys-media.json; do
    [ -r "$S_PROBOT/$f" ] && install -m 600 -o "$APP_UID" -g "$APP_GID" "$S_PROBOT/$f" "$CREW_DATA/$f"
  done
  note "bot-only state handed over (polling offset as probot-state.json, buy feed state); no crew members to restore"
else
  note "no crew or bot state in the tarball"
fi

log "4/8 published agent profiles"
if [ -d "$S_PUBLIC" ]; then
  move_in "$S_PUBLIC" "$CREW_PUBLIC"
  install -d -m 755 "$CREW_PUBLIC/agent"
  chown -R "$APP_UID:$APP_GID" "$CREW_PUBLIC"
  find "$CREW_PUBLIC" -type d -exec chmod 755 {} + ; find "$CREW_PUBLIC" -type f -exec chmod 644 {} +
  note "$(find "$CREW_PUBLIC/agent" -maxdepth 1 -name '*.json' | wc -l) profile(s)"
else
  note "none in the tarball"
fi

log "5/8 secrets (moved file to file, never printed)"
# token_to_bot_env FILE VAR: the old token goes to bot.env unless bot.env already has one (then: kept, compared)
token_to_bot_env() {
  local f=$1 k=$2
  env_has "$f" "$k" || return 0
  if env_has "$CREW_DIR/bot.env" CREW_BOT_TOKEN && [ "$TAKE_OLD_TOKEN" != 1 ]; then
    if [ "$(env_get "$f" "$k" | sha256sum)" = "$(env_get "$CREW_DIR/bot.env" CREW_BOT_TOKEN | sha256sum)" ]; then
      note "bot token: the same as bot.env (kept)"
    else
      note "bot token: bot.env holds a DIFFERENT token than the old host; kept bot.env (--take-old-token to switch)"
    fi
  else
    env_get "$f" "$k" | env_put "$CREW_DIR/bot.env" CREW_BOT_TOKEN
    secure_file "$CREW_DIR/bot.env"
    note "bot token: taken from the old host into bot.env"
  fi
}
if [ -r "$S_CREWENV" ]; then
  cp -p "$CREW_DIR/crew.env" "$CREW_DIR/crew.env.pre-restore-$TS" 2>/dev/null && secure_file "$CREW_DIR/crew.env.pre-restore-$TS"
  token_to_bot_env "$S_CREWENV" CREW_BOT_TOKEN
  env_drop "$S_CREWENV" CREW_BOT_TOKEN
  cat "$S_CREWENV" > "$CREW_DIR/crew.env"; secure_file "$CREW_DIR/crew.env"
  note "crew.env: the old host's (its keys belong to the restored ledger and feeds); this host's copy: crew.env.pre-restore-$TS"
elif [ -r "$S_PROBOTENV" ]; then
  token_to_bot_env "$S_PROBOTENV" PROBOT_TOKEN
  # the buy feed and chat guard lines, under the same names (2a.7), without the one-shot backfill
  grep -E '^PROBOT_(BUY|GUARD)_[A-Z_]+=' "$S_PROBOTENV" | { grep -v '^PROBOT_BUY_BACKFILL_MINUTES=' || true; } | while IFS= read -r line; do
    k=${line%%=*}
    if env_has "$CREW_DIR/crew.env" "$k"; then note "$k: kept this host's value"; else printf '%s\n' "${line#*=}" | env_put "$CREW_DIR/crew.env" "$k"; note "$k: taken"; fi
  done || true
fi
if [ -r "$S_OPSENV" ]; then
  [ -d "$OPS_DIR" ] || install -d -m 755 "$OPS_DIR"
  [ -e "$OPS_DIR/ops.env" ] && cp -p "$OPS_DIR/ops.env" "$OPS_DIR/ops.env.pre-restore-$TS"
  cat "$S_OPSENV" > "$OPS_DIR/ops.env" 2>/dev/null || install -m 600 "$S_OPSENV" "$OPS_DIR/ops.env"
  secure_file "$OPS_DIR/ops.env"
  note "ops.env restored"
fi
if [ -d "$S_OPS" ]; then
  move_in "$S_OPS" "$OPS_DATA"; chown -R "$APP_UID:$APP_GID" "$OPS_DATA"; chmod 700 "$OPS_DATA"
  note "$OPS_DATA restored"
  [ "$WITH_OPS" = 1 ] || warn "Leeway Ops data restored, but this host runs without Ops: sudo bash $NEWHOST_DIR/bootstrap.sh --with-ops"
fi
# the tarball's copies of the secrets are not needed any more
for f in "$S_CREWENV" "$S_PROBOTENV" "$S_OPSENV"; do [ -e "$f" ] && shred -u "$f"; done

log "6/8 stats password and old routes"
OLD_WEB=$STAGE/opt/leeway/Caddyfile
TEMPLATE=$HERE/caddy.d/routes-stats.caddy.template
if [ -r "$OLD_WEB" ]; then
  HASH=$(grep -oE '^[[:space:]]*leeway[[:space:]]+\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}[[:space:]]*$' "$OLD_WEB" | awk '{ print $2 }' | head -n 1 || true)
  if [ -n "$HASH" ] && { [ ! -e "$CADDY_D/routes-stats.caddy" ] || [ "$FORCE" = 1 ]; }; then
    H="$HASH" awk '{ gsub(/__HASH__/, ENVIRON["H"]); print }' "$TEMPLATE" > "$CADDY_D/routes-stats.caddy"
    secure_file "$CADDY_D/routes-stats.caddy"
    note "/_stats/ password: the old one (hash from the old Caddyfile)"
  else
    if [ -n "$HASH" ]; then note "/_stats/: this host's password kept (--force takes the old one)"; else note "/_stats/: no hash in the old Caddyfile"; fi
  fi
fi
for f in "$STAGE/opt/edge/sites/leeway.caddy" "$STAGE/opt/edge/sites/leeway-ops.caddy"; do
  [ -r "$f" ] || continue
  note "routes in the old $(basename "$f") (compare with /opt/leeway/Caddyfile; secrets not shown):"
  grep -nE '^[[:space:]]*(@[a-z0-9_-]+|handle|reverse_proxy|redir|rewrite|[a-z0-9.*-]+\.[a-z]+[[:space:]]*\{)' "$f" | sed -E 's/"[^"]{16,}"/"…"/g; s/^/      /' || true
  shred -u "$f" # it held CREW_PROXY_SECRET inline
done

log "7/8 access logs"
if [ -r "$STAGE/caddy-logs.tgz" ]; then
  docker volume inspect leeway_caddy-logs >/dev/null 2>&1 || docker volume create leeway_caddy-logs >/dev/null
  # old rotated files keep their names (Caddy deletes them after 30 days); the old live access.log gets a rotated-style
  # name from its own mtime, so it neither overwrites this host's access.log nor escapes the 30-day cleanup
  docker run --rm -v leeway_caddy-logs:/logs -v "$STAGE:/in:ro" "$CADDY_IMAGE" sh -ec '
    mkdir /tmp/o && tar -xzf /in/caddy-logs.tgz -C /tmp/o
    for f in /tmp/o/access*.log; do
      [ -e "$f" ] || continue
      b=$(basename "$f")
      if [ "$b" = access.log ]; then b="access-$(date -u -r "$f" +%Y-%m-%dT%H-%M-%S).000.log"; fi
      [ -e "/logs/$b" ] || cp -p "$f" "/logs/$b"
    done'
  note "old access logs added"
else
  note "none in the tarball"
fi

log "8/8 Caddy env, restart"
sync_caddy_env || true
caddy_validate || die "caddy validate failed after the restore (check $CADDY_D); crew left stopped"
# agent-files too: a running container keeps its bind mount on the moved-aside directory until it is recreated
compose_web up -d --quiet-pull --force-recreate web agent-files
note "web and agent-files recreated (proxy secret, stats route, the restored profiles directory)"
if [ "$START" = 1 ] && crew_token_set; then
  compose_crew up -d --quiet-pull && note "leeway-crew started"
  if [ -e "$OPS_DIR/docker-compose.yml" ] && [ "$WITH_OPS" = 1 ]; then compose_ops up -d --quiet-pull && note "leeway-ops started"; fi
else
  note "leeway-crew left stopped ($( [ "$START" = 1 ] && echo 'no bot token in bot.env' || echo '--no-start'))"
fi

echo
log "restored from $TARBALL"
note "check: sudo $LEEWAY_DIR/bin/smoke-check.sh   and the crew log: sudo docker logs --tail 50 leeway-crew"
note "the log must say 'buys: buy feed on' and must NOT say 'buys: starting at block' (that means the cursor was lost)"
if [ "${#MOVED_ASIDE[@]}" -gt 0 ]; then
  note "moved aside (this host's data before the restore; delete after payments are settled, at the latest in 7 days):"
  for d in "${MOVED_ASIDE[@]}"; do note "  $d"; done
  if [ -d "$CREW_DATA.pre-restore-$TS" ]; then
    NODE_IMAGE=$(node_image)
    note "payments made on THIS host after the move (read-only; prints /alerts grant lines; holds Telegram ids, do not paste anywhere):"
    note "  sudo docker run --rm --env-file $CREW_DIR/crew.env -v $REPO_DIR:/repo:ro -w /repo/community \\"
    note "    -v $CREW_DATA:/v/now:ro -v $CREW_DATA.pre-restore-$TS:/v/old:ro $NODE_IMAGE \\"
    note "    node crew/scripts/reconcile-payments.mjs /v/now --other /v/old --chain"
    note "  (the moved-aside ledger was written with this host's CREW_LEDGER_KEY, kept in crew.env.pre-restore-$TS: its lines show"
    note "   as 'NO VALID MAC' under the old key; check those payments on chain by hand, docs/RADAR_BOT.md)"
  fi
fi
note "staging dir $STAGE (root 700; secrets already shredded) and the tarball hold members' data: delete both within 7 days"
note "  sudo rm -rf $STAGE && sudo shred -u $TARBALL"
