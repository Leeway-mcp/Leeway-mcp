# Deploying Leeway Ops (wave 2) and Crew Pass

The step-by-step deployment on the shared VPS, plus recovery, backups and day-to-day commands. Design, data and privacy:
[docs/OPS.md](OPS.md). This replaces the earlier Russian draft (`DEPLOY.ru.md`).

**Order across releases: Ops first, then crew, then the site.** Wave 2 (cookie consent, analytics, tickets, owner
dashboard: steps 0-11) goes live first. Crew Pass (`release/crew`, which contains wave 2) follows in its own section,
[Crew Pass (release/crew)](#crew-pass-releasecrew-after-ops-before-the-site): its service and `/api/crew` come up
before `main` moves, so the site changes go live last.

- Server: the shared VPS that also hosts other projects. The edge Caddy runs in docker (`edge-caddy-1`, compose in
  `/opt/edge`) and owns ports 80/443; each project adds a site file under `/opt/edge/sites/`.
- **Never run `deploy/setup.sh` on this host** (it installs nginx and a firewall that would fight the edge Caddy).
  **In `/opt/edge`, touch only the two site files named below.** Validate before every reload: a broken site file
  breaks every project on the host.
- Commands are run as the deploy user with `sudo`. Placeholders look like `<THIS>`.

## Why this order

`/opt/leeway/repo` pulls `main` every 10 minutes and the site is served straight from it. As soon as `main` with
wave 2 is pushed, the banner, analytics and the ticket form are live within 10 minutes. So: first run Leeway Ops from a
separate checkout of the branch and open `/api` on leeway.icu, and only then push `main`. The current site never
calls `/api`, so opening it early breaks nothing.

## 0. Checks before you start (read-only)

```sh
dig +short ops.leeway.icu                         # must print the VPS address; add an A record "ops" first if not
docker exec edge-caddy-1 caddy version            # v2.8 or newer: use log_skip as written; v2.5-2.7: write skip_log instead
sudo cat /opt/edge/sites/leeway.caddy             # the current leeway.icu site block (compare with step 7)
sudo cp /opt/edge/sites/leeway.caddy /root/leeway.caddy.bak-$(date +%F)
curl -sI https://www.leeway.icu | head -3         # expected: 301 to https://leeway.icu/
```

**www.leeway.icu** (checked on 4 December 2026 with `curl -sI https://www.leeway.icu`): the edge answers
`301 Moved Permanently` with `Location: https://leeway.icu/`, and keeps the path (`/docs.html?x=1` goes to
`https://leeway.icu/docs.html?x=1`). No page is served from www, so no browser ever sends `Origin: https://www.leeway.icu`
and `OPS_ALLOWED_ORIGINS` stays `https://leeway.icu`. If www ever serves the site itself instead of redirecting, add it:
`OPS_ALLOWED_ORIGINS=https://leeway.icu,https://www.leeway.icu` in `docker-compose.yml`.

**Caddy version**: `log_skip` (used in both site blocks below, so `/api` and the dashboard never reach an access log)
exists since Caddy 2.8. In Caddy 2.5 to 2.7 the same directive is called `skip_log`; if `caddy version` prints an
older release, write `skip_log` wherever this guide says `log_skip`. `caddy validate` (steps 6 and 7) catches a wrong
name before anything is reloaded.

## 1. Push the branch (not `main`)

```sh
git push origin release/wave2          # the branch only; main stays as it is for now
```

## 2. A separate checkout for Leeway Ops (temporary)

```sh
sudo git clone --depth 1 --branch release/wave2 https://github.com/Leeway-mcp/Leeway-mcp.git /opt/leeway/ops-src
```

## 3. Secrets: password, authenticator, proxy secret

```sh
cd /opt/leeway/ops-src/community
sudo docker run --rm -it -v "$PWD":/c:ro -w /c node:24-alpine node ops/scripts/hash-password.mjs   # -> OPS_ADMIN_HASH=...
sudo docker run --rm -v "$PWD":/c:ro -w /c node:24-alpine node ops/scripts/setup-totp.mjs          # -> OPS_TOTP_SECRET=... and an otpauth:// URI
openssl rand -hex 24                                                                               # -> OPS_PROXY_SECRET
```

- **Password**: at least 12 characters, a passphrase is best; keep it in your password manager. The input is hidden.
  Pasting works: a paste that ends with Enter (CR, LF or CRLF) counts as one entry, and if you paste both entries at
  once the second line answers "Repeat". The password never appears in files, logs or shell history.
- **Authenticator (TOTP enrolment)**: no QR code is needed. In the authenticator app (Aegis, Google Authenticator,
  Microsoft Authenticator, 1Password, Bitwarden, ...) choose **"Enter a setup key"** (also called "Enter code
  manually" or "Add manually"):
  - account name: `Leeway Ops`
  - key: the `OPS_TOTP_SECRET` value (the base32 letters after `=`)
  - type: **Time based** (TOTP). SHA-1, 6 digits and 30 seconds are the defaults; leave them.

  Never paste the secret or the `otpauth://` URI into an online QR generator: it is the second factor itself. Pasting
  the URI as text into an app that accepts it, or `qrencode -t ansiutf8 '<URI>'` on your own machine, also works.
- **Proxy secret**: the edge Caddy sends it in the `X-Leeway-Proxy` header, and Leeway Ops believes `X-Forwarded-For`
  only when the header carries it (why: "The shared edge network" below). It goes into `ops.env` and into both
  edge site files.

## 4. Files and compose

```sh
sudo install -d -m 755 /opt/leeway/ops
sudo cp /opt/leeway/ops-src/deploy/leeway-ops/docker-compose.yml /opt/leeway/ops/
sudo install -m 600 /opt/leeway/ops-src/deploy/leeway-ops/ops.env.example /opt/leeway/ops/ops.env
sudo nano /opt/leeway/ops/ops.env        # OPS_ADMIN_HASH, OPS_TOTP_SECRET, OPS_PROXY_SECRET; Telegram optional
sudo install -d -o 1000 -g 1000 -m 700 /var/lib/leeway-ops /var/backups/leeway-ops
# TEMPORARY: in /opt/leeway/ops/docker-compose.yml change the line
#     - /opt/leeway/repo:/repo:ro      to      - /opt/leeway/ops-src:/repo:ro
```

- Leave `OPS_TELEGRAM_INCLUDE_TEXT` and `OPS_TELEGRAM_INCLUDE_CONTACT` at `0`: privacy.html promises ticket notices
  without the text or the contact. Do not set `OPS_COMMUNITY_DEMO` or `OPS_ALLOW_LOCALHOST` (tests only).
- With a Telegram bot token and chat id, the same chat also gets owner alerts (correct password with a wrong code,
  guarded sign-in, database size), never with a password or code.
- Check the authenticator without the secret landing in shell history:

  ```sh
  sudo docker run --rm --env-file /opt/leeway/ops/ops.env -v /opt/leeway/ops-src/community:/c:ro -w /c node:24-alpine \
    node ops/scripts/setup-totp.mjs --check <code from the app>          # -> Code OK.
  ```

## 5. Offline IP data and start

```sh
cd /opt/leeway/ops && sudo docker compose run --rm ops node ops/scripts/refresh-geo.mjs   # ~12 MB download, ~15 s
sudo docker compose up -d && sudo docker compose logs --tail=20 ops
sudo docker exec leeway-ops wget -qO- http://127.0.0.1:8790/api/health                    # {"ok":true,"version":"1.0.0"}
```

The log must not say "X-Forwarded-For is believed only from 127.0.0.1": that means `OPS_PROXY_SECRET` is empty.

## 6. Caddy: the dashboard at ops.leeway.icu

```sh
sudo install -m 600 /opt/leeway/ops-src/deploy/leeway-ops/ops.caddy /opt/edge/sites/leeway-ops.caddy
SECRET=$(sudo sed -n 's/^OPS_PROXY_SECRET=//p' /opt/leeway/ops/ops.env)
sudo sed -i "s/REPLACE_WITH_OPS_PROXY_SECRET/$SECRET/" /opt/edge/sites/leeway-ops.caddy; unset SECRET
sudo grep -c REPLACE_WITH /opt/edge/sites/leeway-ops.caddy            # must print 0
docker exec edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker exec edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
```

Open https://ops.leeway.icu/ops/, sign in (password and code), open **Audit log**: the `login.ok` row must show **your
own network** (for example `203.0.113.0/24`), not a `172.x` docker address. A `172.x` network means the secret in the
Caddy file and in `ops.env` differ.

## 7. Caddy: `/api` on leeway.icu (same origin)

The leeway.icu site file should end up like this. Keep anything else your current block has (compare with the copy
from step 0); what matters is that the `@opsapi` handle comes **before** the catch-all proxy (wrap the existing
`reverse_proxy leeway-web:8080` in `handle { }`), that it has `log_skip`, and both `header_up` lines:

```caddy
leeway.icu {
	encode gzip
	header Strict-Transport-Security "max-age=31536000"

	# Leeway Ops public API (same origin as the site): analytics events, tickets, health.
	@opsapi path /api/t/event /api/tickets /api/health
	handle @opsapi {
		log_skip
		reverse_proxy leeway-ops:8790 {
			header_up X-Forwarded-For {remote_host}
			header_up X-Leeway-Proxy "REPLACE_WITH_OPS_PROXY_SECRET"
		}
	}

	# Everything else: the static site container, as before.
	handle {
		reverse_proxy leeway-web:8080
	}
}

www.leeway.icu {
	redir https://leeway.icu{uri} permanent
}
```

`log_skip` is required (privacy.html promises that `/api` requests are not written to access logs; on Caddy 2.5-2.7
write `skip_log`), and so is overwriting `X-Forwarded-For` (otherwise a visitor could pick any IP). Then put the
secret in, validate, reload and check:

```sh
SECRET=$(sudo sed -n 's/^OPS_PROXY_SECRET=//p' /opt/leeway/ops/ops.env)
sudo sed -i "s/REPLACE_WITH_OPS_PROXY_SECRET/$SECRET/" /opt/edge/sites/leeway.caddy; unset SECRET
sudo chmod 600 /opt/edge/sites/leeway.caddy
docker exec edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker exec edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
curl -s https://leeway.icu/api/health          # {"ok":true,"version":"1.0.0"}
curl -sI https://leeway.icu/ | head -1         # the site still answers 200
```

## 8. Only now: `main`

```sh
git checkout main && git merge --ff-only release/wave2 && git push origin main
```

The cron pulls `main` into `/opt/leeway/repo` within 10 minutes. CI (check-site-claims) must be green.

## 9. Point Leeway Ops back at the main checkout

```sh
# in /opt/leeway/ops/docker-compose.yml restore:   - /opt/leeway/repo:/repo:ro
cd /opt/leeway/ops && sudo docker compose up -d && sudo docker exec leeway-ops wget -qO- http://127.0.0.1:8790/api/health
sudo rm -rf /opt/leeway/ops-src
```

After any later change in `community/ops/` (the cron pulls it): `cd /opt/leeway/ops && sudo docker compose restart ops`.

## 10. Live check

- leeway.icu in a private window: the banner shows; before **Accept analytics** the browser's network panel has no
  request to `/api/t/event`; after it, one request per page (204), and the dashboard's Live tile goes up.
- Footer → Feedback → send a test ticket: it shows up under Tickets with your network; delete it there (**Delete
  ticket**).
- A browser with Global Privacy Control or Do Not Track: no banner, no events.

## 11. Scheduled jobs

`/etc/cron.d/leeway-ops`:

```
# Tor exit list daily, DB-IP monthly (the script always fetches all; DB-IP is cached by month on their side)
17 4 * * *  root  cd /opt/leeway/ops && docker compose run --rm ops node ops/scripts/refresh-geo.mjs >> /var/log/leeway-ops-geo.log 2>&1 && docker kill -s HUP leeway-ops
# Backup without full IPs: /var/backups/leeway-ops/leeway-ops-<weekday>.db, 7 files, each overwritten a week later
30 4 * * *  root  docker exec leeway-ops node ops/scripts/backup.mjs /backups >> /var/log/leeway-ops-backup.log 2>&1
```

No `sqlite3` on the host is needed for anything: the backup runs inside the container.

## Locked out

| What the sign-in page says | What it means | What to do |
|---|---|---|
| "Too many failed attempts from your network. Try again in N minutes." | 5 failures from your /24 (or /48) in 15 minutes locked **that network** | Wait N minutes, or use another network (a phone hotspot), or unlock it (below) |
| "Sign-in is guarded after many failed attempts from several networks ..." | Someone failed 20+ times from several networks; nobody is locked out | Enter the password with a **fresh** code (wait for the next one if you just used it). You get in; the Audit log notes it |
| "Wrong password or code." | One of them is wrong, or the code was already used | Check the phone clock (±30 s); wait for the next code |

Unlock from the server (takes effect at once, no restart; written to the Audit log as `login.unlock`):

```sh
cd /opt/leeway/ops
sudo docker compose exec ops node ops/scripts/unlock.mjs --status                  # failures per network, LOCKED marks
sudo docker compose exec ops node ops/scripts/unlock.mjs                           # clear every network
sudo docker compose exec ops node ops/scripts/unlock.mjs --network 203.0.113.0/24  # or just one
sudo docker compose exec ops node ops/scripts/unlock.mjs --sessions                # also sign every session out
```

- **Lost the authenticator**: make a new TOTP secret (step 3), put it in `ops.env`, `sudo docker compose up -d`
  (recreates the container with the new value), enrol it again.
- **Forgot the password**: a new hash (step 3), `ops.env`, `sudo docker compose up -d`.
- **A Telegram alert says the correct password was used with a wrong code, and it was not you**: change the password now
  (next section), then **Sign out everywhere** (Audit log page) or `unlock.mjs --sessions`.

## Rotate the password or TOTP secret

Generate the new value (step 3), edit `/opt/leeway/ops/ops.env`, then `cd /opt/leeway/ops && sudo docker compose up -d`
(a restart is not enough: `up -d` recreates the container with the new environment). Sign out everywhere afterwards.
For a new proxy secret, change it in `ops.env` and in both edge site files at the same time, validate, reload the edge,
then `docker compose up -d`.

## Backup and restore

**Backup**: the cron line above, or by hand: `sudo docker exec leeway-ops node ops/scripts/backup.mjs /backups`.
It writes `/var/backups/leeway-ops/leeway-ops-<1-7>.db` (1 = Monday, UTC), mode 0600: a consistent copy taken while
the service runs, **without any full IP address** (the /24 or /48 prefix stays), without sessions or failed-login
counters, compacted so nothing erased is left in it. It still holds tickets and contacts, so keep it private. Each
file is overwritten a week later, so a ticket deleted from the live database is gone from every backup within
7 days, as privacy.html says. If you copy backups off the server, delete those copies within 7 days too.

**Restore**:

```sh
cd /opt/leeway/ops
sudo docker compose stop ops
sudo mv /var/lib/leeway-ops/ops.db /var/lib/leeway-ops/ops.db.before-restore
sudo rm -f /var/lib/leeway-ops/ops.db-wal /var/lib/leeway-ops/ops.db-shm
sudo install -o 1000 -g 1000 -m 600 /var/backups/leeway-ops/leeway-ops-<N>.db /var/lib/leeway-ops/ops.db
sudo docker compose start ops && sudo docker compose logs --tail=5 ops
# once the dashboard looks right (it holds full IPs and newer tickets, so do not keep it):
sudo rm /var/lib/leeway-ops/ops.db.before-restore
```

After a restore: sign in again (sessions are not in backups); restored tickets have no full IP (only the prefix);
tickets deleted after the backup was taken are back, so delete them again (the `ticket.delete` rows in the old
database's Audit log list them: look before you remove `ops.db.before-restore`).

## SQL from the container

The host needs no `sqlite3`: run Node's built-in `node:sqlite` inside the running container. Reading is always safe
while the service runs (WAL mode); for changes, go through `lib/db.mjs` so `secure_delete` and the ticket-table rebuild
apply.

```sh
# row counts (read-only)
sudo docker exec leeway-ops node -e "const db=new (require('node:sqlite').DatabaseSync)('/data/ops.db',{readOnly:true}); for (const t of ['events','daily','tickets','notes','audit','sessions','login_fail']) console.log(t, db.prepare('SELECT COUNT(*) AS n FROM '+t).get().n)"

# tickets per status (read-only)
sudo docker exec leeway-ops node -e "const db=new (require('node:sqlite').DatabaseSync)('/data/ops.db',{readOnly:true}); console.table(db.prepare('SELECT status, COUNT(*) AS n FROM tickets GROUP BY status').all())"

# size in use, in MB (what the OPS_MAX_DB_MB cap compares)
sudo docker exec leeway-ops node --input-type=module -e "const {openDb}=await import('/repo/community/ops/lib/db.mjs'); const s=openDb('/data/ops.db'); console.log((s.usedBytes()/1048576).toFixed(1)); s.close()"

# delete one ticket for good (the dashboard's Delete button does the same)
sudo docker exec leeway-ops node --input-type=module -e "const {openDb}=await import('/repo/community/ops/lib/db.mjs'); const s=openDb('/data/ops.db'); console.log(s.deleteTicket('T-XXXXXX')); s.audit(Date.now(),'ticket.delete','T-XXXXXX','from the shell',null); s.close()"

# delete a flood of forged pageviews from one prefix in a time range (UTC)
sudo docker exec leeway-ops node --input-type=module -e "const {openDb}=await import('/repo/community/ops/lib/db.mjs'); const s=openDb('/data/ops.db'); const r=s.db.prepare('DELETE FROM events WHERE ip_prefix = ? AND ts BETWEEN ? AND ?').run('<PREFIX>', Date.parse('<FROM>Z'), Date.parse('<TO>Z')); console.log(r.changes+' events deleted'); s.checkpoint(); s.close()"
```

For a finished day that was already rolled up, also delete its row from `aggregated_days` (and its `daily` rows) so
the next hourly job aggregates it again from what is left. Sign every session out: `unlock.mjs --sessions` (above).

## The shared edge network

Leeway Ops publishes no host port, so nothing outside docker can reach it. It is **not** as closed as a service on
127.0.0.1, though: every container on the shared `edge` docker network, including other projects' containers, can
connect to `leeway-ops:8790` directly. The API and the dashboard behave the same for them as through Caddy (the
dashboard still needs password + TOTP). The one thing they could abuse is `X-Forwarded-For`: a container could claim
any client IP, to dodge the per-network limits or to get someone else's network locked out of the dashboard. So:

- Leeway Ops believes `X-Forwarded-For` only from a trusted proxy: loopback always, and with `OPS_PROXY_SECRET` set
  only requests that carry it in `X-Leeway-Proxy`. Only the edge Caddy knows it (it is in the two root-only site
  files). From anyone else the TCP peer address counts.
- Optionally also pin the edge container's address: `OPS_TRUSTED_PROXIES: edge-caddy-1` in `docker-compose.yml`
  (resolved on the edge network every minute, so a recreated edge container with a new address is picked up). With
  both set, a request needs the secret **and** that address.
- `deploy/leeway-web/Caddyfile` (the static site container) trusts `X-Forwarded-For` from private ranges for its own
  access log only; there it decides nothing but the (already shortened) IP in a log line.

## Remove

```sh
cd /opt/leeway/ops && sudo docker compose down
sudo rm /opt/edge/sites/leeway-ops.caddy
# take the @opsapi handle out of /opt/edge/sites/leeway.caddy (or restore the copy from step 0), then:
docker exec edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker exec edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
sudo rm -rf /var/lib/leeway-ops /var/backups/leeway-ops /etc/cron.d/leeway-ops
```

If the site already runs wave 2, it degrades quietly without `/api`: analytics send nothing and the form offers email.

## Crew Pass (release/crew): after Ops, before the site

The Crew Pass service (`community/crew/server.mjs`) is one container: the API behind `leeway.icu/api/crew`, the bot
@LeewayProBot, Wallet Watch (alerts through the same bot), agent alerts (the hosted Radar relay, webhook at
`leeway.icu/api/crew/hook/<feed id>`), agent profiles (files served at `leeway.icu/agent/`) and the hourly pass
re-check, with one SQLite file. Design:
`docs/design/crew-pass.md`; service and bot: `community/crew/README.md`; Wallet Watch: `community/crew/WATCH.md`.

**Order: Ops first, then crew, then the site.**

1. **Ops** (wave 2, steps 0-9 above) is live and `main` is `release/wave2`: `curl -s https://leeway.icu/api/health`
   answers `{"ok":true,...}`. `release/crew` contains wave 2, so it is never deployed without it.
2. **Crew**: the service runs from a temporary checkout of `release/crew` and `/api/crew` is opened on leeway.icu
   (steps C1-C7). The current site never calls `/api/crew`, so opening it early breaks nothing.
3. **The site**: only then `main` moves to `release/crew` (step C8). The cron publishes the crew pages, the footers
   and the privacy policy within 10 minutes, and the join links the bot hands out start working. Do the live check
   (C10) after this step, not before: until then `leeway.icu/crew/join.html` does not exist yet.

### C0. Checks (read-only)

```sh
curl -s https://leeway.icu/api/health                         # Ops is up: {"ok":true,"version":"1.0.0"}
git -C /opt/leeway/repo log -1 --oneline                      # main is release/wave2
docker exec edge-caddy-1 caddy version                        # 2.8+ for log_skip (2.5-2.7: write skip_log)
sudo cp /opt/edge/sites/leeway.caddy /root/leeway.caddy.bak-crew-$(date +%F)
```

### C1. Push the branch (not `main`)

```sh
git push origin release/crew
```

### C2. A temporary checkout, and the community dependencies

```sh
sudo git clone --depth 1 --branch release/crew https://github.com/Leeway-mcp/Leeway-mcp.git /opt/leeway/crew-src
# viem for the API (signatures, balances); re-run whenever community/package-lock.json changes
sudo docker run --rm -v /opt/leeway/crew-src/community:/c -w /c node:24-alpine npm ci --omit=dev --ignore-scripts
```

The container mounts the whole repository read-only: Wallet Watch also loads `server/src/data.js`,
`server/src/onchain.js` (RPCs, explorers, curated tokens) and `extension/lib/poison.js` (the look-alike rule). Those
have no dependencies of their own, so `community/node_modules` is the only install.

### C3. Files and secrets

```sh
sudo install -d -m 755 /opt/leeway/crew
sudo cp /opt/leeway/crew-src/deploy/leeway-crew/docker-compose.yml /opt/leeway/crew/
sudo install -m 600 /opt/leeway/crew-src/deploy/leeway-crew/crew.env.example /opt/leeway/crew/crew.env
openssl rand -hex 24                                          # -> CREW_PROXY_SECRET
sudo nano /opt/leeway/crew/crew.env
sudo install -d -o 1000 -g 1000 -m 700 /var/lib/leeway-crew
sudo install -d -o 1000 -g 1000 -m 755 /var/lib/leeway-crew-public    # published agent profiles (public by design)
# TEMPORARY: in /opt/leeway/crew/docker-compose.yml change the line
#     - /opt/leeway/repo:/repo:ro      to      - /opt/leeway/crew-src:/repo:ro
```

In `crew.env`:

- **`CREW_BOT_TOKEN`**: a fresh production token of @LeewayProBot from BotFather (`docs/telegram/BOT.md`, "Token
  hygiene"). It is read from the environment only and never logged. Never reuse the token of another Leeway bot (Ops,
  Radar, contest, holders): only one process may poll a bot token, so never run it twice.
- **`CREW_PROXY_SECRET`**: the value from `openssl rand -hex 24` (at least 24 characters, or the service refuses to
  start). The edge Caddy sends it in `X-Leeway-Proxy`, and the service believes `X-Forwarded-For` only when the
  header carries it (same rule and same shared code as Leeway Ops, see "The shared edge network").
- `CREW_OWNER_ID`: your numeric Telegram id, for `/crewstats` (counts only). Wallet Watch sends chain-failure notices
  to it too, unless `CREW_OPS_CHAT_ID` names another chat.
- **`CREW_WATCH_RPC_BASE`** (optional, a paid RPC): an `https://` Base RPC that allows topic-only `eth_getLogs`. With
  it, Base runs in full scope: every token and NFT approval, `ApprovalForAll`, and fake-token poisoning. Without it,
  the public `base-rpc.publicnode.com` answers log queries only for named contracts, so Base runs in curated scope
  (USDC, WETH, cbBTC, DAI, AERO and Permit2). The bot says which in every `/watch` reply, and the owner gets one
  notice. An RPC URL often contains an API key: keep it only in `crew.env` (failure notices never include the URL).
  The provider receives the watched addresses, which `site/privacy.html#crew` already says.
- **`CREW_LEDGER_KEY`**: `openssl rand -hex 32`, set before the first payment. It keys the hash chain of the agent
  alerts payment ledger (HMAC), so whoever could write the data directory still could not rewrite the record; back it
  up with the data. Without it the service warns at start and chains with plain SHA-256.
- **`CREW_ALERTS_FEED_KEY`** (agent alerts): `openssl rand -hex 32`. Every member's webhook secret is derived from it,
  so it is as sensitive as the bot token: only in `crew.env`, never logged, backed up somewhere safe. Changing it
  revokes every feed (members run `/alerts` again). Without it, agent alerts stay off (`/alerts` says so, the hook
  answers 404). The standalone Radar bot is **not** deployed as a hosted service: the hosted relay is this one.
- `CREW_OWNER_ID` (digits only; the service warns at start and ignores anything else) is also the only account that can approve agent profiles (`/queue`, `/approve`, `/reject`,
  `/takedown`). Without it profiles can be submitted but never published.
- Leave `CREW_ALLOW_LOCALHOST` unset (tests only). Leave `CREW_PROFILES_DIR` as the compose file sets it.

### C4. Start

```sh
cd /opt/leeway/crew && sudo docker compose up -d && sudo docker compose logs --tail=30 crew
sudo docker exec leeway-crew wget -qO- http://127.0.0.1:8791/api/crew/health     # {"ok":true,"version":"1.2.0","open":true,"alerts":true}
```

The log must show `bot @LeewayProBot polling` and `Wallet Watch started: base (curated scope), robinhood (full
scope)` (with `CREW_WATCH_RPC_BASE`: `base (full scope, custom RPC)`), then one `[watch base] started at block ...`
line per chain. It must not say "X-Forwarded-For is believed only from 127.0.0.1" (that means `CREW_PROXY_SECRET` is
empty). Wallet Watch needs outbound HTTPS from the container to `api.telegram.org`,
`rpc.mainnet.chain.robinhood.com`, `base-rpc.publicnode.com` (or your Base RPC), `api.gopluslabs.io`,
`coins.llama.fi` and `api.coingecko.com`. Its poller state lives in `crew.db` (table `watch_state`), so there are no
other files to back up or to erase.

### C5. Caddy: `/api/crew` on leeway.icu (same origin)

In `/opt/edge/sites/leeway.caddy`, next to the Ops `@opsapi` handle and **before** the catch-all
`handle { reverse_proxy leeway-web:8080 }`:

```caddy
	# Leeway Crew Pass API (same origin as the site)
	@crewapi path /api/crew/*
	handle @crewapi {
		log_skip
		request_body {
			max_size 32KB
		}
		reverse_proxy leeway-crew:8791 {
			header_up X-Forwarded-For {remote_host}
			header_up X-Leeway-Proxy "REPLACE_WITH_CREW_PROXY_SECRET"
			transport http {
				dial_timeout 5s
				response_header_timeout 20s
			}
		}
	}
```

`request_body max_size` caps every crew request (the API takes at most 16 KB, the agent alerts webhook too) before it
reaches the service, and the transport timeouts bound a slow upstream; the service itself checks the webhook's
network limits and feed on the headers before it reads a body, and caps its connections. `log_skip` is required
(privacy.html says Crew API requests are not written to access logs), and so is overwriting
`X-Forwarded-For`. The two matchers do not overlap (`@opsapi` is `/api/t/event /api/tickets /api/health`). Then:

```sh
SECRET=$(sudo sed -n 's/^CREW_PROXY_SECRET=//p' /opt/leeway/crew/crew.env)
sudo sed -i "s/REPLACE_WITH_CREW_PROXY_SECRET/$SECRET/" /opt/edge/sites/leeway.caddy; unset SECRET
sudo grep -c REPLACE_WITH /opt/edge/sites/leeway.caddy        # must print 0
docker exec edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker exec edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
curl -s https://leeway.icu/api/crew/health                    # {"ok":true,"version":"1.2.0","open":true,"alerts":true}
curl -s https://leeway.icu/api/health                         # Ops still answers
```

### C6. The static site's access log must not keep join codes

Join links look like `leeway.icu/crew/join.html?c=<code>`. Add the `c` filter from `deploy/leeway-web/Caddyfile` to
the live `/opt/leeway/Caddyfile` (inside `format filter { fields { ... } }`, next to the other `delete` lines; keep
the live file's stats password hash):

```caddy
				request>uri query {
					delete c
				}
```

```sh
cd /opt/leeway
docker run --rm -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2.11-alpine caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose up -d --force-recreate web                     # log settings are read only at start
curl -sI 'https://leeway.icu/?c=test-code' | head -1          # 200
docker compose exec web tail -n 1 /var/log/caddy/access.log   # the uri has no c=
```

### C6b. Agent profiles: serve the published files

The crew container writes approved profiles to `/var/lib/leeway-crew-public/agent/` (`<name>.json` and
`badge/<name>.svg`; the compose file mounts it as `/public` and sets `CREW_PROFILES_DIR=/public/agent`). They are
served under `leeway.icu/agent/`, next to the page in git (`site/agent/index.html`), by a **separate minimal
container** (`agent-files`) that mounts only that directory, read-only, as an unprivileged user. The static site
container never mounts it: a link planted in the directory could only reach the tiny container's own image, never the
site, its access logs or the stats report. The crew service also refuses to keep links there (the hourly refresh
removes any it finds). In `/opt/leeway/docker-compose.yml` (the versioned copy is
`deploy/leeway-web/docker-compose.yml`) add the `agent-files` service from the versioned copy, and in
`/opt/leeway/Caddyfile`, before the final `handle { file_server }`, the two blocks from `deploy/leeway-web/Caddyfile`
(keep the live file's stats password hash):

```caddy
	@agentdata path_regexp agentdata ^/agent/(badge/)?[a-z0-9][a-z0-9-]{1,30}[a-z0-9]\.(json|svg)$
	handle @agentdata {
		uri strip_prefix /agent
		reverse_proxy leeway-agent-files:8080 {
			header_down Cache-Control "public, max-age=300"
			header_down Content-Security-Policy "default-src 'none'; style-src 'unsafe-inline'; sandbox"
			header_down X-Content-Type-Options nosniff
			header_down -Server
		}
	}
	@agentpage path_regexp agentpage ^/agent/[a-z0-9][a-z0-9-]{1,30}[a-z0-9]/?$
	rewrite @agentpage /agent/index.html
```

```sh
sudo install -d -o 1000 -g 1000 -m 755 /var/lib/leeway-crew-public/agent
cd /opt/leeway
docker run --rm -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2.11-alpine caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose up -d agent-files && docker compose up -d --force-recreate web
curl -sI https://leeway.icu/agent/badge/none-yet.svg | head -1   # 404 (nothing published yet), not the site's 200 page
```

The badge answer must carry `Cache-Control: public, max-age=300` (not the 30 days of other SVGs), so a README badge
turns "expired" within minutes of the hourly refresh.

### C7. Check before the site goes live

From your own Telegram: `/help` and `/privacy` answer (the bot is up), `/alerts` answers (agent alerts on, or "off"
without `CREW_ALERTS_FEED_KEY`), `/queue` answers you as the owner. Do not hand out join links yet.

### C8. Only now: `main`

```sh
git checkout main && git merge --ff-only release/crew && git push origin main
```

The cron pulls `main` into `/opt/leeway/repo` within 10 minutes. CI (check-site-claims, which now also checks the
crew pages and the Crew Pass privacy section) must be green.

### C9. Point the crew service at the main checkout; restart Ops

```sh
git -C /opt/leeway/repo log -1 --oneline                      # the release/crew merge has arrived
sudo docker run --rm -v /opt/leeway/repo/community:/c -w /c node:24-alpine npm ci --omit=dev --ignore-scripts
# in /opt/leeway/crew/docker-compose.yml restore:   - /opt/leeway/repo:/repo:ro
cd /opt/leeway/crew && sudo docker compose up -d && sudo docker exec leeway-crew wget -qO- http://127.0.0.1:8791/api/crew/health
sudo rm -rf /opt/leeway/crew-src
# release/crew moved Leeway Ops' rate limiter and trusted-proxy rule into community/ops/lib/net.mjs (shared with
# the crew API): restart Ops so it runs the code it now has on disk
cd /opt/leeway/ops && sudo docker compose restart ops && sudo docker exec leeway-ops wget -qO- http://127.0.0.1:8790/api/health
```

Re-run the `npm ci` line whenever `community/package-lock.json` changes. After any later change in `community/crew/`:
`cd /opt/leeway/crew && sudo docker compose restart crew`.

### C10. Live check

- `/crew` in the bot, open the link (on leeway.icu), connect a wallet, sign the one message: "Wallet linked" on the
  page and in Telegram; `/status`.
- `/watch <your wallet> base`: the reply says what Base covers (curated tokens and Permit2 on the public RPC, or
  everything with `CREW_WATCH_RPC_BASE`). Optional: from a throwaway wallet, approve 1 USDC on Base to any contract;
  an alert should arrive within about a minute. Revoke it afterwards.
- Agent alerts: `/alerts` (as crew) shows the two env lines; put them in a test leeway-mcp's environment, trigger an
  approval request (a payment above the micro-allowance), and the message arrives in the bot chat. `/alerts revoke`.
- Agent profiles: `npx leeway-mcp verified issue`, then `/profile new <name> <Display Name>` with the statement file;
  `/approve <name>` as the owner; `https://leeway.icu/agent/<name>` shows VERIFIED and the badge loads;
  `/profile delete <name>` and the page answers "No such profile".
- `/delete`, then `/delete confirm`.
- In the Ops dashboard's Audit log, a fresh sign-in still shows your own network (the shared trusted-proxy code).

### Remove

```sh
cd /opt/leeway/crew && sudo docker compose down
# take the @crewapi handle out of /opt/edge/sites/leeway.caddy (or restore the copy from C0), then:
docker exec edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker exec edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
sudo rm -rf /var/lib/leeway-crew /var/lib/leeway-crew-public /opt/leeway/crew
# and take the agent-files service and the two /agent blocks out of /opt/leeway (C6b)
```

Without `/api/crew` the join page cannot link a wallet (it shows an error) and the bot is gone; nothing else on the site
calls the API.
