# Moving leeway.icu to a dedicated host

The shared VPS (179.67.198.12) that served leeway.icu, the Crew Pass service and @LeewayProBot is down. This folder
turns a fresh Ubuntu 24.04 VPS into the whole Leeway host in a few minutes, and documents a fallback that needs no
server at all (GitHub Pages, option B).

| | Option A: new VPS (this folder) | Option B: GitHub Pages |
|---|---|---|
| Static site | yes | yes |
| `/api/crew` (join page, agent alert webhooks), the bot, Wallet Watch, buy feed, chat guard | yes | **no** |
| `/agent/<name>` profiles and badges, `/_stats/` | yes | **no** |
| Needs | a VPS IP and the bot token | the owner's clicks in GitHub, `ops/gh-pages` on `main` |

Where a command runs: **[laptop]** (Git Bash in a checkout that has `deploy/newhost/`, for example
`D:\leeway-wt-newhost`), **[server]** (SSH as the deploy user `leeway`), **[owner]** (the owner, on the laptop or in a
web panel), **[Telegram]**. Placeholders look like `<THIS>`.

## What runs on the new host

| Part | Where | Notes |
|---|---|---|
| Caddy (`leeway-web-1`, project `leeway`) | `/opt/leeway/docker-compose.yml`, `/opt/leeway/Caddyfile`, `/opt/leeway/caddy.d/` | The only web server: TLS for `leeway.icu` and `www.leeway.icu` (www redirects to the apex), the site from `/opt/leeway/site-dist` (`repo/site` without the Mini App's tests and dev pages), `/api/crew/*` to the crew service (no access log, 32 KB body, `X-Forwarded-For` overwritten, `X-Leeway-Proxy` secret), `/agent/*` profiles, `/_stats/`, the masked access log. Publishes 80, 443 (TCP+UDP) and `127.0.0.1:8081` (test listener) |
| `leeway-agent-files-1`, `leeway-goaccess-1` | same project | as on the shared VPS; since 2026-12-21 goaccess also reads the offline DB-IP lite country + ASN files in `/opt/leeway/geoip` (monthly `/etc/cron.d/leeway-geoip`) and counts visitors per hour. Private traffic panel: [TRAFFIC.md](TRAFFIC.md) |
| Crew Pass service (`leeway-crew`) | `/opt/leeway/crew/` | `deploy/leeway-crew/docker-compose.yml` unchanged, plus `docker-compose.override.yml` (adds `bot.env`). The API, @LeewayProBot (public commands, `/ca`, buy feed, chat guard, Crew Pass, Wallet Watch, Radar `/alerts`), the only poller of the bot token |
| Leeway Ops (optional) | `/opt/leeway/ops/` | only with `bootstrap.sh --with-ops` (see "Open points" below) |
| Secrets | `/opt/leeway/crew/crew.env`, `/opt/leeway/crew/bot.env`, `/opt/leeway/caddy.env` (`/opt/leeway/ops/ops.env`) | root, 600. `caddy.env` is generated from `crew.env`, never edited by hand |
| State | `/var/lib/leeway-crew` (1000:1000, 700), `/var/lib/leeway-crew-public/agent` (1000:1000, 755) | as on the shared VPS |
| Repo | `/opt/leeway/repo`, owned by `leeway` | the CI-gated pull: `/etc/cron.d/leeway-site` runs `/opt/leeway/bin/pull-if-green.py` as `leeway` every 10 minutes, log `/opt/leeway/pull.log` |
| Backups | `/var/backups/leeway-crew/leeway-state-*.tgz` | daily 03:17 UTC (`/etc/cron.d/leeway-backup`), no downtime, 7 days kept, no bot token inside |
| Scripts | `/opt/leeway/bin/` | `smoke-check.sh`, `restore.sh`, `backup-crew.sh`, `stats-password.sh`, `lib.sh`, `traffic-json.sh` (the owner's HQ reads traffic through it), `geoip-update.sh` |

The @LeewayProBot service runs **only** as `leeway-crew`. There is no separate `leeway-probot` on this host: the crew
service serves the same public commands, the buy feed and the chat guard (`PROBOT_BUY_*`, `PROBOT_GUARD_*` in
`crew.env`), and one token may have one poller only.

`deploy/setup.sh` is not used: it installs nginx, certbot and an ungated root pull that resets the checkout, and has no
crew service or `/agent` routes. The commands of `docs/OPS-DEPLOY.md` still apply with these replacements: the edge
site file `/opt/edge/sites/leeway.caddy` is now `/opt/leeway/Caddyfile`; `docker exec edge-caddy-1 caddy ...` is
`docker exec leeway-web-1 caddy ...`; the deploy user is `leeway`, not `hopdeploy`; the proxy secret is not pasted into
the Caddyfile (Caddy reads it from `caddy.env`).

## Before the IP arrives

**[owner]** Order the VPS: Ubuntu 24.04 LTS, x86_64 or arm64, at least 1 vCPU, 2 GB RAM, 20 GB disk, IPv4 (IPv6 is a
plus). In the order form add the SSH key `claude-hop-deploy`: the public key is the one line in
`C:\Users\50 cent\.ssh\id_ed25519_hop.pub` (fingerprint `SHA256:OFbWNfDhKz+lecuZvuM0Cu/Zx9TZHvoh1ztF0EttSN4`). Note the
IP and the login user the provider names (`root` or `ubuntu`). Leeway only: nothing else on this host.

## Move day: option A, step by step

**[laptop]** set the variables once per terminal:

```sh
IP=<NEW_IP>
FIRST=root                 # or ubuntu, as the provider says
KEY=~/.ssh/id_ed25519_hop
S="ssh -i $KEY -o IdentitiesOnly=yes"
```

**1. First login and the host key.** If the provider shows the server's SSH host key fingerprint, compare it with the
first prompt.

```sh
$S -o StrictHostKeyChecking=accept-new $FIRST@$IP 'cat /etc/os-release | head -2; nproc; free -m | head -2; df -h / | tail -1'
```

**2. Copy this folder and run the bootstrap** (about 3 to 5 minutes; safe to repeat).

```sh
scp -i $KEY -o IdentitiesOnly=yes -r deploy/newhost $FIRST@$IP:/tmp/newhost
$S -t $FIRST@$IP 'sudo bash /tmp/newhost/bootstrap.sh'
```

It installs Docker and the compose plugin (download.docker.com), creates `leeway` (passwordless sudo, docker group, the
SSH keys of `root`/`ubuntu`), turns off SSH password logins, opens 22/80/443 in ufw, clones the repository into
`/opt/leeway/repo`, installs `community/node_modules`, writes the config and secrets (`CREW_PROXY_SECRET`,
`CREW_ALERTS_FEED_KEY`, `CREW_LEDGER_KEY` generated on the server), starts Caddy, installs the 10-minute pull and the
daily backup. The crew service waits for the token (step 4).

**3. From now on, log in as `leeway`** (check that it works before you close the first session):

```sh
$S leeway@$IP 'sudo -n true && echo "sudo ok"; docker ps --format "{{.Names}} {{.Status}}"'
```

The bootstrap keeps a copy of this folder in `/opt/leeway/newhost`; later runs use `sudo bash /opt/leeway/newhost/bootstrap.sh`.

**4. The bot token and the owner id: the owner types them, nothing goes through a chat.**
**[owner]** in PowerShell on the laptop:

```powershell
ssh -t -i $HOME\.ssh\id_ed25519_hop -o IdentitiesOnly=yes leeway@<NEW_IP>
```

and in that SSH session paste this one line; it asks for the token at a hidden prompt (nothing echoed, nothing in the
shell history, never on a command line: `printf` is a shell builtin) and writes it straight into a root-600 file:

```sh
read -rsp 'LeewayProBot token: ' T; echo; printf 'CREW_BOT_TOKEN=%s\n' "$T" | sudo install -m 600 -o root -g root /dev/stdin /opt/leeway/crew/bot.env; unset T; sudo stat -c '%U %a %s bytes' /opt/leeway/crew/bot.env
```

Then the owner's numeric Telegram id (not a secret; from @userinfobot, or `/myid` to the bot after step 5):

```sh
read -rp 'Your numeric Telegram id: ' ID; case "$ID" in ''|*[!0-9]*) echo "digits only";; *) printf '%s\n' "$ID" | sudo bash -c '. /opt/leeway/bin/lib.sh; env_put /opt/leeway/crew/crew.env CREW_OWNER_ID' && echo saved;; esac; unset ID
```

Type `exit` to leave. The token must be the current @LeewayProBot token (the owner keeps it; it is not rotated). If the
old server could still be running anywhere, it must not poll: see "If the old server comes back".

**5. Start the crew service** **[laptop]**:

```sh
$S -t leeway@$IP 'sudo bash /opt/leeway/newhost/bootstrap.sh && sleep 60 && sudo docker logs --tail 30 leeway-crew'
```

The log must show `bot @LeewayProBot polling`, `Wallet Watch started: ...` and, with `PROBOT_BUY_CHATS` set, `buys: buy
feed on: ...`. On a fresh data directory `buys: starting at block ...` is expected (buys made while the old host was
down are not posted). It must not say `409 Conflict` (another poller) or `CREW_PROXY_SECRET` is empty.

The buy feed and the chat guard are off until their lines are in `crew.env` (they were on the old host only if the
owner enabled them: `LEEWAY-POSTS/29_БАЙ-БОТ`, `33_ЗАЩИТА-ЧАТА`). To turn the buy feed on again, the same way as the id:
`printf '%s\n' '<chat id>' | sudo bash -c '. /opt/leeway/bin/lib.sh; env_put /opt/leeway/crew/crew.env PROBOT_BUY_CHATS'`
(the other `PROBOT_BUY_*` / `PROBOT_GUARD_*` names and defaults: `deploy/leeway-crew/crew.env.example`,
`deploy/leeway-probot/probot.env.example`), then `cd /opt/leeway/crew && sudo docker compose up -d`.

**6. Smoke check before DNS** (the routes on the local listener, the containers, the files, `getMe`):

```sh
$S -t leeway@$IP 'sudo /opt/leeway/bin/smoke-check.sh --local'
```

Expected: `RESULT: all checks passed`. Warnings about `/_stats/` (not set yet) and `CREW_OWNER_ID` are fine.

**7. DNS** **[owner]**, in the DNS panel of leeway.icu. Change only these records; leave MX, the mail TXT records (SPF,
DKIM, DMARC) and anything else as they are:

| Type | Name | Value | TTL |
|---|---|---|---|
| A | `@` (leeway.icu) | `<NEW_IP>` (replaces `179.67.198.12`) | 300 |
| A | `www` | `<NEW_IP>` (or a CNAME `www` -> `leeway.icu`) | 300 |
| AAAA | `@` and `www` | the VPS IPv6, only if it has one; otherwise **delete** any AAAA record of `@` and `www` | 300 |
| A | `ops` | `<NEW_IP>`, only if Leeway Ops runs (`--with-ops`) | 300 |

If the zone has a CAA record, it must allow `letsencrypt.org` (and `sectigo.com` for the ZeroSSL fallback), or Caddy
gets no certificate. Old records that point at `179.67.198.12` must all go.

**8. After DNS answers with the new IP**, get the certificates at once and check everything:

```sh
nslookup leeway.icu 1.1.1.1; nslookup www.leeway.icu 1.1.1.1          # [laptop] both: <NEW_IP>
$S -t leeway@$IP 'sudo docker compose -f /opt/leeway/docker-compose.yml restart web && sleep 45 && sudo /opt/leeway/bin/smoke-check.sh'
```

Caddy retried and backed off while DNS still pointed elsewhere; the restart makes it try again now. If the certificate
check still fails after two minutes: `sudo docker logs --tail 50 leeway-web-1 | grep -i acme`.

**9. [Telegram]** `/start` (welcome with buttons), `/burns`, `/ca`, `/bounty`, `/crew` (as the owner: a join link),
`/status`. Open the join link: the page loads and can talk to `/api/crew`.

**10. Optional** **[server]**: the `/_stats/` password: `sudo /opt/leeway/bin/stats-password.sh` (or take the old one
with `restore.sh`). An off-host copy of the daily backup, **[laptop]**:
`$S leeway@$IP 'sudo cat "$(sudo ls -1t /var/backups/leeway-crew/leeway-state-*.tgz | head -n 1)"' > <safe place>/leeway-state.tgz`
(it holds members' data and the ledger keys, not the bot token: keep it as private as the server; delete copies after
7 days).

**11. Tell the community** (owner): the bot is back; Crew Pass members whose data could not be restored link their
wallets again with `/crew` (the pass is computed from the chain, over the 72-hour window); agent alert users run
`/alerts` again for new webhook lines.

## If the old server comes back

Only one host may run the bot. Decide first, then act:

- **Before step 4** (the new host has no token yet): you may stay on the old host. Otherwise export now (below) and
  restore into the new host before step 5, so members, payments and profiles carry over unchanged.
- **After step 5** (the new host already runs the bot): export from the old host anyway; the export stops the old bot
  for good. Restore with `--force`: the new host's data since the move is moved aside, and `restore.sh` prints the
  reconcile command for payments made on the new host in between (docs/OPS-DEPLOY.md "Crew backup and restore").

**[laptop]**, the export on the old host (it stops `leeway-crew`/`leeway-probot`/`leeway-ops` there and sets them to
`restart=no`; it never touches `/opt/edge` or other projects):

```sh
OLD=179.67.198.12
scp -i $KEY -o IdentitiesOnly=yes deploy/newhost/export-old-host.sh hopdeploy@$OLD:/tmp/
$S -t hopdeploy@$OLD 'sudo bash /tmp/export-old-host.sh'        # prints the tarball path and its sha256
# copy old -> new through the laptop's memory only
$S hopdeploy@$OLD 'sudo cat /var/backups/leeway-move/leeway-state-<TIME>.tgz' \
  | $S leeway@$IP 'sudo install -m 600 -o root -g root /dev/stdin /root/leeway-state.tgz'
$S leeway@$IP 'sudo sha256sum /root/leeway-state.tgz'          # the same sha256 as the export printed
$S -t leeway@$IP 'sudo /opt/leeway/bin/restore.sh /root/leeway-state.tgz'          # add --force after step 5
$S -t leeway@$IP 'sudo /opt/leeway/bin/smoke-check.sh'
```

`restore.sh` checks the tarball (only Leeway's paths, no links), stops the crew service, moves the current data aside
(never extracts over it), installs the old `crew.env` (its ledger and feed keys belong to the old data) with the token
moved to `bot.env` (the token already in `bot.env` wins unless `--take-old-token`), takes the old `/_stats/` password
and access logs, and restarts. If the old host still ran the bot-only service (`leeway-probot`), it does the 2a.7
hand-over instead (polling offset, buy feed state, `PROBOT_*` lines). The crew log must then say `buys: buy feed on`
and not `buys: starting at block`. It prints the routes of the old edge site file: compare them with
`/opt/leeway/Caddyfile` (anything there that is not here is a gap to report). Afterwards delete the tarball on both
hosts and the staging dir (`restore.sh` prints the commands), at the latest after 7 days.

The same `restore.sh` restores this host's own daily backups (`/var/backups/leeway-crew/leeway-state-*.tgz`).

## Rollback

| Situation | What to do |
|---|---|
| Something fails before DNS (steps 1 to 6) | Nothing is public yet. Fix and rerun `bootstrap.sh` (it is idempotent and keeps secrets and data); every replaced config file keeps a `.bak-<time>` copy next to it |
| The new host misbehaves after DNS, the old host is alive | On the new host stop the bot first: `cd /opt/leeway/crew && sudo docker compose stop`. On the old host: `sudo docker update --restart=unless-stopped leeway-crew && sudo docker start leeway-crew` (one poller again). DNS `A @` and `www` back to `179.67.198.12`. Payments made on the new host: export it with `backup-crew.sh` and reconcile on the old host (OPS-DEPLOY "Crew backup and restore") |
| The new host misbehaves, no old host | Option B (GitHub Pages) for the site while it is fixed; the bot stays off (`cd /opt/leeway/crew && sudo docker compose stop`) |
| A bad commit reached the site | as before: a fix or revert commit on `main` (OPS-DEPLOY "Site rollback"); the gate publishes it after green CI |
| Undo the SSH hardening | `sudo rm /etc/ssh/sshd_config.d/10-leeway.conf && sudo systemctl reload ssh` (also from the provider's web console) |

## Option B: GitHub Pages (no server)

The workflow `.github/workflows/pages.yml` (branch `ops/gh-pages`) publishes `site/` to GitHub Pages. It keeps the
server's rule: a push to `main` goes out only after CI passed on that commit (`.github/scripts/pages-gate.sh`); the
supply and metrics bot commits follow. It does nothing until it is on `main` and the variable below is set.

**[owner]**, once:

1. The go to merge `ops/gh-pages` into `main` (it changes no page; `site/CNAME` is a one-line file).
2. Recommended first, against domain takeover: verify the domain for the organization. GitHub: your profile picture >
   Organizations > Leeway-mcp > Settings > Pages > **Add a domain** > `leeway.icu`. GitHub shows a TXT record: name
   `_github-pages-challenge-Leeway-mcp` (in the leeway.icu zone, exactly as GitHub prints it) and a value. Add it in the
   DNS panel, wait (minutes, up to 24 hours), press **Verify**.
3. Repository Leeway-mcp/Leeway-mcp > Settings > Pages > Build and deployment > Source: **GitHub Actions**.
4. Settings > Secrets and variables > Actions > Variables > New repository variable: `LEEWAY_PAGES` = `1`.
5. Actions > "GitHub Pages (fallback host)" > Run workflow (branch `main`). It waits for CI on the tip of `main`, then
   deploys.
6. Settings > Pages > Custom domain: `leeway.icu` > Save. (A workflow deployment ignores `site/CNAME`; the domain is
   set here.)
7. DNS, in place of the option A records (values from docs.github.com, "Managing a custom domain for your GitHub Pages
   site", checked 2026-12-12):

| Type | Name | Value |
|---|---|---|
| A | `@` | `185.199.108.153` |
| A | `@` | `185.199.109.153` |
| A | `@` | `185.199.110.153` |
| A | `@` | `185.199.111.153` |
| AAAA | `@` | `2606:50c0:8000::153` |
| AAAA | `@` | `2606:50c0:8001::153` |
| AAAA | `@` | `2606:50c0:8002::153` |
| AAAA | `@` | `2606:50c0:8003::153` |
| CNAME | `www` | `leeway-mcp.github.io` (the organization's Pages domain, no repository name) |

   Remove every other A/AAAA record of `@` and `www`. No wildcard (`*`) records (GitHub warns they allow takeovers
   even with a verified domain). Keep MX and the mail TXT records. If a CAA record exists, it must allow
   `letsencrypt.org` (GitHub Pages certificates come from Let's Encrypt).
8. When Settings > Pages shows the DNS check as successful and the certificate is issued (minutes up to an hour):
   tick **Enforce HTTPS**.

**What does not work on GitHub Pages** (everything that needs the server):

| Page or URL | On Pages |
|---|---|
| `crew/join.html` (the Crew Pass join link) | the page loads, linking a wallet fails: `/api/crew` is not there |
| @LeewayProBot (all commands, `/ca`, buy feed, chat guard, Wallet Watch alerts) | silent: no server polls it |
| Agent alert webhooks (`/api/crew/hook/...`, Radar) | fail; leeway-mcp never blocks on a failed webhook, users just get no alert |
| `/agent/<name>` profile pages, `/agent/<name>.json`, `/agent/badge/<name>.svg` | 404 (the pretty URL needs a server rewrite; the published files live on the server). README badges show broken images; Leeway Guard finds no profile |
| `feedback.html` and the feedback form | falls back to "email support@leeway.icu" (it does so whenever the API is missing) |
| Analytics (`js/analytics.js`, `/api/t/event`) | sends nothing (fails quietly) |
| `/_stats/` | gone; GitHub keeps its own logs |
| Response headers | no `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy` from the server; Pages sets its own caching (10 minutes) |
| `privacy.html`, "Website" section | describes the server's own access log (masked IPs, 30 days). On Pages GitHub hosts the site and logs requests under its own policy: the page is not accurate while Pages serves the site |

Everything else is static and works: the home page, docs, token, burns (read from the chain in the browser), Break
Leeway (signatures verified in the browser), x402 index, metrics, treasury, `/api/supply/*.txt` and `.json` (CoinGecko,
CoinMarketCap), `verify.html`, the 404 page.

**Back to a server**: DNS records of option A, then Settings > Pages > remove the custom domain, and set `LEEWAY_PAGES`
to `0` (or delete it) so pushes stop deploying to Pages.

## Day to day on the new host

- Site updates: automatic (push to `main` -> green CI -> live within 10 minutes). `tail /opt/leeway/pull.log`.
- After a change in `community/crew/` reaches `main`: `cd /opt/leeway/crew && sudo docker compose restart crew`.
- After `community/package-lock.json` changes: `sudo bash /opt/leeway/newhost/bootstrap.sh` (reruns `npm ci` only then).
- New Node image (Dependabot on `server/Dockerfile`, then `deploy/leeway-crew/docker-compose.yml` on `main`):
  `sudo bash /opt/leeway/newhost/bootstrap.sh` copies the compose file, then `cd /opt/leeway/crew && sudo docker compose up -d`.
- Health: `sudo /opt/leeway/bin/smoke-check.sh` (read-only, any time).
- Traffic: `https://leeway.icu/_stats/` (basic auth) or the owner's HQ; how both work, what is logged, and what a
  rebuild must redo by hand (the `/_stats/` password): [TRAFFIC.md](TRAFFIC.md).
- Git in `/opt/leeway/repo` only as `leeway`, never with `sudo`.

## Deploying the Mini App

`site/app/` (the Telegram Mini App) keeps its tests, dev pages and build inputs next to the code: `app/**/test/`,
`app/**/dev/` (the sound board, the living style page), each screen's `dev.html` / `dev.js`, `*.test.mjs`,
`*.smoke.mjs`, `*.browser.mjs`, fixtures, and the bundle inputs (`app/engine/build.mjs` and `stubs/`,
`app/screens/verify/build.mjs` and `stubs/`). None of that should be public. `scripts/site-dist.mjs` (zero
dependencies, Node 18+) copies `site/` into a dist folder without them, and fails if a shipped file still imports,
loads or links one. The wallet hand-off page `app/screens/allowances/wallet/` ships on purpose. CI runs it in check
mode ("Site dist" step), so a commit that would ship a test or a dev page is never green.

**`leeway-web-1` serves the dist output, `/opt/leeway/site-dist`, not `repo/site`.** `docker-compose.web.yml` mounts
`./site-dist:/srv:ro`; `bootstrap.sh` (step 8) builds the folder in the pinned Node image (no network, the repo
read-only, as the deploy user) before it starts the containers, and `pull-if-green.py` rebuilds it after every deploy
while the folder holds site-dist's `.site-dist` marker (`.git/leeway-site-dist.sha` names the commit it was built from;
a failed build is retried on the next run). site-dist only empties a folder it made itself and empties its contents,
not the folder, so the bind mount stays valid. Exit code 1 means it found a problem and wrote nothing: the previous
dist keeps being served, and `pull.log` has the lines starting with `✕`. Option B (GitHub Pages) should publish the same
dist folder.

A host bootstrapped before this change still mounts `./repo/site`. Once `main` with this change has reached
`/opt/leeway/repo`, run the bootstrap **from the checkout**: `sudo bash /opt/leeway/repo/deploy/newhost/bootstrap.sh`.
(`/opt/leeway/newhost/bootstrap.sh` is the copy an earlier run left; it installs that copy's own Caddyfile and compose
file, so it would put the old ones back. Run from the checkout, the bootstrap also refreshes that copy.) It installs the
compose file, the Caddyfile and `pull-if-green.py`, builds the dist, validates Caddy and recreates `leeway-web-1` (a few
seconds without the site). Then:

```sh
grep -n ':/srv:ro' /opt/leeway/docker-compose.yml                                          # ./site-dist:/srv:ro
curl -s -o /dev/null -w '%{http_code}\n' https://leeway.icu/app/                        # 200
curl -s -o /dev/null -w '%{http_code}\n' https://leeway.icu/app/core/test/sound.test.mjs # 404
tail -n 3 /opt/leeway/pull.log                                                             # "dist built <sha>" after the next deploy
```

The local demo (`/app/?demo=1`, loopback hosts only) answers from the screens' test fixtures, so it works from `site/`
(a local preview), not from the dist; on a deployed host it never runs.

### The Mini App API (`/app-api/*`) and the crew service limits

`deploy/newhost/Caddyfile` has an `@appapi` handle that forwards `/app-api/*` to `leeway-crew:8791` (the same proxy
secret, no access log, 300 KB bodies, 60 s for the console long-polls, `keepalive 4s` under Node's 5 s). The live
`/opt/leeway/Caddyfile` predates it: install it as docs/MINIAPP.md "Launch steps" step 2 says (validate, copy in
place, reload). `/healthz` and `/metrics` of the crew service are never routed.

Proposed, not applied (the owner decides; numbers from the crew scale load test): in the `leeway-crew` service of
`deploy/leeway-crew/docker-compose.yml`

```yaml
    stop_signal: SIGTERM
    stop_grace_period: 20s          # the service drains for 8 s, then writes its state files and the database
    ulimits:
      nofile: { soft: 65536, hard: 65536 }   # CREW_MAX_CONNECTIONS 4096 + SQLite + RPC sockets
    cpus: 1.0                       # 0.5 holds the measured load; 1.0 is headroom for launch bursts
    memswap_limit: 512m             # mem_limit 512m and pids_limit 64 stay
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:8791/healthz"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 30s
    logging:
      driver: json-file
      options: { max-size: 10m, max-file: "5" }
```

on the host `net.core.somaxconn = 4096` and `net.ipv4.tcp_max_syn_backlog = 4096` (`/etc/sysctl.d/60-leeway-crew.conf`,
then `sysctl --system`), and in `crew.env` a `CREW_METRICS_TOKEN` (`openssl rand -hex 24`) to read `/metrics` from
the host with `docker exec leeway-crew wget -qO- --header "Authorization: Bearer …" http://127.0.0.1:8791/metrics`.
The other knobs (`CREW_MAX_INFLIGHT` 512, `CREW_MAX_CONNECTIONS` 4096, `CREW_CONSOLE_POLLS` 2048,
`CREW_APP_AUTH_GLOBAL_MINUTE` 6000, `CREW_APP_CALLS_GLOBAL_MINUTE` 60000, `CREW_LOG_FORMAT=json`) default to the
measured values.

## Open points

- **Leeway Ops**: the documents do not say whether it ever ran on the shared VPS. The site works without it (analytics
  off, the feedback form offers email). To run it here: `sudo bash /opt/leeway/newhost/bootstrap.sh --with-ops`, then
  docs/OPS-DEPLOY.md part 3, steps 3 and 5 (password hash, TOTP secret, IP data), and a DNS record for `ops`.
- **Data**: without the old server, crew members, linked wallets, Wallet Watch watches, agent alert feeds, paid Radar
  periods, published agent profiles, the buy feed cursor, the access logs and the `/_stats/` password are gone (they
  lived only on that host). The ledger and feed keys are worth restoring only together with that data.
