#!/usr/bin/env bash
# Leeway new host: a state tarball of the crew service, in the format restore.sh reads (the same as export-old-host.sh).
# Runs daily from /etc/cron.d/leeway-backup; by hand: sudo /opt/leeway/bin/backup-crew.sh
#
# No downtime: while leeway-crew runs, the database is copied with SQLite's VACUUM INTO (docs/OPS-DEPLOY.md "Crew backup
# and restore", the variant without downtime) and the rest of /var/lib/leeway-crew (the agent alerts payment ledger,
# the buy feed and chat guard state) is copied next to it. Never a tar of the live crew.db.
#
# Contents: var/lib/leeway-crew, var/lib/leeway-crew-public, opt/leeway/crew/crew.env (it holds CREW_LEDGER_KEY and
# CREW_ALERTS_FEED_KEY, which the data needs), MANIFEST.txt. NOT the bot token (bot.env) and not Leeway Ops (its own
# backup job, OPS-DEPLOY part 3). Kept 7 days in /var/backups/leeway-crew (root 700, files 600): backups hold the data of
# members who used /delete since, so they must not live longer than that.
set -euo pipefail
umask 077

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
. "$HERE/lib.sh"
load_conf
QUIET=0
[ "${1:-}" = --quiet ] && QUIET=1
need_root
say() { [ "$QUIET" = 1 ] || log "$@"; }

[ -d "$CREW_DATA" ] || die "$CREW_DATA does not exist"
install -d -m 700 -o root -g root "$CREW_BACKUPS"
TS=$(date -u +%Y%m%dT%H%M%SZ)
OUT=$CREW_BACKUPS/leeway-state-$TS.tgz
STAGE=$(mktemp -d "$CREW_BACKUPS/.stage-XXXXXX")
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/var/lib" "$STAGE/opt/leeway/crew"

if container_running leeway-crew; then
  MODE=vacuum-into
  rm -f "$CREW_DATA/crew-backup.db"
  # ledger and state files first, then the database snapshot (a payment between the two shows up in the reconcile run)
  tar -C /var/lib --exclude=leeway-crew/crew.db --exclude=leeway-crew/crew.db-wal --exclude=leeway-crew/crew.db-shm \
    --exclude=leeway-crew/crew-backup.db -cf - leeway-crew | tar -C "$STAGE/var/lib" -xf -
  docker exec leeway-crew node -e "const {DatabaseSync}=require('node:sqlite');new DatabaseSync('/data/crew.db').exec(\"VACUUM INTO '/data/crew-backup.db'\")" 2>/dev/null \
    || die "VACUUM INTO failed (disk full? see OPS-DEPLOY 'Crew alarms')"
  mv "$CREW_DATA/crew-backup.db" "$STAGE/var/lib/leeway-crew/crew.db"
else
  MODE=stopped
  tar -C /var/lib -cf - leeway-crew | tar -C "$STAGE/var/lib" -xf -
fi
[ -d "$CREW_PUBLIC" ] && tar -C /var/lib -cf - leeway-crew-public | tar -C "$STAGE/var/lib" -xf -
[ -r "$CREW_DIR/crew.env" ] && install -m 600 "$CREW_DIR/crew.env" "$STAGE/opt/leeway/crew/crew.env"
# the token never goes into a backup
[ -e "$STAGE/opt/leeway/crew/crew.env" ] && env_drop "$STAGE/opt/leeway/crew/crew.env" CREW_BOT_TOKEN

{
  echo "format=leeway-state-1"
  echo "kind=daily-backup"
  echo "created=$TS"
  echo "host=$(hostname)"
  echo "crew_snapshot=$MODE"
  echo "repo_head=$(sudo -u "$DEPLOY_USER" git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
} > "$STAGE/MANIFEST.txt"

tar -C "$STAGE" -czf "$OUT" .
chmod 600 "$OUT"
find "$CREW_BACKUPS" -maxdepth 1 -name 'leeway-state-*.tgz' -mtime +7 -delete
say "backup $OUT ($MODE, $(du -h "$OUT" | cut -f1)); sha256 $(sha256sum "$OUT" | cut -c1-16)…"
[ "$QUIET" = 1 ] && echo "$(date -u +%FT%TZ) $OUT $MODE"
exit 0
