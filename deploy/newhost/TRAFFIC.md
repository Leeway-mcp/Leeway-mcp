# Private traffic panel (leeway.icu, dedicated host)

How the owner sees leeway.icu traffic without any tracker on the pages: the Caddy access log, GoAccess on the host,
and two private readers (the `/_stats/` HTML report and the owner's local HQ dashboard). Nothing here is public, and
no password, hash or IP list belongs in the repository.

## What is logged

The `web` Caddy (`Caddyfile`, `log` block) writes one JSON line per request to the `leeway_caddy-logs` volume:

- the client IP **already shortened before it is written**: IPv4 `/24` (`203.0.113.0`), IPv6 `/48`; the same for any
  `X-Forwarded-For` value. Full IPs never reach disk.
- user agent, method, path, referrer, status, size, time. The `c` query parameter is deleted in the log; the reports
  drop query strings altogether (`--no-query-string`).
- `Cookie`, `Authorization`, `Accept-Language` and `Set-Cookie` are removed from the logged headers.
- not logged at all (`log_skip`): the Crew API `/api/crew/*`, the Ops analytics and feedback endpoints
  (`/api/t/event`, `/api/tickets`, `/api/health`), `/_stats/*`, and `www.leeway.icu` redirects.
- files roll daily (or at 50 MiB) and are deleted after 30 days (at most 40 files).

This is what `site/privacy.html` (section 3, "Server access logs" and "IP lookups") and `PRIVACY.md` promise. If you
change the fields, the retention or the lookups, update both pages in the same commit.

## Country and network (ASN)

GoAccess looks up the shortened IP in two offline databases, **DB-IP lite country and DB-IP lite ASN** (CC BY 4.0, no
account, attribution on the privacy page). No IP leaves the host for a lookup. A `/24` resolves to the same country
and network as the full address in practice, so the panel stays useful.

- Files: `/opt/leeway/geoip/dbip-country-lite.mmdb`, `/opt/leeway/geoip/dbip-asn-lite.mmdb` (about 18 MB together).
  They are **downloaded on the host, never committed** (`*.mmdb` is in `.gitignore`).
- Fetch/refresh: `sudo /opt/leeway/bin/geoip-update.sh` (source `deploy/newhost/geoip-update.sh`). It tries this
  month's and last month's release, swaps atomically and keeps the old file if a download fails.
- `bootstrap.sh` installs the script, downloads the files once when they are missing, and installs
  `/etc/cron.d/leeway-geoip` (03rd of each month, 04:41 UTC, log `/var/log/leeway-geoip.log`).
- Without the files, the `goaccess` service leaves the geo panel out instead of failing.

## Reader 1: `https://leeway.icu/_stats/` (static report, basic auth)

- The `goaccess` service in `docker-compose.web.yml` (no network, read-only log and GeoIP mounts, 128 MB, 0.25 CPU)
  rebuilds `index.html` in the `leeway_stats-report` volume every 10 minutes from the last 30 days, crawlers excluded,
  `--date-spec=hr` (visitors per hour), with country and ASN panels.
- Caddy serves it only when `/opt/leeway/caddy.d/routes-stats.caddy` exists. That file is made from
  `caddy.d/routes-stats.caddy.template` by `sudo /opt/leeway/bin/stats-password.sh` (hidden prompt; only a bcrypt hash
  is stored, root 600; user `leeway`). Without it `/_stats/` is the site's 404. The route sends `no-store`,
  `noindex` and `no-referrer`.
- To change the password: run `stats-password.sh` again. Never paste the password or the hash into a chat, a commit or
  an issue.

## Reader 2: the owner's local HQ (view «Трафик»)

The HQ on the owner's laptop (`D:\leeway-hq`, `lib\traffic.mjs`) asks the host for one time window at a time:

```
ssh -i ~/.ssh/id_ed25519_hop leeway@<host> sudo -n /opt/leeway/bin/traffic-json.sh <from_epoch> <to_epoch> [hr|min|date]
```

- `traffic-json.sh` (source `deploy/newhost/traffic-json.sh`) is read-only: it starts an ephemeral
  `allinurl/goaccess:1.12` container with `--network none`, a read-only root, all capabilities dropped, 384 MB and
  0.75 CPU, the log volume and the GeoIP folder mounted read-only. It filters the log lines of the window, skips
  `/_stats`, and runs GoAccess twice (all requests; humans only, unknown agents counted as crawlers).
- Output: gzip'd JSON `{"from","to","spec","lines","all":{...},"humans":{...}}` on stdout, the hosts panel cut to 400
  rows. Nothing is written on the host.
- `spec`: `hr` and `min` for charts (hourly, 10-minute promo windows), `date` for totals (a visitor is a unique
  shortened IP + user agent per day; `hr` would count one person once per hour).
- HQ keeps the reduced summary in its own `data\traffic.json` on the laptop. The shortened IPs stay in that private
  file and are never published.
- It needs the deploy user's passwordless sudo (the log volume is root's) and `jq` on the host (bootstrap installs it).
- "All time" in HQ starts at 2026-12-12, the first day of this host's log; with 30-day rotation it can never reach
  further back than 30 days.

## Rebuild checklist

A rebuild with `bootstrap.sh` brings back the compose file, the scripts, the GeoIP download and its cron. Two things
are not in the repository on purpose and must be redone by hand:

1. `sudo /opt/leeway/bin/stats-password.sh` (or `restore.sh`, which takes the old hash from a state tarball).
2. The access logs themselves: they are not in the crew backup, so a new host starts with an empty report.

Check with `sudo /opt/leeway/bin/smoke-check.sh` (section `[traffic report]`).
