#!/usr/bin/env bash
# Run on the OLD shared VPS (179.67.198.12), only if it comes back, as the deploy user with sudo:
#
#   sudo bash export-old-host.sh
#
# It (1) stops the Leeway bot services there for good (leeway-crew, leeway-probot, leeway-ops: stopped and set to
# restart=no, so the old host never polls the bot token again or posts a buy twice), then (2) packs Leeway's state into
# /var/backups/leeway-move/leeway-state-<time>.tgz (root, 600) in the format restore.sh reads on the new host.
#
# It touches nothing else: not /opt/edge (read only), not the other projects, not the git checkout, no nginx, no
# firewall. The web container (leeway-web-1) keeps serving the old copy of the site until DNS moves.
set -euo pipefail
umask 077
[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }
cd /

OUTDIR=/var/backups/leeway-move
TS=$(date -u +%Y%m%dT%H%M%SZ)
OUT=$OUTDIR/leeway-state-$TS.tgz
install -d -m 700 -o root -g root "$OUTDIR"
STAGE=$(mktemp -d "$OUTDIR/.stage-XXXXXX")
trap 'rm -rf "$STAGE"' EXIT

echo "==> 1/3 stop the bot services for good (one poller per token: the new host owns it now)"
STOPPED=""
for c in leeway-crew leeway-probot leeway-ops; do
  if docker inspect "$c" >/dev/null 2>&1; then
    docker update --restart=no "$c" >/dev/null
    docker stop -t 30 "$c" >/dev/null
    echo "    $c: stopped, restart=no"
    STOPPED="$STOPPED $c"
  fi
done
[ -n "$STOPPED" ] || echo "    no bot container found"

echo "==> 2/3 pack the state"
PATHS=()
for p in var/lib/leeway-crew var/lib/leeway-crew-public var/lib/leeway-probot var/lib/leeway-ops \
         opt/leeway/crew/crew.env opt/leeway/crew/docker-compose.yml opt/leeway/probot/probot.env \
         opt/leeway/ops/ops.env opt/leeway/Caddyfile opt/leeway/docker-compose.yml \
         opt/edge/sites/leeway.caddy opt/edge/sites/leeway-ops.caddy etc/cron.d/leeway-site; do
  [ -e "/$p" ] && PATHS+=("$p")
done
# a database never goes into the tarball while its service runs
for c in leeway-crew leeway-ops; do
  [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" = true ] && { echo "$c is still running: stop it first" >&2; exit 1; }
done
if docker volume inspect leeway_caddy-logs >/dev/null 2>&1; then
  docker run --rm -v leeway_caddy-logs:/logs:ro caddy:2.11-alpine tar -czf - -C /logs . > "$STAGE/caddy-logs.tgz"
  echo "    access logs (masked IPs, 30 days): caddy-logs.tgz"
fi
{
  echo "format=leeway-state-1"
  echo "kind=old-host-export"
  echo "created=$TS"
  echo "host=$(hostname)"
  echo "crew_snapshot=stopped"
  echo "stopped=${STOPPED# }"
  # git as the checkout's owner, never as root in that checkout (OPS-DEPLOY rules); read-only
  echo "repo_head=$(sudo -u "$(stat -c %U /opt/leeway/repo 2>/dev/null || echo nobody)" git -C /opt/leeway/repo rev-parse --short HEAD 2>/dev/null || echo unknown)"
  echo "crew_repo_mount=$(grep -oE '/opt/leeway/[a-z-]+:/repo' /opt/leeway/crew/docker-compose.yml 2>/dev/null || echo none)"
  echo "paths=${PATHS[*]}"
} > "$STAGE/MANIFEST.txt"
tar -czf "$OUT" -C "$STAGE" . -C / "${PATHS[@]}"
chmod 600 "$OUT"

echo "==> 3/3 done"
echo "    $OUT  $(du -h "$OUT" | cut -f1)"
echo "    sha256 $(sha256sum "$OUT" | cut -d' ' -f1)"
for p in "${PATHS[@]}"; do echo "    + /$p"; done
cat <<EOF

Copy it to the new host without it touching the laptop's disk (run on the laptop):
  ssh -i ~/.ssh/id_ed25519_hop -o IdentitiesOnly=yes hopdeploy@<OLD_IP> 'sudo cat $OUT' \\
    | ssh -i ~/.ssh/id_ed25519_hop -o IdentitiesOnly=yes leeway@<NEW_IP> 'sudo install -m 600 -o root -g root /dev/stdin /root/leeway-state.tgz'
Then on the new host: sudo sha256sum /root/leeway-state.tgz (must match the line above) and
  sudo /opt/leeway/bin/restore.sh /root/leeway-state.tgz
The tarball holds the crew secrets and members' data: delete it here once the restore is verified
(sudo shred -u $OUT), at the latest after 7 days.
EOF
