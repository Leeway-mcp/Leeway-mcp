#!/usr/bin/env bash
# Leeway: GoAccess JSON for one time window of the leeway.icu access log, for the owner's local HQ dashboard
# (D:\leeway-hq, view «Трафик», lib\traffic.mjs). Read-only: an ephemeral goaccess container with no network, the log
# volume and the GeoIP databases (DB-IP lite, CC BY 4.0) mounted read-only. The log already holds only shortened IPs
# (/24, /48), see the Caddyfile. Prints gzip'd JSON {"from","to","spec","lines","all":{..},"humans":{..}} on stdout.
#
#   sudo /opt/leeway/bin/traffic-json.sh <from_epoch> <to_epoch> [hr|min|date]
set -euo pipefail
FROM=${1:-}; TO=${2:-}; SPEC=${3:-hr}
[[ $FROM =~ ^[0-9]{9,11}$ && $TO =~ ^[0-9]{9,11}$ ]] || { echo "usage: $0 <from_epoch> <to_epoch> [hr|min|date]" >&2; exit 2; }
[ "$FROM" -lt "$TO" ] || { echo "from must be before to" >&2; exit 2; }
case $SPEC in hr|min|date) ;; *) echo "spec: hr, min or date" >&2; exit 2 ;; esac

IMAGE=allinurl/goaccess:1.12
LOGVOL=leeway_caddy-logs
GEO=/opt/leeway/geoip
LOGDIR=$(docker volume inspect "$LOGVOL" -f '{{.Mountpoint}}')

# Only files written at or after FROM can hold lines of the window (a rolled file's mtime is its last line).
mapfile -t FILES < <(find "$LOGDIR" -maxdepth 1 -type f -name 'access*.log' -newermt "@$FROM" -printf '%f\n' | sort)
if [ "${#FILES[@]}" -eq 0 ]; then
  printf '{"from":%s,"to":%s,"spec":"%s","lines":0}' "$FROM" "$TO" "$SPEC" | gzip -c
  exit 0
fi

docker run --rm -i --network none --read-only --tmpfs /tmp:size=96m --memory 384m --memory-swap 384m --cpus 0.75 \
  --security-opt no-new-privileges --cap-drop ALL -e TZ=UTC \
  -v "$LOGVOL":/logs:ro -v "$GEO":/geoip:ro --entrypoint sh "$IMAGE" -c '
    F=$1; T=$2; S=$3; shift 3
    cd /logs
    cat "$@" | awk -v a="$F" -v b="$T" '"'"'match($0, /"ts":[0-9.]+/) { t = substr($0, RSTART + 5, RLENGTH - 5) + 0; if (t >= a && t < b) print }'"'"' \
      | grep -v "\"uri\":\"/_stats" > /tmp/w.log || true
    N=$(wc -l < /tmp/w.log | tr -d " ")
    printf "{\"from\":%s,\"to\":%s,\"spec\":\"%s\",\"lines\":%s" "$F" "$T" "$S" "$N"
    if [ "$N" -gt 0 ]; then
      set -- --log-format=CADDY --anonymize-ip --no-query-string --http-protocol=no \
        --geoip-database=/geoip/dbip-country-lite.mmdb --geoip-database=/geoip/dbip-asn-lite.mmdb \
        --date-spec="$S" --no-progress --ignore-panel=KEYPHRASES --ignore-panel=REMOTE_USER --ignore-panel=CACHE_STATUS
      nice -n 19 goaccess /tmp/w.log "$@" -o /tmp/all.json >/dev/null 2>&1
      nice -n 19 goaccess /tmp/w.log "$@" --ignore-crawlers --unknowns-as-crawlers -o /tmp/hum.json >/dev/null 2>&1
      printf ",\"all\":"; cat /tmp/all.json; printf ",\"humans\":"; cat /tmp/hum.json
    fi
    printf "}"
  ' sh "$FROM" "$TO" "$SPEC" "${FILES[@]}" \
  | jq -c 'if .all then (.all.hosts.data |= .[:400]) | (.humans.hosts.data |= .[:400]) else . end' \
  | gzip -c
