#!/usr/bin/env bash
# Leeway: refresh the free DB-IP lite databases (country, ASN; CC BY 4.0, no account) used by GoAccess for the private
# traffic report. Monthly from /etc/cron.d/leeway-geoip. Atomic swap; the old file stays if a download fails.
# Source: deploy/newhost/geoip-update.sh, installed by bootstrap.sh, which also runs it once when a database is missing.
# The .mmdb files are downloaded on the host, never committed (DB-IP's attribution is in site/privacy.html, IP lookups).
#   sudo /opt/leeway/bin/geoip-update.sh          (GEOIP_DIR=... to write somewhere else, e.g. for a test)
set -euo pipefail
umask 022
DIR=${GEOIP_DIR:-/opt/leeway/geoip}
mkdir -p "$DIR"
for k in country asn; do
  ok=
  for m in "$(date -u +%Y-%m)" "$(date -u -d '-1 month' +%Y-%m)"; do
    if curl -fsS --max-time 120 -o "$DIR/.dbip-$k.gz" "https://download.db-ip.com/free/dbip-$k-lite-$m.mmdb.gz"; then
      gunzip -c "$DIR/.dbip-$k.gz" > "$DIR/.dbip-$k-lite.mmdb" && [ "$(stat -c %s "$DIR/.dbip-$k-lite.mmdb")" -gt 1000000 ] \
        && mv -f "$DIR/.dbip-$k-lite.mmdb" "$DIR/dbip-$k-lite.mmdb" && ok=1
      rm -f "$DIR/.dbip-$k.gz" "$DIR/.dbip-$k-lite.mmdb"
      [ -n "$ok" ] && { echo "dbip-$k-lite $m ok"; break; }
    fi
  done
  [ -n "$ok" ] || echo "dbip-$k-lite: download failed, kept the old file" >&2
done
