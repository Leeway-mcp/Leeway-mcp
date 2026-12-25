# leeway-web: site container + private traffic stats

Versioned copies of the production config for leeway.icu on the **shared VPS**
(live files: `/opt/leeway/Caddyfile` and `/opt/leeway/docker-compose.yml`), plus
privacy-first, log-based analytics with [GoAccess](https://goaccess.io/).

> **Never run `deploy/setup.sh` on this host.** It installs nginx/certbot and would
> fight the shared edge proxy. **Do not touch `/opt/edge`** or any other project:
> every command below runs in `/opt/leeway` and only affects the `leeway` compose project.

## What it does

```
visitor --TLS--> edge Caddy (/opt/edge, not ours) --> leeway-web:8080 (Caddy, this dir)
                                                        |  JSON access log, IP masked
                                                        v
                                     volume leeway_caddy-logs (daily files, 30 days)
                                                        |  read-only
                                                        v
                               goaccess (no network) every 10 min -> volume leeway_stats-report
                                                        |
                                 https://leeway.icu/_stats/  (basic auth, noindex, no-store)
```

- `web` (Caddy, `caddy:2.11-alpine`): serves `repo/site` exactly as before, plus
  - trusts `X-Forwarded-For` from private docker ranges (the edge), so the log sees the real visitor IP, which is then **truncated before it is written** (IPv4 `/24`, IPv6 `/48`; also inside the logged `X-Forwarded-For` header);
  - drops `Cookie`, `Authorization`, `Accept-Language`, `Set-Cookie` from log lines;
  - writes `/var/log/caddy/access.log`, rolled daily (`roll_interval 24h`, or at 50 MiB), deleted after 30 days (`roll_keep_for 720h`);
  - serves `site/404.html` for 404s (`handle_errors 404`);
  - sends `X-Frame-Options: SAMEORIGIN` on every page except the Telegram Mini App (`/app/*`, which sends `Content-Security-Policy: frame-ancestors 'self' https://web.telegram.org` so Telegram Web can show it; docs/MINIAPP.md), and `Content-Security-Policy: frame-ancestors 'none'` on the policy playground (`/playground.html`), which opens policies from links and may not be framed at all;
  - serves the GoAccess report at `/_stats/` behind `basic_auth`; requests to `/_stats` are not logged (`log_skip`).
  - The container stays `read_only`; the log volume is its only writable mount.
- `goaccess` (`allinurl/goaccess:1.12`): `network_mode: none`, read-only root fs, all
  capabilities dropped, log volume mounted read-only. Every 10 minutes it re-reads the
  last 30 days of logs and writes a self-contained `index.html` (atomic rename).
  Options: `--log-format=CADDY --anonymize-ip --ignore-crawlers --no-query-string --keep-last=30`
  (GeoIP / keyphrase / remote-user panels off).

### Resource limits (shared server)

| service  | mem   | cpu  | notes |
|----------|-------|------|-------|
| web      | 64m   | 0.25 | unchanged |
| goaccess | 128m (no swap) | 0.25 | runs ~seconds every 10 min under `nice 19`, idle otherwise |

Disk: daily log files, ~1 KB per request, 30 days max (and 40 files max).

### Privacy properties

- No JavaScript, cookies, pixels or third parties: nothing is added to the pages.
- Full IPs never reach disk; GoAccess additionally anonymises, and counts unique visitors per day as (masked IP, user agent, date).
- Query strings are not shown in the report. Logs and report stay on the server; logs auto-delete after 30 days.
- This matches the "Website" section of `site/privacy.html`. If you change retention or fields, update that page (and `PRIVACY.md`).

## Apply on the server

Prerequisite: this directory is merged to `main` and the server's auto-pull has updated
`/opt/leeway/repo` (check with `git -C /opt/leeway/repo log -1 --oneline`).

```sh
cd /opt/leeway

# 0. Confirm the project name is "leeway" and points at /opt/leeway (the new compose file pins `name: leeway`).
docker compose ls
docker compose ps

# 1. Backup current files
TS=$(date +%Y%m%d-%H%M%S); mkdir -p backups/$TS && cp -a Caddyfile docker-compose.yml backups/$TS/
echo "backup: /opt/leeway/backups/$TS"

# 2. Stage the new files
cp repo/deploy/leeway-web/Caddyfile Caddyfile.new
cp repo/deploy/leeway-web/docker-compose.yml docker-compose.yml.new

# 3. Set the stats password (prompts twice; nothing lands in shell history)
docker run --rm -it caddy:2.11-alpine caddy hash-password
#    copy the printed $2a$14$... hash, then put it in place of the placeholder:
HASH='paste-the-hash-here'          # single quotes: the hash contains $
python3 - "$HASH" <<'EOF'
import re, sys
p = 'Caddyfile.new'; s = open(p).read()
s, n = re.subn(r'\$2a\$14\$REPLACE_WITH_OUTPUT_OF_caddy_hash-password_x+', lambda m: sys.argv[1], s)
assert n == 1, 'placeholder not found'; open(p, 'w').write(s)
EOF
grep -n 'leeway \$2' Caddyfile.new    # shows the user + hash line

# 4. Validate in throwaway containers (nothing running is touched)
docker run --rm -v "$PWD/Caddyfile.new:/etc/caddy/Caddyfile:ro" caddy:2.11-alpine \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose -f docker-compose.yml.new config -q && echo compose OK

# 5. Swap in and restart ONLY this project
mv Caddyfile.new Caddyfile && mv docker-compose.yml.new docker-compose.yml
docker compose pull
docker compose up -d
docker compose ps
```

Caddy reads log-output settings only at start, so `up -d` (which recreates `web` because
its image/volumes changed) is the right step; `caddy reload` is not enough the first time.

### Verify

```sh
curl -sI https://leeway.icu/ | head -1                              # 200
curl -s -o /dev/null -w '%{http_code}\n' https://leeway.icu/nope    # 404
curl -s https://leeway.icu/nope | grep -i '<title>'                 # the site's 404 page
curl -s -o /dev/null -w '%{http_code}\n' https://leeway.icu/_stats/ # 401
curl -s -u leeway -o /dev/null -w '%{http_code}\n' https://leeway.icu/_stats/   # 200 (prompts for password)
docker compose exec web tail -n 2 /var/log/caddy/access.log         # client_ip = visitor IP ending in .0, NOT 172.x
docker compose logs --tail 20 goaccess
docker stats --no-stream leeway-web-1 leeway-goaccess-1
```

If `client_ip` shows a `172.x.0.0` address, the edge's address is not in a private range
or the edge does not send `X-Forwarded-For`: check (do not change) the edge config and,
if needed, set `trusted_proxies static <edge-network-cidr>` here instead of `private_ranges`.

### Rollback

```sh
cd /opt/leeway
cp -a backups/$TS/Caddyfile backups/$TS/docker-compose.yml .
docker compose up -d --remove-orphans    # removes only this project's goaccess container
# optional, deletes collected logs and report:
# docker volume rm leeway_caddy-logs leeway_stats-report
```

## Open the dashboard

`https://leeway.icu/_stats/`, user `leeway`, the password from step 3. The report
refreshes every 10 minutes and covers the last 30 days (bots excluded).

To change the password: run step 3 again on the live `Caddyfile` (replace the old hash
line), then `docker compose exec web caddy reload --config /etc/caddy/Caddyfile`.

## Numbers for posts: `stats-summary.mjs`

Plain Node, no dependencies. Prints daily unique visitors, page views, top pages and
top external referrers (GET 2xx HTML pages, bots and `/_stats` excluded):

```sh
cd /opt/leeway
docker run --rm -v leeway_caddy-logs:/logs:ro -v "$PWD/repo/deploy/leeway-web:/app:ro" \
  node:22-alpine node /app/stats-summary.mjs --days 7 /logs
# --json for machine-readable output, --top N for longer lists
```

Test: `node --test deploy/leeway-web/test/stats-summary.test.mjs` (runs in CI).
