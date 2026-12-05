# Leeway Ops

A small self-hosted backend for leeway.icu plus a private owner dashboard:

- **Traffic**: pageviews and visitors per day, top pages, referrers, UTM campaigns, countries, bot share, the last 30 minutes live. Only visits **after the visitor accepted analytics** reach it.
- **Tickets**: bug reports, reviews, error pointers, questions and (restricted) security notes from the site's form, with an inbox (filters, search by id, text or contact), statuses, internal notes, spam marking, deletion, a reply link and a "copy as GitHub issue" export (title and body) without contact data. Optional Telegram notice to the owner.
- **Leaderboard**: the community's ranked users, read from the public files the community tools already publish, plus an opt-in "ticket contributors" board.
- **IP checker**: country, ASN and organisation, Tor / hosting / VPN hints, and the **tickets** from the same /24 or /48, from **offline** databases only. Consented analytics events are never shown there.

Code: `community/ops/` (Node built-ins only, no npm dependency). Deploy files: `deploy/leeway-ops/`. Deploying it on the shared VPS step by step: **[docs/OPS-DEPLOY.md](OPS-DEPLOY.md)**. Tests: `cd community && npm run test:ops` (offline) and `npm run test:site-browser` (needs Chrome).

```
browser (after consent) --POST /api/t/event--> edge Caddy --> leeway-ops:8790 --> ops.db (SQLite)
site ticket form ------POST /api/tickets----->     |   (X-Leeway-Proxy)   |   \-> Telegram sendMessage (optional, no contact)
owner -- https://ops.leeway.icu/ops/ (password + TOTP) --/               |
                                                     geo.db (DB-IP Lite, Tor exits, hosting ASNs; offline)
                                                     /repo/site/{leaderboard,bounties,rewards,contest}/*.json (read-only)
```

## 1. API contract (shared with the site)

All endpoints accept requests from `https://leeway.icu` only (CORS and an `Origin` check; `http://localhost` and `http://127.0.0.1` are accepted only with `OPS_ALLOW_LOCALHOST=1`, for tests). `https://www.leeway.icu` is not needed: the edge answers it with a 301 to `https://leeway.icu` (path kept), so no page is ever served from it. The site calls the API same-origin as `https://leeway.icu/api/...` (recommended, see the Caddy snippet) or cross-origin at `https://ops.leeway.icu/api/...`. No cookies are used or set by the API; send requests without credentials.

Every `429` carries `{"error": "...", "scope": "network" | "global"}`: `network` is the caller's /24 (IPv4) or /40 (IPv6); `global` is everyone together, and the site shows a different message for it.

### `POST /api/t/event` → `204`

```json
{ "type": "pageview", "path": "/docs.html?utm_source=x", "ref": "https://www.google.com/", "utm_source": "x", "utm_medium": "social", "utm_campaign": "launch", "lang": "en-US", "screen": "1920x1080" }
```

- Send it **only after analytics consent** (the cookie banner). The service cannot see the banner and trusts this.
- `Content-Type: application/json`, or `text/plain` (so `navigator.sendBeacon(url, JSON.stringify(body))` works). Body at most 2 KB (`413` above).
- `path` must be a path on leeway.icu; any query except `utm_*` is dropped; `/index.html` becomes `/`. `utm_*` can be given as fields or in the path's query. `ref` keeps the host only (`google.com`); our own site counts as no referrer. `lang` keeps the primary subtag (`en`). `screen` is rounded to 10 px.
- Send `screen`. A request without `Origin` or without `screen` is stored as a bot ("no JS"), excluded from the main numbers.
- Errors: `400` invalid body, `403` foreign origin, `415` other content type, `429` more than 120 events per minute from one IPv4 /24 or **IPv6 /40** (one subscriber or server often holds many /48s, so the limit counts the whole /40; the stored prefix is still the /48), or 6000 per minute in total (a network over its own limit does not use up the global allowance), `503` while the database is over its size cap and nothing is left to prune.

### `POST /api/tickets` → `200 {"id":"T-XXXXXX"}`

```json
{ "kind": "bug", "message": "10..4000 characters", "page": "/docs.html", "rating": 5, "contact": "me@example.com", "website": "", "ts": 1765000000000 }
```

- `kind`: `bug` | `review` | `error` | `question` | `security`. `message`: 10 to 4000 characters, counted as code points after control characters are removed and the text is trimmed (an emoji is one; the form's counter counts the same way). `rating` 1-5, reviews only. `contact` optional: an email or a Telegram handle (`@name`, `name`, `t.me/name`). `page`: a leeway.icu path, kept with its `#anchor` and without its query string; another site's address keeps only its origin and path; anything that is not http(s) is dropped. `website` is the honeypot and must be empty. `ts` is the client clock in ms **when the ticket is sent** (required; more than a day off only marks the ticket "suspect").
- `kind: "security"` is stored as **restricted** and the response adds `notice`: "Your ticket was stored as restricted: only the maintainer can open it", plus the private advisory link and security@leeway.icu. Show that notice to the user. The same wording is used by the form, feedback.html and privacy.html (`SECURITY_RESTRICTED`, checked by `ops/test/site-contract.test.mjs`).
- A filled honeypot gets a normal-looking `{id}` but nothing is stored or sent.
- Errors: `400 {"error": "..."}` (a human-readable reason to show), `403` missing or foreign `Origin`, `413` over 16 KB, `415`, `429` with `Retry-After` in seconds, counted to the moment a slot frees up (5 accepted tickets per hour per /24 or /48; 30 attempts per hour per /24 or IPv6 /40). Over 10 tickets per hour from one IPv6 /40 (or IPv4 /24), 20 from one IPv6 /32, or 60 from all networks, a ticket is still accepted (`200`) but **held for review**: stored with `held = 1` and the note "held for review: over the hourly cap (...)", no Telegram notice per ticket (one owner alert an hour), so a burst from many networks cannot close the form for everyone (red team J L8). Held tickets are capped at 300 an hour; beyond that the answer is `429` with scope `global`.

### `GET /api/health` → `200 {"ok":true,"version":"1.0.0"}`

## 2. Data collected

| What | Where | Content | Never stored |
|---|---|---|---|
| Pageview (after consent) | `events` | time, UTC day, normalised path, referrer host, utm source/medium/campaign, language subtag, rounded screen size, country, ASN and network class (isp / datacenter / tor / unknown), bot flag and reason, the IP **prefix** (/24 IPv4, /48 IPv6), a visitor id | the full IP, the user agent, cookies, any user id, query strings other than utm |
| Visitor id | `events.visitor` | `HMAC-SHA256(daily salt, IP prefix + user agent)`, 16 hex characters. The salt is random, changes every UTC day and lives **only in memory** (never on disk), so ids cannot be linked across days, and a copy of the database cannot be used to test guesses. A restart mid-day starts a new salt (returning visitors may count twice that day). | |
| Daily aggregates | `daily` | per day: pageviews and distinct visitors in total and per path, referrer, campaign, country, network class, language; bots by reason | prefixes, visitor ids |
| Ticket | `tickets`, `notes` | kind, message, page (path only, see above), rating, optional contact, client clock at sending, status, internal notes, spam/restricted/suspect flags, the **full IP for at most 14 days** (abuse handling only) and its prefix, an owner-recorded credit name when the reporter agreed | user agent, cookies |
| Owner security | `sessions`, `login_fail`, `audit` | SHA-256 of session cookies, CSRF tokens, failed-login times by prefix, an append-only audit log (logins, status changes, notes, spam, deletions, IP lookups by **prefix**) | passwords, TOTP codes, looked-up full IPs |

Analytics are **pseudonymous**: no cookies and no identifiers stored in the visitor's browser, but the rows (prefix, visitor id) could still relate to a person, so they are treated as personal data. The site's banner says exactly that ("pseudonymous, no cookies, no identifiers stored in your browser"), lists UTM tags and the network lookup, and never says "anonymous". The stored analytics prefix is used only to find and delete a flood of forged pageviews (section 3); it is never matched against tickets and never shown in the IP checker.

The service writes no per-request log. Telegram notices carry the ticket id, kind, page, rating, length and whether a contact was left; the message text and the contact are added only if the owner sets `OPS_TELEGRAM_INCLUDE_TEXT=1` / `OPS_TELEGRAM_INCLUDE_CONTACT=1` (restricted tickets never carry text). privacy.html promises the default (no text, no contact): update it before turning either on. **Owner alerts** go to the same chat, at most one per kind per 10 minutes, never with a password or code: the correct password with a wrong code, a valid code with a wrong password, sign-in switching to guarded mode (section 5), the database at 80% of its cap, and pruning at the cap. The login alerts name the network prefix of the attempt.

Unauthenticated noise in the audit log (bad login form tokens, failed and refused sign-ins) is collapsed: one row per minute per action and network, with a repeat count (×N on the Audit page), and once 30 such rows exist in a minute, further networks fold into one "many networks" row. Every attempt is still counted; nothing can flood the log.

### Bots

Flagged events are kept (the dashboard shows the bot share) but excluded from visitors, pageviews and every top list: user agents of crawlers, previews, headless browsers and HTTP libraries (`BOT_UA_RE` in `lib/analytics.mjs`), datacenter / hosting ASNs, and requests without `Origin` or `screen` ("no JS"). Tor users are not bots; they are counted with class `tor`.

## 3. Retention and erasure

Run every hour by the service (also `node ops/scripts/retention.mjs`), constants in `lib/db.mjs` (`RETENTION`):

| Data | Kept |
|---|---|
| Raw pageview events (with prefix and visitor id) | **90 days**, then deleted; each finished UTC day is first rolled into `daily`. Earlier when the size cap is reached (below). |
| Daily aggregates | kept (no personal data) |
| Full IP on a ticket | **14 days**, then erased; the /24 or /48 prefix stays with the ticket |
| Spam tickets | 30 days after being marked |
| Contact on a closed (resolved / wontfix) ticket | erased 180 days after closing, unless the reporter agreed to be credited |
| Closed tickets and their notes | 2 years after closing |
| Audit log | 1 year |
| Failed logins | 1 day; sessions: until expiry (8 h absolute, 60 min idle) |
| Backups (`scripts/backup.mjs`) | 7 rotating daily files, each overwritten after 7 days; **no full IPs**, no sessions |
| geo.db | replaced on every refresh (public data, no visitor data) |

**Erasure is physical, not only logical.** Every connection runs `PRAGMA secure_delete=ON` (deleted and shrunk records are overwritten with zeros). That alone is not enough: when SQLite rebalances a b-tree page it re-lays the live records and leaves stale copies of them in the page's unused space, and a record deleted later can survive as such a copy. So whenever retention erases or deletes ticket data (and on every dashboard deletion), the `tickets` and `notes` tables are rebuilt into fresh pages (the old pages are freed and zeroed); once a UTC day the whole file is `VACUUM`ed (needs free space the size of `ops.db` in `SQLITE_TMPDIR`, and requests wait while it runs, a few seconds for a database of some hundred MB); and every run ends with `PRAGMA wal_checkpoint(TRUNCATE)`, so old page versions do not linger in `ops.db-wal`. A database written by an earlier version is rewritten once when this version opens it. `ops/test/ops.test.mjs` checks this with a byte scan of `ops.db` and `ops.db-wal` after retention (120 tickets with unique markers: no erased IP, deleted spam ticket, erased contact or deleted closed ticket is left).

**Size cap** (`OPS_MAX_DB_MB`, default 1024): the bytes of data (database pages that hold data; free pages are reused before the file grows, and the `-wal` file is checkpointed every ~4 MB and truncated hourly) are checked every 500 events or every minute, and hourly. Above 80% the owner gets a warning. Above the cap, finished days are rolled into `daily` first, then raw events are deleted oldest first (rows of already aggregated days before today's) until usage is at most 90% of the cap; the owner is alerted, the Audit log gets a `storage.prune` row and the Traffic page says how many raw events went (today's pruned rows are lost from today's totals). If the database is still over the cap with no raw event left, new events are refused (`503`) until the owner acts (tickets keep working). Worst case before the cap: 6000 events per minute is ~8.6 million a day at ~400 bytes each.

**Deletion request** for a ticket: find it in the inbox (search by id, text or contact) and press **Delete ticket** (a confirmation box; a restricted ticket also needs its id typed in; audited as `ticket.delete` with id, kind and status, never the content). Analytics rows cannot be tied to a person by name or email, so there is nothing to look up for them. Backups lose a deleted ticket within 7 days.

**Flood of forged pageviews**: delete them by prefix and time from inside the container (docs/OPS-DEPLOY.md, "SQL from the container"), then let the next daily aggregation run, or delete the `aggregated_days` row of an affected finished day first so it is rolled up again.

## 4. Legal basis (GDPR)

- **Analytics: consent (Art. 6(1)(a), and ePrivacy Art. 5(3) for reading screen size / sending the beacon).** The site sends events only after the visitor accepts analytics in the banner, and must let them withdraw it as easily (stop sending). The data is pseudonymous: no full IP, no cookie, a daily-rotating keyed hash. Consented analytics are not used for anything else: in particular never for abuse lookups (the IP checker shows tickets only).
- **Tickets: legitimate interest (Art. 6(1)(f))** in answering reports and fixing bugs; the contact is optional and used only to reply. Credit on the contributors board only with the reporter's agreement (consent), recorded by the owner on the ticket.
- **Anti-abuse: legitimate interest (Art. 6(1)(f))**: the full IP on a ticket for 14 days, prefixes, rate limits, the IP checker (tickets only) and bot flags, to keep the form and the numbers usable. The IP checker uses offline databases only: no visitor IP is ever sent to a third party.
- Processor: none for analytics and tickets (self-hosted). Telegram receives the notice text (see above) if the owner enables notices.

## 5. Security

- **Owner login**: password checked against a scrypt hash (`OPS_ADMIN_HASH`, N=32768, r=8, p=1) **and** a TOTP code (RFC 6238, SHA-1, 6 digits, 30 s, ±1 step; a code is accepted once, replays are refused). Secrets come from the environment only and are never logged.
- **Throttling, without a global lockout**:
  - 5 failed logins from one /24 (or /48) in 15 minutes lock **that network** out; the page says how many minutes are left (`Retry-After`). Recovery: wait, use another network, or run `scripts/unlock.mjs`.
  - 20 failures from all networks together in 15 minutes do **not** lock anyone out (before, they did, so anyone could lock the owner out). They switch sign-in to **guarded** mode: the authenticator code is checked first, and only a valid, unused code gets the password checked. Attempts without one are refused at once with their own message, without running scrypt (no CPU cost to the attacker's benefit); the owner, who has the code, signs in normally, audited as `login.ok` "while sign-in was guarded". The owner is alerted when guarded mode starts. While guarded, a valid code with a wrong password gets the **same** answer as a wrong code (HTTP 429, the same text), and a code that verified is spent at once, whatever the password: one guessed code buys at most one password guess (red team J L7). The answer time can still show that scrypt ran; the code it confirms is already used.
  - The correct password with a wrong or reused code sends the owner a Telegram alert (no secrets): either a mistyped code, or someone has the password.
  - Every attempt is audited (collapsed per minute and network, section 2).
  - **Unlock / recovery**: `node ops/scripts/unlock.mjs` (`--status` to look first, `--network <prefix>` for one network, `--sessions` to also sign everyone out). It clears the failed-login counters in the database, takes effect at once and is audited as `login.unlock`. On the VPS: `cd /opt/leeway/ops && sudo docker compose exec ops node ops/scripts/unlock.mjs`.
- **Session**: `__Host-leeway_ops` cookie, `HttpOnly; Secure; SameSite=Strict; Path=/`, 8 h absolute, 60 min idle; only its SHA-256 is stored. The live tile's 30-second polling does not count as activity, so an unattended tab still signs out after 60 idle minutes. **Sign out everywhere** (Audit log page) deletes every session.
- **CSRF**: every mutation needs the session's CSRF token in the form, plus an `Origin` equal to the dashboard's when the browser sends one; the login form uses a double-submit cookie, kept while it is valid so that loading the page again (a second tab, or the browser's `/favicon.ico` that the edge redirects to `/ops/`) does not void a form that is already open.
- **Pages**: server-rendered, everything escaped, `Content-Security-Policy: default-src 'none'; style-src 'self'; script-src 'self'; …; frame-ancestors 'none'`, `no-store`, `noindex`, `Referrer-Policy: same-origin` (with `no-referrer` browsers send `Origin: null` on the dashboard's own form posts, which the Origin check refuses). One same-origin script (copy buttons, live refresh); no external script, font or image. Static assets are looked up in a `Map` (no `Object.prototype` names).
- **Client IP behind a proxy**: with `OPS_TRUST_PROXY=1` the client IP is the last `X-Forwarded-For` entry, but only from a trusted proxy: the loopback address always (a Caddy on the same host), the addresses or host names in `OPS_TRUSTED_PROXIES`, and, when `OPS_PROXY_SECRET` is set, only requests that carry it in `X-Leeway-Proxy` (the edge Caddy sets it, docs/OPS-DEPLOY.md). On the shared VPS other projects' containers sit on the same docker network and can reach the service directly; without the secret they could pick any client IP (and dodge or frame rate limits). From an untrusted peer the TCP address counts.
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
| `OPS_TRUST_PROXY` | off | `1` behind a proxy: client IP = the last `X-Forwarded-For` entry, from a trusted proxy only |
| `OPS_PROXY_SECRET` | | shared secret the edge Caddy sends in `X-Leeway-Proxy` (at least 24 characters; required on the shared VPS) |
| `OPS_TRUSTED_PROXIES` | | comma list of proxy IPs, CIDRs or host names (resolved every minute), in addition to loopback |
| `OPS_ALLOWED_ORIGINS` | `https://leeway.icu` | comma list |
| `OPS_ALLOW_LOCALHOST` | off | tests only |
| `OPS_PUBLIC_URL` | | dashboard origin (CSRF Origin check, links in Telegram) |
| `OPS_SITE_DIR` | `../../site` | where the community JSON files are |
| `OPS_COMMUNITY_DEMO` | off | `1` = use the site's demo files on the leaderboard page |
| `OPS_MAX_DB_MB` | `1024` | size cap (section 3) |
| `SQLITE_TMPDIR` | system temp | where the daily VACUUM writes its temporary copy (the container sets `/data`) |
| `OPS_TELEGRAM_BOT_TOKEN`, `OPS_TELEGRAM_CHAT_ID` | | optional notices and owner alerts |
| `OPS_TELEGRAM_INCLUDE_TEXT`, `OPS_TELEGRAM_INCLUDE_CONTACT` | off | |

Storage is SQLite through `node:sqlite` (built into Node 22.13+; Node 24 in the container). Why not append-only JSONL: the dashboard needs grouped and distinct counts, filtered ticket lists and lookups by prefix, and retention has to delete rows; JSONL would mean full scans and file rewrites. The audit table is append-only (a trigger refuses any `UPDATE` except growing the repeat count of a collapsed row).

## 8. Runbook

The full first install, the Caddy blocks, TOTP enrolment, lockout recovery, backup and restore, SQL from the container and removal are in **[docs/OPS-DEPLOY.md](OPS-DEPLOY.md)**. In short: Leeway Ops runs as a container on the shared `edge` docker network (`deploy/leeway-ops/docker-compose.yml`); no host port is published, but other containers on that network can reach it, so the edge Caddy proves itself with `OPS_PROXY_SECRET`. `deploy/leeway-ops/leeway-ops.service` is the systemd alternative for a host-level proxy. **Never run `deploy/setup.sh` on this host, and touch nothing in `/opt/edge` except the two site files.**

**Code updates**: the cron auto-pull updates `/opt/leeway/repo`, but the running process keeps the old code: `cd /opt/leeway/ops && sudo docker compose restart ops` after a change in `community/ops/`. The leaderboard page reads the site JSON files live.

**Troubleshooting**: `docker compose logs ops` (no request logs by design; retention runs are logged hourly). "Sign-in is not configured" = hash or TOTP secret missing. Every login returns "wrong code": check the phone's clock (±30 s). "Sign-in is guarded": many failures from several networks; sign in with the password and a fresh code, or see docs/OPS-DEPLOY.md, "Locked out". Every visitor shows the same network: `OPS_PROXY_SECRET` is missing or differs between `ops.env` and the Caddy files. The live tile stays at 0: the site does not send events yet, or consent was not given. Country column empty: `geo.db` missing.

## 9. Tests

`cd community && npm run test:ops` (Node 22.13+, offline, about 15 s): pure helpers (IP truncation, the IPv6 /40 rate key, CIDR matching, visitor ids, path/referrer normalisation, bot rules), fixture geo databases (CSV and .csv.gz, Tor, hosting lists, IPv6, malformed rows, a bad refresh keeping the old file), event ingest over real HTTP (consent assumptions: 204, no cookie; normalisation; bots; 2 KB cap; per-network and IPv6 /40 rate limits with scopes; **no full IP anywhere in the analytics tables or the database file**), tickets (validation, page rule, honeypot, the shared security notice, per-network and global limits with scopes, mocked Telegram without contact data), the GitHub export (separate title, every @mention removed, emoji not split), auth (scrypt, RFC 4226/6238 vectors, TOTP replay, login CSRF, the per-network lock with its countdown, guarded mode instead of a global lockout, owner alerts and their cooldown, `unlock.mjs`, session cookie flags, idle expiry that live polling does not extend, sign out everywhere, CSRF and Origin on mutations, append-only and collapsed audit rows), the IP checker (tickets only), ticket search, deletion (confirmations, audit without content), retention (aggregation, 90-day deletion, 14-day IP erasure, spam and contact erasure, idempotence), **physical erasure** (a byte scan of `ops.db` and `ops.db-wal` after retention, the one-time rewrite of an old database), `backup.mjs` (no full IP in the backup), the size cap (pruning oldest first, totals kept, alert, `503`), proxy trust (`OPS_PROXY_SECRET`), `hash-password.mjs` in a simulated raw-mode terminal (typing, pastes with CR, CRLF or LF, both entries in one paste, backspace, escape sequences) and piped, CORS and the leaderboard loader on the site's demo files.

`ops/test/site-contract.test.mjs` (also in `test:ops`) checks the site's form and analytics rules (`site/js/ops-rules.js`: ticket kinds, message length, contact formats, the page field, the security wording, referrer) against this service's own validation, plus the banner, settings, feedback and privacy wording. `npm run test:site-browser -- <dir with node_modules/puppeteer-core> [chrome]` drives a real Chrome: the docs `/` shortcut does not fire inside the feedback form or any field, the counter counts like the service, `ts` is the send time, global and network 429s read differently, and privacy.html anchors land below the fixed nav. `server/scripts/check-site-claims.mjs` checks that the retention periods on privacy.html equal `RETENTION`.
