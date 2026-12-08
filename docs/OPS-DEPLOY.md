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

One deploy covers Crew Pass M1 to M5. The Crew Pass service (`community/crew/server.mjs`) is one container: the API
behind `leeway.icu/api/crew`, the bot @LeewayProBot, Wallet Watch (alerts through the same bot), agent alerts (M4: the
hosted relay, webhook `leeway.icu/api/crew/hook/<feed id>`), agent profiles (M5: files served at `leeway.icu/agent/` by a
tiny separate container, C6b), the hourly pass re-check and a one-minute due sweep, with one SQLite file. Design: `docs/design/crew-pass.md`; service and bot: `community/crew/README.md`; Wallet Watch:
`community/crew/WATCH.md`.

**Where each command runs.** Every block below is marked:

- **[laptop]**: your own clone of the repository (git push and the move of `main`). Never on the server.
- **[server]**: an SSH session on the VPS as the deploy user. Every command that touches docker, `/opt` or
  `/var/lib` starts with `sudo`, as written; nothing here needs a root shell.
- **[Telegram]**: your own Telegram account, talking to @LeewayProBot.

**What `main` is today.** `main` is the released 1.0.0 (`2f5137c`, 2026-12-06). It does **not** contain wave 2
(`community/ops`): wave 2 was deployed from the temporary checkout `/opt/leeway/ops-src` (steps 2-7) and step 8 ("main
moves to release/wave2") never happened. `release/crew` contains wave 2, Crew Pass and a merge of `main` at 1.0.0, so in
C8 `main` moves to `release/crew` without losing anything released in 1.0.0, and Ops comes along.

**1.0.0 notes for this deploy.** The site part of 1.0.0 is static and ships with C8: `site/x402-index.html` plus the
dataset under `site/x402-index/` (refreshed by `.github/workflows/x402-index.yml`, which opens a branch, not a push to
`main`), the 1.0 homepage and docs. `check-site-claims` now also asserts every tool count on the site against
`server/src/profiles.js` (36 tools), so a release that changes the tool list must update the site in the same commit.
Nothing in 1.0.0 changes the Ops or Crew containers, their env files or the Caddy blocks below; the published Docker
image `ghcr.io/leeway-mcp/leeway-mcp:1.0.0` is the MCP server for users, not something this VPS runs.

**Owner inputs** (have them ready before C3): a fresh @LeewayProBot token from BotFather; your numeric Telegram id
(C3 says how to get it); three random values made on the server with `openssl` (C3: `CREW_PROXY_SECRET`,
`CREW_ALERTS_FEED_KEY`, `CREW_LEDGER_KEY`); optionally a paid Base RPC URL (`CREW_WATCH_RPC_BASE`); and the decision
when to flip the launch switch (C11).

**Order: Ops first, then crew, then the site.**

1. **Ops** answers on `https://leeway.icu/api/health` (from `/opt/leeway/ops-src`). If it does not, do wave 2 steps
   0-7 first, then come back here; skip steps 8-9 (C8 and C9 below do them).
2. **Crew**: the service runs from a temporary checkout of `release/crew` and `/api/crew` is opened on leeway.icu
   (C1-C7). The current site never calls `/api/crew`, so opening it early breaks nothing.
3. **The site**: only then `main` moves to `release/crew` (C8). The cron publishes the crew pages, the footers and the
   privacy policy within 10 minutes, and the join links the bot hands out start working. Do the live check (C10)
   after this step, not before: until then `leeway.icu/crew/join.html` does not exist yet.

### C0. Checks (read-only)

**[server]**

```sh
curl -s https://leeway.icu/api/health                          # Ops is up: {"ok":true,"version":"1.0.0"}
sudo git -C /opt/leeway/repo log -1 --oneline                  # main as the site serves it (1.0.0, 2f5137c, or later)
sudo git -C /opt/leeway/ops-src log -1 --oneline               # the checkout Ops runs from (release/wave2)
sudo cat /etc/cron.d/leeway-site                               # the auto-pull: fetch + reset --hard origin/main
sudo docker exec edge-caddy-1 caddy version                    # 2.8+ for log_skip (2.5-2.7: write skip_log)
sudo cp /opt/edge/sites/leeway.caddy /root/leeway.caddy.bak-crew-$(date +%F)
sudo grep -nE '^\s*log(\s|$|\{)' /opt/edge/sites/leeway.caddy || echo "no log directive in the leeway.icu site block"
```

The last line must print `no log directive in the leeway.icu site block`: the edge Caddy keeps no access log for
leeway.icu (the only access log is the `leeway-web` container's, filtered in C6). If it finds a `log` directive,
stop and add the same `c` query filter as in C6 to it before going on (the `@crewapi` handle in C5 has `log_skip`, so
API requests stay out either way, but join pages would not).

**[laptop]**: note where `main` is now, for the rollback in C8:

```sh
git fetch origin && git rev-parse origin/main | tee ~/leeway-main-before-crew.txt
```

### C1. Push the branch (not `main`)

**[laptop]**

```sh
git push origin release/crew
```

### C2. A temporary checkout, and the community dependencies

**[server]**

```sh
sudo git clone --depth 1 --branch release/crew https://github.com/Leeway-mcp/Leeway-mcp.git /opt/leeway/crew-src
# viem for the API (signatures, balances); re-run whenever community/package-lock.json changes
sudo docker run --rm -v /opt/leeway/crew-src/community:/c -w /c node:24-alpine npm ci --omit=dev --ignore-scripts
```

The container mounts the whole repository read-only: Wallet Watch also loads `server/src/data.js`,
`server/src/onchain.js` (RPCs, explorers, curated tokens) and `extension/lib/poison.js` (the look-alike rule). Those
have no dependencies of their own, so `community/node_modules` is the only install.

### C3. Files and secrets

**[server]**

```sh
sudo install -d -m 755 /opt/leeway/crew
sudo cp /opt/leeway/crew-src/deploy/leeway-crew/docker-compose.yml /opt/leeway/crew/
sudo install -m 600 /opt/leeway/crew-src/deploy/leeway-crew/crew.env.example /opt/leeway/crew/crew.env
openssl rand -hex 24                                           # -> CREW_PROXY_SECRET
openssl rand -hex 32                                           # -> CREW_ALERTS_FEED_KEY
openssl rand -hex 32                                           # -> CREW_LEDGER_KEY
sudo nano /opt/leeway/crew/crew.env                            # paste the three values (and the rest, below)
sudo install -d -o 1000 -g 1000 -m 700 /var/lib/leeway-crew
sudo install -d -o 1000 -g 1000 -m 755 /var/lib/leeway-crew-public /var/lib/leeway-crew-public/agent   # published agent profiles (public by design)
# TEMPORARY: run the service from the release checkout (C9 switches it back to /opt/leeway/repo)
sudo sed -i 's#- /opt/leeway/repo:/repo:ro#- /opt/leeway/crew-src:/repo:ro#' /opt/leeway/crew/docker-compose.yml
sudo grep -n ':/repo:ro' /opt/leeway/crew/docker-compose.yml   # must print: - /opt/leeway/crew-src:/repo:ro
sudo grep -nE 'mem_limit|memswap_limit' /opt/leeway/crew/docker-compose.yml   # 512m and 512m
```

In `crew.env`:

- **`CREW_BOT_TOKEN`**: a fresh production token of @LeewayProBot from BotFather (`docs/telegram/BOT.md`, "Token
  hygiene"). It is read from the environment only and never logged. Never reuse the token of another Leeway bot (Ops,
  Radar, contest, holders).
- **`CREW_PROXY_SECRET`**: the value from `openssl rand -hex 24` (at least 24 characters, or the service refuses to
  start). The edge Caddy sends it in `X-Leeway-Proxy`, and the service believes `X-Forwarded-For` only when the
  header carries it (same rule and same shared code as Leeway Ops, see "The shared edge network").
- **`CREW_OWNER_ID`**: your **numeric** Telegram id (digits, not your @username). It allows `/crewstats` and receives
  the owner alarms (chain failures, memory, holding cache, re-checks, VACUUM; see "Crew alarms"), unless
  `CREW_OPS_CHAT_ID` names another chat. Two ways to get it: send any message to @userinfobot, which answers with
  `Id: 123456789`; or leave `CREW_OWNER_ID` empty, start the service (C4), send `/myid` to @LeewayProBot (it answers
  `Your numeric Telegram id: 123456789`), put the number here and restart: `cd /opt/leeway/crew && sudo docker
  compose up -d`.
- **`CREW_WATCH_RPC_BASE`** (optional, a paid RPC): an `https://` Base RPC that allows topic-only `eth_getLogs`. With
  it, Base runs in full scope: every token and NFT approval, `ApprovalForAll`, and fake-token poisoning. Without it,
  the public `base-rpc.publicnode.com` answers log queries only for named contracts, so Base runs in curated scope
  (USDC, WETH, cbBTC, DAI, AERO and Permit2). The bot says which in every `/watch` reply, and the owner gets one
  notice. An RPC URL often contains an API key: keep it only in `crew.env` (failure notices never include the URL).
  The provider receives the watched addresses, which `site/privacy.html#crew` already says.
- **`CREW_ALERTS_FEED_KEY`** (agent alerts, M4): the first `openssl rand -hex 32`. Every member's webhook secret is
  derived from it, so it is as sensitive as the bot token: only in `crew.env`, never logged, backed up somewhere safe.
  Changing it revokes every feed (members run `/alerts` again). Without it agent alerts stay off (`/alerts` says so,
  the hook answers 404). The standalone Radar bot is **not** deployed as a hosted service: the hosted relay is this one.
- **`CREW_LEDGER_KEY`**: the second `openssl rand -hex 32`, set before the first payment. It keys the hash chain of the
  agent alerts payment ledger (HMAC), so whoever could write the data directory still could not rewrite the record;
  back it up with the data. Without it the service warns at start and chains with plain SHA-256.
- `CREW_OWNER_ID` is also the only account that can approve agent profiles (`/queue`, `/approve <name> <statement
  id>`, `/reject`, `/takedown`); without it profiles can be submitted but never published.
- `CREW_MEM_ALARM_MB` (optional, default 400): the owner alarm threshold for the service's memory. The compose file
  allows 512 MB and half a CPU (`cpus: 0.5`: the bot, two Wallet Watch pollers and the hourly holding walk). On day
  one, look at `sudo docker stats --no-stream leeway-crew`; if Watch polls lag (`/crewstats`, the log), raise it. Leave `CREW_PROFILES_DIR` as the compose file sets it.
- Leave `CREW_ALLOW_LOCALHOST` unset (tests only).

**The bot token must be polled by this service only.** Telegram delivers updates either to a webhook or to one
`getUpdates` poller, never both. Check, without putting the token in your shell history:

```sh
TOKEN=$(sudo sed -n 's/^CREW_BOT_TOKEN=//p' /opt/leeway/crew/crew.env)
curl -s "https://api.telegram.org/bot$TOKEN/getWebhookInfo"     # "url":"" means no webhook is set
# only if "url" is not empty (a webhook from an earlier setup or another tool):
curl -s "https://api.telegram.org/bot$TOKEN/deleteWebhook"      # {"ok":true,"result":true,...}
curl -s "https://api.telegram.org/bot$TOKEN/getUpdates?timeout=0&limit=1" | head -c 300; echo
unset TOKEN
sudo docker ps --format '{{.Names}} {{.Image}}' | grep -iE 'bot|crew|telegram' || echo "no other bot container"
```

`getUpdates` must answer `{"ok":true,...}`. `{"ok":false,"error_code":409,...Conflict...}` means something else polls
this token (another container, an old test run, a laptop): find it and stop it before C4. The service itself also logs
`poll error: telegram getUpdates: Conflict` if that ever happens later.

### C4. Start

**[server]**

```sh
cd /opt/leeway/crew && sudo docker compose up -d && sudo docker compose logs --tail=30 crew
sudo docker exec leeway-crew wget -qO- http://127.0.0.1:8791/api/crew/health     # {"ok":true,"version":"1.2.0","open":true,"alerts":true}
```

The log must show `bot @LeewayProBot polling` and `Wallet Watch started: base (curated scope), robinhood (full
scope)` (with `CREW_WATCH_RPC_BASE`: `base (full scope, custom RPC)`), then one `[watch base] started at block ...`
line per chain, and after about 30 seconds a `re-check {...}` line. Without `CREW_ALERTS_FEED_KEY` it says agent
alerts are off; without `CREW_OWNER_ID`, that profiles cannot be approved. It must not say "X-Forwarded-For is believed only
from 127.0.0.1" (that means `CREW_PROXY_SECRET` is empty). Wallet Watch needs outbound HTTPS from the container to
`api.telegram.org`, `rpc.mainnet.chain.robinhood.com`, `base-rpc.publicnode.com` (or your Base RPC),
`api.gopluslabs.io`, `coins.llama.fi` and `api.coingecko.com`. Its poller state and the holding check's per-wallet
Transfer-log cache live in `crew.db`, so there are no other files to back up or to erase.

### C5. Caddy: `/api/crew` on leeway.icu (same origin)

**[server]**: in `/opt/edge/sites/leeway.caddy` (`sudo nano`), next to the Ops `@opsapi` handle and **before** the
catch-all `handle { reverse_proxy leeway-web:8080 }`:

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
sudo grep -c REPLACE_WITH /opt/edge/sites/leeway.caddy         # must print 0
sudo docker exec edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo docker exec edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
curl -s https://leeway.icu/api/crew/health                     # {"ok":true,"version":"1.2.0","open":true,"alerts":true}
curl -s https://leeway.icu/api/health                          # Ops still answers
```

### C6. The static site's access log must not keep join codes

**[server]**: join links look like `leeway.icu/crew/join.html?c=<code>`. Add the `c` filter from
`deploy/leeway-web/Caddyfile` to the live `/opt/leeway/Caddyfile` (`sudo nano`; inside `format filter { fields {
... } }`, next to the other `delete` lines; keep the live file's stats password hash):

```caddy
				request>uri query {
					delete c
				}
```

```sh
cd /opt/leeway
sudo docker run --rm -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2.11-alpine caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo docker compose up -d --force-recreate web                 # log settings are read only at start
curl -sI 'https://leeway.icu/?c=test-code' | head -1           # 200
sudo docker compose exec web tail -n 1 /var/log/caddy/access.log   # the uri has no c=
```

### C6b. Agent profiles: serve the published files

The crew container writes approved profiles to `/var/lib/leeway-crew-public/agent/` (`<name>.json` and
`badge/<name>.svg`; its compose file mounts `/var/lib/leeway-crew-public` as `/public` and sets
`CREW_PROFILES_DIR=/public/agent`). They are served under `leeway.icu/agent/`, next to the page in git
(`site/agent/index.html`), by a **separate minimal container** (`agent-files`, image `caddy:2.11-alpine`, read-only,
user 65534, 32 MB) that mounts only that directory read-only. The site container never mounts it, and the crew service
refuses to keep links there. The public contract of these files (URLs, the JSON shape, headers, what a badge
verifies) is `docs/specs/agent-profile-v1.md`: the profile page and Leeway Guard 0.4 both read `/agent/<name>.json`
(there is no `/agent/<name>/statement.json`).

**[server]**: compare the live files with the versioned ones first, then copy over what is missing (do not retype it):

```sh
sudo diff -u /opt/leeway/docker-compose.yml /opt/leeway/crew-src/deploy/leeway-web/docker-compose.yml
sudo diff -u /opt/leeway/Caddyfile /opt/leeway/crew-src/deploy/leeway-web/Caddyfile
```

In `/opt/leeway/docker-compose.yml` (`sudo nano`) copy the whole `agent-files` service from the versioned file. In
`/opt/leeway/Caddyfile`, before the final `handle { file_server }`, copy the two `/agent` blocks from the versioned
Caddyfile (they are shown below; keep the live file's own differences, such as the stats password hash):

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
cd /opt/leeway
sudo docker run --rm -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2.11-alpine caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo docker compose up -d agent-files && sudo docker compose up -d --force-recreate web
curl -sI https://leeway.icu/agent/badge/none-yet.svg | head -1    # 404 (nothing published yet), not the site's 200 page
curl -sI https://leeway.icu/agent/none-yet.json | head -1          # 404 as well: the profile document Guard reads
```

The page `leeway.icu/agent/<name>` itself only exists after C8 (it is in git); the files exist after the first
`/approve`. A published badge answers with `Cache-Control: public, max-age=300`, so a README badge turns "expired"
within minutes of the hourly refresh. After the first `/approve`, `curl -sI https://leeway.icu/agent/<name>.json` shows `200`,
`Content-Type: application/json` and that cache header.

### C7. Check before the site goes live

**[Telegram]**: `/help`, `/privacy` and `/myid` answer (the bot is up), `/alerts` answers (agent alerts on, or "off"
without `CREW_ALERTS_FEED_KEY`), and `/queue` answers you as the owner ("No agent profile waits for review"). Do not
hand out join links yet.

### C8. Only now: `main`

**[laptop]**

```sh
git fetch origin
git checkout main && git merge --ff-only origin/main            # your local main = the remote main
git merge --ff-only release/crew && git push origin main
```

`--ff-only` succeeds when `release/crew` already contains everything on `main`. **If it fails** ("Not possible to
fast-forward"), `main` moved after `release/crew` was prepared (for example a 0.9.1 release). Do not force anything and
do not merge on `main`; bring the release up to date instead, then try again:

```sh
git checkout release/crew && git merge origin/main              # resolve conflicts if any (server/package.json:
                                                                # keep main's version and test list, plus
                                                                # site-claims-ops and crew-claims)
(cd community && npm ci && npm run test:crew && npm run test:crew-watch && npm test)
(cd server && npm ci && npm test) && node server/scripts/check-site-claims.mjs
git push origin release/crew                                    # then C8 again from the top
```

If the merge brought changes to `community/crew/`, also `sudo git -C /opt/leeway/crew-src pull` **[server]** and
`cd /opt/leeway/crew && sudo docker compose restart crew`.

The cron pulls `main` into `/opt/leeway/repo` within 10 minutes. CI (check-site-claims, which also checks the crew pages,
the launch labels and the Crew Pass privacy section) must be green.

**Rollback of C8** (the site misbehaves after `main` moved). Do not force-push `main`: add one commit that puts back the
tree `main` had before, so the cron (`fetch` + `reset --hard origin/main`) simply takes it.

**[laptop]**

```sh
OLD=$(cat ~/leeway-main-before-crew.txt)
git checkout main && git pull --ff-only origin main
git rm -r -q --cached . && git restore --source="$OLD" --staged --worktree -- . && git clean -fdq
git commit -m "Roll back the Crew Pass site release (main back to $OLD)" && git push origin main
```

**[server]**: Ops and Crew keep running from their own checkouts (`/opt/leeway/ops-src`, `/opt/leeway/crew-src`) until
C9, so a rollback before C9 needs nothing else. After C9, point them back first: in
`/opt/leeway/ops/docker-compose.yml` and `/opt/leeway/crew/docker-compose.yml` change `/opt/leeway/repo:/repo:ro` to
`/opt/leeway/ops-src:/repo:ro` and `/opt/leeway/crew-src:/repo:ro` (`sudo sed -i 's#- /opt/leeway/repo:/repo:ro#-
/opt/leeway/ops-src:/repo:ro#' /opt/leeway/ops/docker-compose.yml`, the same with `crew-src` for crew), then `sudo
docker compose up -d` in each directory. That is why C9 keeps both checkouts for a week.

### C9. Point Ops and the crew service at the main checkout

**[server]**, once `main` has been live for a day:

```sh
sudo git -C /opt/leeway/repo log -1 --oneline                  # the release/crew commit has arrived
sudo docker run --rm -v /opt/leeway/repo/community:/c -w /c node:24-alpine npm ci --omit=dev --ignore-scripts
sudo sed -i 's#- /opt/leeway/crew-src:/repo:ro#- /opt/leeway/repo:/repo:ro#' /opt/leeway/crew/docker-compose.yml
sudo sed -i 's#- /opt/leeway/ops-src:/repo:ro#- /opt/leeway/repo:/repo:ro#' /opt/leeway/ops/docker-compose.yml
sudo grep -n ':/repo:ro' /opt/leeway/crew/docker-compose.yml /opt/leeway/ops/docker-compose.yml   # both /opt/leeway/repo
cd /opt/leeway/crew && sudo docker compose up -d && sudo docker exec leeway-crew wget -qO- http://127.0.0.1:8791/api/crew/health
cd /opt/leeway/ops && sudo docker compose up -d && sudo docker exec leeway-ops wget -qO- http://127.0.0.1:8790/api/health
sudo rm -rf /var/lib/leeway-crew/cache                         # the old full-history Transfer cache (logs.json), unused now
```

Keep `/opt/leeway/crew-src` and `/opt/leeway/ops-src` for a week (rollback), then `sudo rm -rf` them. Re-run the `npm
ci` line whenever `community/package-lock.json` changes. After any later change in `community/crew/`: `cd
/opt/leeway/crew && sudo docker compose restart crew`.

### C10. Live check

**[Telegram]** and a browser:

- `/crew` in the bot, open the link (on leeway.icu; the page must show your own @username before you connect), connect
  a wallet, sign the one message: "Wallet linked" on the page and in Telegram; `/status`.
- `/watch <your wallet> base`: the reply says what Base covers (curated tokens and Permit2 on the public RPC, or
  everything with `CREW_WATCH_RPC_BASE`). Optional: from a throwaway wallet, approve 1 USDC on Base to any contract;
  an alert should arrive within about a minute. Revoke it afterwards.
- `/threshold 5000`, `/watches` (the new level).
- Agent alerts: `/alerts` (as crew) shows the two env lines; put them in a test leeway-mcp's environment, trigger an
  approval request (a payment above the micro-allowance), and the message arrives in the bot chat. `/alerts revoke`.
- Agent profiles: **[laptop]** `npx leeway-mcp verified issue`; **[Telegram]** `/profile new <name> <Display Name>` with
  the statement file; as the owner, `/approve <name> <statement id>` (both are in the review notice);
  `https://leeway.icu/agent/<name>` shows VERIFIED and the badge loads; `/profile delete <name>`, then the page answers
  "No such profile".
- `/delete`, then `/delete confirm`.
- In the Ops dashboard's Audit log, a fresh sign-in still shows your own network (the shared trusted-proxy code).

### C11. After the deploy: the bot menu, its description and the launch switch

**[laptop or server]**: the bot menu and texts are set with the Bot API (no BotFather chat needed). With M4 and M5
deployed, the live description (agent alerts, "Guarded by Leeway" profiles) is now true. Re-apply the menu (it gained
`/threshold`, `/alerts`, `/profile` and `/keep`) and the texts from `docs/telegram/BOT.md`, with the token in the
environment only:

```sh
read -rs TOKEN   # paste the @LeewayProBot token, Enter (nothing is echoed or kept in the history)
cat > /tmp/cmds.json <<'JSON'
{"commands":[{"command":"crew","description":"Crew Pass and your one-time join link"},{"command":"status","description":"your pass, countdown, linked wallets"},{"command":"watch","description":"watch a wallet: /watch 0x… [chain]"},{"command":"watches","description":"your watched wallets"},{"command":"unwatch","description":"stop watching: /unwatch <id>"},{"command":"threshold","description":"outflow alert level: /threshold [id] <usd>"},{"command":"alerts","description":"agent alerts from your leeway-mcp server"},{"command":"profile","description":"Guarded by Leeway agent profiles"},{"command":"wallets","description":"your linked wallets"},{"command":"unlink","description":"unlink a wallet: /unlink 0x…"},{"command":"keep","description":"keep a wallet another account asked to move: /keep 0x…"},{"command":"privacy","description":"what is stored and for how long"},{"command":"delete","description":"delete all your data now"},{"command":"help","description":"how Leeway Crew works"}]}
JSON
curl -s -H 'content-type: application/json' -d @/tmp/cmds.json "https://api.telegram.org/bot$TOKEN/setMyCommands"   # {"ok":true,"result":true}
# description and short description: the texts in docs/telegram/BOT.md ("Profile texts"), as JSON {"description": "..."}
# and {"short_description": "..."}, posted to setMyDescription and setMyShortDescription the same way
rm /tmp/cmds.json; unset TOKEN
```

**[Telegram]**: open @LeewayProBot: the menu lists the 14 commands; the empty-chat text matches BOT.md.

**The launch switch** (when the owner announces the launch, not before): **[laptop]**

```sh
# in community/crew/config.json set "launched": true, then rewrite the labels and check:
node server/scripts/crew-claims.mjs --apply-launch                 # crew.html and token.html: "Beta · live", "Live"
node server/scripts/check-site-claims.mjs                           # must pass
git commit -am "Crew Pass: launched" && git push origin main       # the cron publishes it within 10 minutes
```

Nothing on the server changes: the switch only flips the site's labels, and check-site-claims refuses a page whose
labels do not match `launched`.

### Crew alarms

The service sends these to `CREW_OWNER_ID` (or `CREW_OPS_CHAT_ID`), counts only, never an address or a Telegram id:

- **Memory** above `CREW_MEM_ALARM_MB` (default 400 of the 512 MB limit): check `/crewstats` (it shows memory and the
  holding cache size) and `sudo docker stats --no-stream leeway-crew`. A restart is safe: `cd /opt/leeway/crew && sudo
  docker compose restart crew`.
- **Holding cache**: a linked wallet with more than 20,000 Transfer logs in the holding window, or more than 500,000
  cached logs. Someone is sending token dust to members' wallets; checks stay correct (the cache holds only members'
  wallets, is pruned to the window plus an hour, and zero-value transfers are dropped). Watch memory and disk (`sudo du
  -sh /var/lib/leeway-crew`).
- **Re-checks failing for more than an hour** (the Robinhood Chain RPC is down or rate-limits the server): passes stay
  as they were, but grace periods still end on time. Retries run every 10 minutes; a second message says when they
  work again. Check `sudo docker compose logs --tail=50 crew` and, if needed, set `CREW_RPC_URL` to another Robinhood
  Chain RPC in `crew.env`.
- **VACUUM failed** (after `/delete` or the daily one): deleted rows are already zeroed (`secure_delete`); free pages
  stay until a VACUUM works. Usually the disk is too full (`SQLITE_TMPDIR` is `/data`). Free space, then run it by
  hand: `sudo docker exec leeway-crew node -e "const {DatabaseSync}=require('node:sqlite');const d=new
  DatabaseSync('/data/crew.db');d.exec('VACUUM');d.exec('PRAGMA wal_checkpoint(TRUNCATE)');console.log('ok')"`.
- Wallet Watch chain failures (15 minutes) and long outages: see `community/crew/WATCH.md`. After an outage longer
  than 6 hours the members are told, and the skipped blocks are read again in the background (alerts marked late).

### Remove

**[server]**

```sh
cd /opt/leeway/crew && sudo docker compose down
# take the @crewapi handle out of /opt/edge/sites/leeway.caddy (or restore the copy from C0), then:
sudo docker exec edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo docker exec edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
sudo rm -rf /var/lib/leeway-crew /var/lib/leeway-crew-public /opt/leeway/crew
# and take the agent-files service and the two /agent blocks out of /opt/leeway (C6b), then:
cd /opt/leeway && sudo docker compose up -d --remove-orphans --force-recreate web
```

Without `/api/crew` the join page cannot link a wallet (it shows an error) and the bot is gone; nothing else on the site
calls the API.
