#!/usr/bin/env bash
# Leeway new host: set (or change) the password of the private traffic dashboard https://leeway.icu/_stats/ (user
# "leeway"). Prompts twice at a hidden prompt; only the bcrypt hash is stored, in /opt/leeway/caddy.d/routes-stats.caddy
# (root, 600). The password goes to `caddy hash-password` on stdin, never on a command line.
#
#   sudo /opt/leeway/bin/stats-password.sh
set -euo pipefail
umask 077

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
. "$HERE/lib.sh"
need_root
TEMPLATE=$HERE/caddy.d/routes-stats.caddy.template
[ -r "$TEMPLATE" ] || die "missing $TEMPLATE (rerun bootstrap.sh)"
[ -t 0 ] || die "run it in a terminal (it prompts for the password)"

read -rsp 'New /_stats/ password (12+ characters): ' P1; echo
read -rsp 'Again: ' P2; echo
[ "$P1" = "$P2" ] || { unset P1 P2; die "the two entries differ"; }
[ "${#P1}" -ge 12 ] || { unset P1 P2; die "too short"; }
HASH=$(printf '%s\n' "$P1" | docker run --rm -i "$CADDY_IMAGE" caddy hash-password 2>/dev/null | tail -n 1)
unset P1 P2
case "$HASH" in '$2a$'*|'$2b$'*) ;; *) die "caddy hash-password gave no bcrypt hash" ;; esac

OUT=$CADDY_D/routes-stats.caddy
[ -e "$OUT" ] && cp -p "$OUT" "$OUT.bak-$(date -u +%Y%m%dT%H%M%SZ)"
H="$HASH" awk '{ gsub(/__HASH__/, ENVIRON["H"]); print }' "$TEMPLATE" > "$OUT"
secure_file "$OUT"
caddy_validate || die "caddy validate failed; the old file is $OUT.bak-*"
docker exec leeway-web-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 \
  || die "caddy reload failed (sudo docker logs --tail 20 leeway-web-1)"
log "stats password set: https://leeway.icu/_stats/ (user leeway)"
