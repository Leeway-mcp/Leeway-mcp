# Leeway Ops

A small self-hosted backend for leeway.icu plus a private owner dashboard:

- **Traffic**: pageviews and visitors per day, top pages, referrers, UTM campaigns, countries, bot share, the last 30 minutes live. Only visits **after the visitor accepted analytics** reach it.
- **Tickets**: bug reports, reviews, error pointers, questions and (restricted) security notes from the site's form, with an inbox, statuses, internal notes, spam marking and a "copy as GitHub issue" export without contact data. Optional Telegram notice to the owner.
- **Leaderboard**: the community's ranked users, read from the public files the community tools already publish, plus an opt-in "ticket contributors" board.
- **IP checker**: country, ASN and organisation, Tor / hosting / VPN hints, and the tickets and events from the same /24 or /48, from **offline** databases only.

Code: `community/ops/` (Node built-ins only, no npm dependency). Deploy files: `deploy/leeway-ops/`. Tests: `cd community && npm run test:ops` (offline).

```
browser (after consent) --POST /api/t/event--> edge Caddy --> leeway-ops:8790 --> ops.db (SQLite)
site ticket form ------POST /api/tickets----->     |              |   \-> Telegram sendMessage (optional, no contact)
owner -- https://ops.leeway.icu/ops/ (password + TOTP) --/        |
                                                     geo.db (DB-IP Lite, Tor exits, hosting ASNs; offline)
                                                     /repo/site/{leaderboard,bounties,rewards,contest}/*.json (read-only)
```

## 1. API contract (shared with the site)

All endpoints accept requests from `https://leeway.icu` only (CORS and an `Origin` check; `http://localhost` and `http://127.0.0.1` are accepted only with `OPS_ALLOW_LOCALHOST=1`, for tests). The site can call them same-origin as `https://leeway.icu/api/...` (recommended, see the Caddy snippet) or cross-origin at `https://ops.leeway.icu/api/...`. No cookies are used or set by the API; send requests without credentials.

### `POST /api/t/event` → `204`

```json
{ "type": "pageview", "path": "/docs.html?utm_source=x", "ref": "https://www.google.com/", "utm_source": "x", "utm_medium": "social", "utm_campaign": "launch", "lang": "en-US", "screen": "1920x1080" }
```

- Send it **only after analytics consent** (the cookie banner). The service cannot see the banner and trusts this.
- `Content-Type: application/json`, or `text/plain` (so `navigator.sendBeacon(url, JSON.stringify(body))` works). Body at most 2 KB (`413` above).
- `path` must be a path on leeway.icu; any query except `utm_*` is dropped; `/index.html` becomes `/`. `utm_*` can be given as fields or in the path's query. `ref` keeps the host only (`google.com`); our own site counts as no referrer. `lang` keeps the primary subtag (`en`). `screen` is rounded to 10 px.
- Send `screen`. A request without `Origin` or without `screen` is stored as a bot ("no JS"), excluded from the main numbers.
- Errors: `400` invalid body, `403` foreign origin, `415` other content type, `429` more than 120 events per minute from one /24 (or 6000 per minute in total).

### `POST /api/tickets` → `200 {"id":"T-XXXXXX"}`

```json
{ "kind": "bug", "message": "10..4000 characters", "page": "/docs.html", "rating": 5, "contact": "me@example.com", "website": "", "ts": 1765000000000 }
```

- `kind`: `bug` | `review` | `error` | `question` | `security`. `rating` 1-5, reviews only. `contact` optional: an email or a Telegram handle (`@name`, `name`, `t.me/name`). `website` is the honeypot and must be empty. `ts` is the client time in ms (required; a clock more than a day off only marks the ticket "suspect").
- `kind: "security"` is stored as **restricted** and the response adds `notice`: use the private advisory (https://github.com/Leeway-mcp/Leeway-mcp/security/advisories/new) or security@leeway.icu for vulnerabilities. Show that notice to the user.
- A filled honeypot gets a normal-looking `{id}` but nothing is stored or sent.
- Errors: `400 {"error": "..."}` (a human-readable reason to show), `403` missing or foreign `Origin`, `413` over 16 KB, `415`, `429` with `Retry-After` in seconds, counted to the moment a slot frees up (5 accepted tickets per hour per /24 or /48; 60 per hour in total; 30 attempts per hour per network).

### `GET /api/health` → `200 {"ok":true,"version":"1.0.0"}`

## 2. Data collected

| What | Where | Content | Never stored |
|---|---|---|---|
| Pageview (after consent) | `events` | time, UTC day, normalised path, referrer host, utm source/medium/campaign, language subtag, rounded screen size, country, ASN and network class (isp / datacenter / tor / unknown), bot flag and reason, the IP **prefix** (/24 IPv4, /48 IPv6), a visitor id | the full IP, the user agent, cookies, any user id, query strings other than utm |
| Visitor id | `events.visitor` | `HMAC-SHA256(daily salt, IP prefix + user agent)`, 16 hex characters. The salt is random, changes every UTC day and lives **only in memory** (never on disk), so ids cannot be linked across days, and a copy of the database cannot be used to test guesses. A restart mid-day starts a new salt (returning visitors may count twice that day). | |
| Daily aggregates | `daily` | per day: pageviews and distinct visitors in total and per path, referrer, campaign, country, network class, language; bots by reason | prefixes, visitor ids |
| Ticket | `tickets`, `notes` | kind, message, page, rating, optional contact, client time, status, internal notes, spam/restricted flags, the **full IP for at most 14 days** (abuse handling only) and its prefix, an owner-recorded credit name when the reporter agreed | user agent, cookies |
| Owner security | `sessions`, `login_fail`, `audit` | SHA-256 of session cookies, CSRF tokens, failed-login times by prefix, an append-only audit log (logins, status changes, notes, spam, IP lookups by **prefix**) | passwords, TOTP codes, looked-up full IPs |

The service writes no per-request log. Telegram notices carry the ticket id, kind, page, rating, length and whether a contact was left; the message text and the contact are added only if the owner sets `OPS_TELEGRAM_INCLUDE_TEXT=1` / `OPS_TELEGRAM_INCLUDE_CONTACT=1` (restricted tickets never carry text). privacy.html promises the default (no text, no contact): update it before turning either on.

### Bots

Flagged events are kept (the dashboard shows the bot share) but excluded from visitors, pageviews and every top list: user agents of crawlers, previews, headless browsers and HTTP libraries (`BOT_UA_RE` in `lib/analytics.mjs`), datacenter / hosting ASNs, and requests without `Origin` or `screen` ("no JS"). Tor users are not bots; they are counted with class `tor`.

## 3. Retention

Run every hour by the service (also `node ops/scripts/retention.mjs`), constants in `lib/db.mjs` (`RETENTION`):

| Data | Kept |
|---|---|
| Raw pageview events (with prefix and visitor id) | **90 days**, then deleted; each finished UTC day is first rolled into `daily` |
| Daily aggregates | kept (no personal data) |
| Full IP on a ticket | **14 days**, then erased; the /24 or /48 prefix stays with the ticket |
| Spam tickets | 30 days after being marked |
| Contact on a closed (resolved / wontfix) ticket | erased 180 days after closing, unless the reporter agreed to be credited |
| Closed tickets and their notes | 2 years after closing |
| Audit log | 1 year |
| Failed logins | 1 day; sessions: until expiry (8 h absolute, 60 min idle) |
| geo.db | replaced on every refresh (public data, no visitor data) |

Deletion request for a ticket: find it by id or contact (`sqlite3 /var/lib/leeway-ops/ops.db "DELETE FROM notes WHERE ticket_id='T-…'; DELETE FROM tickets WHERE id='T-…';"`). Analytics rows cannot be tied to a person, so there is nothing to look up by name or email.

## 4. Legal basis (GDPR)

- **Analytics: consent (Art. 6(1)(a), and ePrivacy Art. 5(3) for reading screen size / sending the beacon).** The site sends events only after the visitor accepts analytics in the banner, and must let them withdraw it as easily (stop sending). Even then nothing identifying is kept: no full IP, no cookie, a daily-rotating keyed hash.
- **Tickets: legitimate interest (Art. 6(1)(f))** in answering reports and fixing bugs; the contact is optional and used only to reply. Credit on the contributors board only with the reporter's agreement (consent), recorded by the owner on the ticket.
- **Anti-abuse: legitimate interest (Art. 6(1)(f))**: the full IP on a ticket for 14 days, prefixes, rate limits, the IP checker and bot flags, to keep the form and the numbers usable. The IP checker uses offline databases only: no visitor IP is ever sent to a third party.
- Processor: none for analytics and tickets (self-hosted). Telegram receives the notice text (see above) if the owner enables notices.

## 5. Security

- **Owner login**: password checked against a scrypt hash (`OPS_ADMIN_HASH`, N=32768, r=8, p=1) **and** a TOTP code (RFC 6238, SHA-1, 6 digits, 30 s, ±1 step; a code is accepted once, replays are refused). Secrets come from the environment only and are never logged.
- **Throttling**: 5 failed logins per /24 (or /48) in 15 minutes lock that network out, 20 in total lock everyone out for the window; every attempt is audited.
- **Session**: `__Host-leeway_ops` cookie, `HttpOnly; Secure; SameSite=Strict; Path=/`, 8 h absolute, 60 min idle; only its SHA-256 is stored.
- **CSRF**: every mutation needs the session's CSRF token in the form, plus an `Origin` equal to the dashboard's when the browser sends one; the login form uses a double-submit cookie, kept while it is valid so that loading the page again (a second tab, or the browser's `/favicon.ico` that the edge redirects to `/ops/`) does not void a form that is already open.
- **Pages**: server-rendered, everything escaped, `Content-Security-Policy: default-src 'none'; style-src 'self'; script-src 'self'; …; frame-ancestors 'none'`, `no-store`, `noindex`, `Referrer-Policy: same-origin` (with `no-referrer` browsers send `Origin: null` on the dashboard's own form posts, which the Origin check refuses). One same-origin script (copy button, live refresh); no external script, font or image.
- IP lookups are POSTed (the address never sits in a URL or access log) and audited by prefix.
- Run behind TLS only (the `Secure` cookies require it). The dashboard lives on its own origin (`ops.leeway.icu`), not on `leeway.icu`.

## 6. Offline IP data and licences

`node ops/scripts/refresh-geo.mjs` downloads, validates and atomically replaces `geo.db`:

| Source | Licence | Use |
|---|---|---|
| [DB-IP](https://db-ip.com) IP to Country Lite + IP to ASN Lite (CSV, monthly) | **CC BY 4.0**: attribution "IP Geolocation by DB-IP" with a link to https://db-ip.com on pages that show the data | country, ASN, organisation. The dashboard shows the attribution on the Traffic and IP checker pages. |
| [Tor bulk exit list](https://check.torproject.org/torbulkexitlist) | public | Tor exit flag |
| [brianhama/bad-asn-list](https://github.com/brianhama/bad-asn-list) | MIT | hosting / VPN ASNs |
| `community/ops/data-static/datacenter-asns.txt` | ours (MIT) | well-known cloud and hosting ASNs |

Organisation names matching `HOSTING_RE` (hosting, cloud, server, data center, VPS, ...) are also flagged. "VPN" is a hint (VPN exits live on hosting networks), not proof. Real data, measured: 711k country and 490k ASN ranges, a 60 MB `geo.db`, built in about 15 s; lookups are one indexed query.

## 7. Configuration

`deploy/leeway-ops/ops.env.example` lists the secrets. Everything else:

| Variable | Default | |
|---|---|---|
| `OPS_ADMIN_HASH` | (none: login disabled) | `node ops/scripts/hash-password.mjs` |
| `OPS_TOTP_SECRET` | (none: login disabled) | `node ops/scripts/setup-totp.mjs` |
| `OPS_HOST` / `OPS_PORT` | `127.0.0.1` / `8790` | |
| `OPS_DATA_DIR` | `community/ops/data` | `ops.db`, `geo.db` |
| `OPS_GEO_DB` | `<data>/geo.db` | |
| `OPS_TRUST_PROXY` | off | `1` behind Caddy: client IP = the last `X-Forwarded-For` entry |
| `OPS_ALLOWED_ORIGINS` | `https://leeway.icu` | comma list |
| `OPS_ALLOW_LOCALHOST` | off | tests only |
| `OPS_PUBLIC_URL` | | dashboard origin (CSRF Origin check, links in Telegram) |
| `OPS_SITE_DIR` | `../../site` | where the community JSON files are |
| `OPS_COMMUNITY_DEMO` | off | `1` = use the site's demo files on the leaderboard page |
| `OPS_TELEGRAM_BOT_TOKEN`, `OPS_TELEGRAM_CHAT_ID` | | optional notices |
| `OPS_TELEGRAM_INCLUDE_TEXT`, `OPS_TELEGRAM_INCLUDE_CONTACT` | off | |

Storage is SQLite through `node:sqlite` (built into Node 22.13+; Node 24 in the container). Why not append-only JSONL: the dashboard needs grouped and distinct counts, filtered ticket lists and lookups by prefix, and retention has to delete rows; JSONL would mean full scans and file rewrites. The audit table is append-only (a trigger refuses `UPDATE`).

## 8. Runbook (shared VPS)

The edge Caddy on this host runs in docker (`edge-caddy-1`, `/opt/edge`), so it cannot reach the host's 127.0.0.1. Run Leeway Ops as a container on the `edge` network (`deploy/leeway-ops/docker-compose.yml`): no host port is published, so it is as closed as a 127.0.0.1 service. `deploy/leeway-ops/leeway-ops.service` is the systemd alternative for a host-level proxy. **Never run `deploy/setup.sh` on this host, and touch nothing in `/opt/edge` except adding the site file.**

**First install** (after this branch is merged and the auto-pull has updated `/opt/leeway/repo`):

```sh
# 0. DNS: A record ops.leeway.icu -> the VPS IP (at the registrar)

# 1. Secrets (run on your own machine or the server; nothing below lands in shell history except the outputs)
cd /opt/leeway/repo/community
docker run --rm -it -v "$PWD":/c:ro -w /c node:24-alpine node ops/scripts/hash-password.mjs   # -> OPS_ADMIN_HASH=...
docker run --rm -v "$PWD":/c:ro -w /c node:24-alpine node ops/scripts/setup-totp.mjs          # -> OPS_TOTP_SECRET=... + otpauth://
#    add the otpauth URI to your authenticator app (paste it, or `qrencode -t ansiutf8 '<uri>'` locally)

# 2. Files
sudo install -d -m 755 /opt/leeway/ops
sudo cp /opt/leeway/repo/deploy/leeway-ops/docker-compose.yml /opt/leeway/ops/
sudo install -m 600 /opt/leeway/repo/deploy/leeway-ops/ops.env.example /opt/leeway/ops/ops.env
sudo nano /opt/leeway/ops/ops.env        # paste OPS_ADMIN_HASH, OPS_TOTP_SECRET, optional Telegram
sudo install -d -o 1000 -g 1000 -m 700 /var/lib/leeway-ops

# 3. Offline IP data (needs outbound HTTPS; ~12 MB download, ~15 s build)
cd /opt/leeway/ops && sudo docker compose run --rm ops node ops/scripts/refresh-geo.mjs

# 4. Start and check
sudo docker compose up -d && sudo docker compose logs --tail=20 ops
sudo docker exec leeway-ops wget -qO- http://127.0.0.1:8790/api/health

# 5. Edge site (validate before reload; a bad file would break every project on the host)
sudo cp /opt/leeway/repo/deploy/leeway-ops/ops.caddy /opt/edge/sites/leeway-ops.caddy
#    and add the @opsapi block from the bottom of ops.caddy inside the leeway.icu block of /opt/edge/sites/leeway.caddy
docker exec edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker exec edge-caddy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile

# 6. Open https://ops.leeway.icu/ops/, sign in, check the Audit log page shows login.ok
```

**Scheduled jobs** (`/etc/cron.d/leeway-ops`):

```
# Tor exit list daily, DB-IP monthly (the script always fetches all; DB-IP is cached by month on their side)
17 4 * * *  root  cd /opt/leeway/ops && docker compose run --rm ops node ops/scripts/refresh-geo.mjs >> /var/log/leeway-ops-geo.log 2>&1 && docker kill -s HUP leeway-ops
# Backup (ops.db holds tickets with contacts: keep backups private, 0600)
30 4 * * *  root  sqlite3 /var/lib/leeway-ops/ops.db ".backup '/var/backups/leeway-ops-$(date +\%u).db'" && chmod 600 /var/backups/leeway-ops-*.db
```

(`sqlite3` on the host: `apt install sqlite3`, or skip the backup line and copy the file while the container is stopped.) Backups rotate weekly by weekday, so a deleted ticket or erased IP is gone from them after 7 days.

**Code updates**: the cron auto-pull updates `/opt/leeway/repo`, but the running process keeps the old code: `cd /opt/leeway/ops && sudo docker compose restart ops` after a change in `community/ops/`. The leaderboard page reads the site JSON files live.

**Rotate the password or TOTP**: generate a new value, edit `ops.env`, `docker compose up -d` (recreates the container). To sign out every session: `sqlite3 /var/lib/leeway-ops/ops.db 'DELETE FROM sessions'`.

**Troubleshooting**: `docker compose logs ops` (no request logs by design; retention runs are logged hourly). "Sign-in is not configured" = hash or TOTP secret missing. Every login returns "wrong code": check the phone's clock (±30 s). The live tile stays at 0: the site does not send events yet, or consent was not given. Country column empty: `geo.db` missing, rerun step 3.

**Remove**: `docker compose down`, delete `/opt/edge/sites/leeway-ops.caddy` and the `@opsapi` block, reload the edge, `rm -rf /var/lib/leeway-ops`.

## 9. Tests

`cd community && npm run test:ops` (Node 22.13+, offline, about 15 s): pure helpers (IP truncation, visitor ids, path/referrer normalisation, bot rules), fixture geo databases (CSV and .csv.gz, Tor, hosting lists, IPv6, malformed rows, a bad refresh keeping the old file), event ingest over real HTTP (consent assumptions: 204, no cookie; normalisation; bots; 2 KB cap; rate limit; **no full IP anywhere in the analytics tables or the database file**), tickets (validation, honeypot, security notice, per-network and global limits, mocked Telegram without contact data), auth (scrypt, RFC 4226/6238 vectors, TOTP replay, login CSRF, throttling and unlock, session cookie flags, idle expiry, CSRF and Origin on mutations, append-only audit), the IP checker, retention (aggregation, 90-day deletion, 14-day IP erasure, spam and contact erasure, idempotence), CORS and the leaderboard loader on the site's demo files. `ops/test/site-contract.test.mjs` (also in `test:ops`) checks the site's form and analytics rules (`site/js/ops-rules.js`: ticket kinds, message length, contact formats, referrer) against this service's own validation, and `server/scripts/check-site-claims.mjs` checks that the retention periods on privacy.html equal `RETENTION`.
