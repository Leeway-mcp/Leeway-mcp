# Deploying on the shared VPS: the site gate, Crew Pass and Leeway Ops

How leeway.icu, the Crew Pass service and Leeway Ops are deployed on the shared VPS, how to check them, and how to roll
back. Design, data and privacy: [docs/OPS.md](OPS.md) (Ops), [docs/design/crew-pass.md](design/crew-pass.md) and
[community/crew/README.md](../community/crew/README.md) (Crew Pass).

> **Moving to a dedicated host** (the shared VPS is down): [deploy/newhost/RUNBOOK.md](../deploy/newhost/RUNBOOK.md)
> sets up one Leeway-only VPS (one Caddy, the crew service, the same gated pull) and a GitHub Pages fallback. The rules
> below that name the edge Caddy and `hopdeploy` apply to the shared VPS only.

| Part | What | When |
|---|---|---|
| [1. Site deploy gate](#1-site-deploy-gate-pull-only-after-ci-is-green) | how a commit on `main` reaches leeway.icu | always (installed) |
| [2a. Bot only](#2a-bot-only-leewayprobot-answers-without-crew-pass) | @LeewayProBot online with its public commands, no Crew Pass, steps 2a.0 to 2a.7; 2a.8 the optional live $LEEWAY buy feed; 2a.9 the optional community chat guard | now: the bot is silent until this runs |
| [2. Crew Pass launch](#2-crew-pass-launch-checklist) | the owner's inputs, steps C0 to C11, verify, roll back | the Crew Pass launch |
| [3. Leeway Ops reference](#3-leeway-ops-wave-2-reference) | cookie consent, analytics, tickets, owner dashboard | before or after Crew Pass (a separate service) |

## Rules for this host (read first)

- **The VPS is shared** with other projects. The edge Caddy (`edge-caddy-1`, compose in `/opt/edge`) owns ports 80 and
  443; each project has its own site file in `/opt/edge/sites/`. In `/opt/edge` touch only the Leeway site files named
  here (`leeway.caddy`, and `leeway-ops.caddy` for Ops), and run `caddy validate` before every reload: a broken site file
  breaks every project on the host.
- **Never run `deploy/setup.sh` on this host.** It installs nginx and a firewall that would fight the edge Caddy.
- **Never run git with `sudo` in `/opt/leeway/repo`, and never `sudo git pull`.** The checkout belongs to the deploy
  user (`hopdeploy`); a root-owned file in it stops the 10-minute auto-pull half-way (this happened on 2026-12-07). The
  site moves only through `main` and the gate in part 1. Git commands on the server run as the deploy user, without
  `sudo`; `sudo` is for docker, `/opt/edge`, `/etc` and `/var/lib` only.
- **Secrets live only in the service's environment on the server**: `/opt/leeway/probot/probot.env` (bot only),
  `/opt/leeway/crew/crew.env` and `/opt/leeway/ops/ops.env` (root, mode 600), read by docker as the container environment. Never in the repository, a
  chat, a ticket, a commit, shell history or a command line. The commands below read secrets with `read -rs` or
  generate them with `openssl` and pipe them into the file, so they never appear in `ps` or in the history.
- Where a command runs is marked **[laptop]** (your clone of the repository), **[server]** (SSH as the deploy user) or
  **[Telegram]** (your own account talking to @LeewayProBot). Placeholders look like `<THIS>`.
- Pushing a branch, moving `main` and flipping the launch switch happen only on the owner's explicit go.

### Node image

Every container here runs one Node image, pinned by digest: the multi-arch image of `server/Dockerfile` (Dependabot
proposes updates there). The compose files in `deploy/leeway-probot`, `deploy/leeway-crew` and `deploy/leeway-ops` carry
the same reference, and the one-off `docker run` commands below use it through `$NODE_IMAGE`. Set it once per SSH
session **[server]**:

```sh
NODE_IMAGE=node:24.23.0-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c
sudo docker pull "$NODE_IMAGE" >/dev/null && echo pinned image ok    # a digest that does not exist fails here
```

To move to a newer Node 24 image: take the reference from `server/Dockerfile` after its Dependabot update (or
`sudo docker pull node:24-alpine && sudo docker image inspect --format '{{index .RepoDigests 0}}' node:24-alpine`,
written as `node:24.x.y-alpineN@sha256:…`), put it in the three compose files and here in one commit, and restart the
services after it is on the checkout they run from. Never run a bare `node:24-alpine` tag on this host.

## 1. Site deploy gate: pull only after CI is green

leeway.icu is served from `/opt/leeway/repo/site` on the shared VPS (see [deploy/leeway-web/README.md](../deploy/leeway-web/README.md); **never run `deploy/setup.sh` on that host**). The repository moves only through `main`: a cron job, run as the deploy user every 10 minutes, fast-forwards `/opt/leeway/repo` to a new `origin/main` commit once CI is green on it ("Installed version" below). Nobody pulls by hand with `sudo`. The original, ungated auto-pull fetched `origin/main` and reset to it, so a commit went live **before** CI had checked it; the rest of this part explains why that changed and how the gate was installed.

For most of the site that is a small risk. For [Break Leeway](BREAK_LEEWAY.md) it is not: the Round 1 dates, prizes, leaderboard and winners are only trustworthy because CI refuses a page or a `community/bounty/rounds/` file that no owner signature backs (`server/scripts/check-site-claims.mjs`, including the history check against the previous `main`). The page also verifies the signatures in the browser, but a bad commit should never reach the server in the first place. So the pull must wait for green CI.

### The change (owner, on the server)

Nothing in this repository changes the server. The owner applies this once, by hand.

1. Find the current auto-pull (a cron line or a systemd timer that runs `git fetch` / `git reset` in `/opt/leeway/repo`):

   ```sh
   grep -rn "opt/leeway/repo" /etc/cron.d /etc/crontab /var/spool/cron 2>/dev/null; systemctl list-timers --all | grep -i leeway
   ```

2. Install the gate script (needs `curl` and `jq`: `apt-get install -y jq`):

   ```sh
   install -d -m 755 /opt/leeway/bin
   cat > /opt/leeway/bin/pull-if-green.sh <<'SH'
   #!/bin/sh
   # Moves /opt/leeway/repo to the newest origin/main commit only when every CI job on that commit succeeded.
   set -eu
   REPO=/opt/leeway/repo
   API=https://api.github.com/repos/Leeway-mcp/Leeway-mcp
   git -C "$REPO" fetch -q --depth 1 origin main
   SHA=$(git -C "$REPO" rev-parse FETCH_HEAD)
   [ "$SHA" = "$(git -C "$REPO" rev-parse HEAD)" ] && exit 0
   RUNS=$(curl -fsS -H 'Accept: application/vnd.github+json' "$API/commits/$SHA/check-runs?per_page=100") || exit 0
   # the CI jobs of .github/workflows/ci.yml: "checks (18)", "checks (22)" and "community"; all completed, all success
   if printf '%s' "$RUNS" | jq -e '[.check_runs[] | select(.name | test("^(checks|community)"))] as $r
        | ($r | length) >= 3 and all($r[]; .status == "completed" and .conclusion == "success")' >/dev/null; then
     git -C "$REPO" reset -q --hard "$SHA"
     echo "$(date -u +%FT%TZ) deployed $SHA"
   else
     echo "$(date -u +%FT%TZ) waiting: CI not green for $SHA"
   fi
   SH
   chmod 755 /opt/leeway/bin/pull-if-green.sh
   /opt/leeway/bin/pull-if-green.sh   # try it once by hand
   ```

3. Replace the old auto-pull with the gate (same 10-minute schedule). For a cron file, the line becomes:

   ```cron
   */10 * * * * root /opt/leeway/bin/pull-if-green.sh >> /var/log/leeway-pull.log 2>&1
   ```

   Keep whatever ownership step the old line had (for example `&& chown -R www-data:www-data /opt/leeway/repo`) after the script. For a systemd timer, point its service's `ExecStart=` at the script instead.

4. Check: `tail /var/log/leeway-pull.log` shows "deployed <sha>" only for commits whose checks are green on GitHub (Actions tab), and "waiting" otherwise.

Notes: the GitHub API is read anonymously (60 requests per hour per IP; the gate makes at most 6). A commit whose CI fails is never deployed; the next green commit is. To deploy by hand in an emergency, run `git -C /opt/leeway/repo reset --hard <sha>` yourself, knowing that it skips the gate.

`deploy/setup.sh` (for a dedicated server, not the shared VPS) installs the same ungated pull; anyone using it should apply the same change.

### Installed version (2026-12-06, updated 2026-12-07)

The gate that runs on leeway.icu is [`deploy/leeway-web/pull-if-green.py`](../deploy/leeway-web/pull-if-green.py) (Python 3, no `jq`), installed as `/opt/leeway/bin/pull-if-green.py` and run from `/etc/cron.d/leeway-site` as the repo owner every 10 minutes, logging to `/opt/leeway/pull.log`. It fast-forwards only and never resets.

- **Green means the CI workflow run itself.** For a commit it asks `GET /repos/Leeway-mcp/Leeway-mcp/actions/workflows/ci.yml/runs?head_sha=<sha>&event=push&branch=main` and takes the newest run (by run number and attempt). Only `completed` + `success` deploys; a queued or in-progress run, a failure, a cancellation or no run at all means wait. Check runs from other apps or workflows are not consulted. The tip of `main` is checked first, so the usual case costs one request.
- **Bot commits.** GitHub runs no CI on the pushes of the scheduled supply and metrics workflows, so a commit is also let through when its parent is already deployed and every file it changes is one of exactly `site/api/supply.json`, `site/api/supply/{total,circulating}.{txt,json}`, `site/metrics/latest.json`, `site/metrics/history.json`, each a regular file (mode `100644`, never a symlink), the JSON files parse and the `.txt` files hold a plain decimal number. Anything else waits for green CI.
- **No overlap.** The script holds an exclusive `flock` on `/opt/leeway/repo/.git/leeway-pull-if-green.lock`; a cron run that starts while the previous one is still working exits at once.
- **Optional token.** Anonymous reads are limited to 60 per hour per IP. To read authenticated, give the cron line a `GITHUB_TOKEN` (a fine-grained token with read-only access to this public repository's Actions is enough), for example through an `EnvironmentFile` or a root-only file sourced by the cron line. The script never prints it.

To update the installed copy (owner, on the server): `install -m 755 /opt/leeway/repo/deploy/leeway-web/pull-if-green.py /opt/leeway/bin/pull-if-green.py` after the change has been deployed and reviewed.

CI also refuses any symlink under `site/` (`git ls-files -s site`, mode `120000`), so the web container only ever serves regular files from the repository.

### Recommended: keep private mounts outside the served site root (owner step)

The `web` container serves `/srv` (the repository's `site/`) and also mounts the Caddyfile at `/etc/caddy/Caddyfile` and the private GoAccess report at `/stats` (served only under `/_stats/` with basic auth). Keep it that way: never mount `/stats`, the Caddyfile or any other private file inside `/srv` or another directory that `file_server` serves without authentication, so that nothing in a commit can expose them. This is a recommendation for the server configuration; nothing in this repository changes it.

## 2a. Bot only: @LeewayProBot answers, without Crew Pass

Today nothing polls @LeewayProBot, so `/start` gets silence. This part brings the bot online fast with its public commands
only, and changes nothing else: no Crew Pass service, no API, no Caddy, no site change, no `main` move. Code and tests:
[community/probot/](../community/probot/README.md).

| Command | Reply |
|---|---|
| `/start` | a short welcome (what Leeway is, the token in one line, the safety line) with buttons: 🌐 Website · 📚 Docs · 🐛 Break Leeway (bounty) · 🔥 Burns · ⛵ Crew Pass ("coming soon" popup while `launched` is false) · 💬 Community chat · 🐦 X |
| `/burns` | live total burned, % of supply, number of burns, the latest burn with its Blockscout proof link (5-minute cache; the last read or the published snapshot when the chain is down, labelled) |
| `/bounty` | the current Break Leeway round from its owner-signed program only: open/upcoming/closed, time left, prizes, points, how to report privately; never a report |
| `/release` | npm's latest leeway-mcp, three "what's new" lines from its release notes (`docs/releases/`, or CHANGELOG.md), the install command |
| `/guard` | what Leeway Guard is, the Chrome and Firefox links, the store versions and an honest note when the stores lag the repo |
| `/faq` | 7 short answers, with the safety line |
| `/help` | the list |

Groups: commands and mentions only, as a reply to the message; the same command in the same group at most once per 30
seconds; 10 replies a minute per group; 6 commands a minute per user; no greeting on join. The bot never writes first:
every message answers an update, in that update's chat. The Crew Pass commands of the old menu (`/crew`, `/watch`, …)
answer "coming soon". At start the bot sets its command menu to the list above (`PROBOT_SET_MENU=0` keeps the old one).

**What the owner provides:** the @LeewayProBot token, typed once at a hidden prompt in 2a.3 (never in a chat, a file in the
repository or a command line), and the go to push `feat/bot-polish` (2a.1).

### 2a.0 Checks (read-only)

**[server]**

```sh
sudo docker ps --format '{{.Names}} {{.Status}}' | grep -iE 'probot|crew|bot' || echo "no bot container"   # expect: no bot container
id -u; id -g                                                                                   # the deploy user's ids, for 2a.2
```

If `leeway-crew` runs, the Crew Pass service already polls the bot: stop here, the bot is not silent for that reason.

### 2a.1 Push the branch (not `main`), owner's go

**[laptop]**

```sh
git push origin feat/bot-polish
```

### 2a.2 A checkout of the branch, and the community dependencies

**[server]**, as the deploy user (git without `sudo`):

```sh
sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 755 /opt/leeway/probot-src
git clone -q --depth 1 --branch feat/bot-polish https://github.com/Leeway-mcp/Leeway-mcp.git /opt/leeway/probot-src
git -C /opt/leeway/probot-src log -1 --oneline                   # the head you pushed in 2a.1
sudo docker run --rm --user "$(id -u):$(id -g)" -e npm_config_cache=/tmp/npm -v /opt/leeway/probot-src/community:/c -w /c \
  "$NODE_IMAGE" npm ci --omit=dev --ignore-scripts --no-audit --no-fund
```

### 2a.3 Files and the token

**[server]**

```sh
sudo install -d -m 755 /opt/leeway/probot
sudo cp /opt/leeway/probot-src/deploy/leeway-probot/docker-compose.yml /opt/leeway/probot/
sudo install -m 600 -o root -g root /opt/leeway/probot-src/deploy/leeway-probot/probot.env.example /opt/leeway/probot/probot.env
sudo sed -i -E '/^PROBOT_TOKEN=$/d' /opt/leeway/probot/probot.env

# the token at a hidden prompt: not echoed, not in the shell history, not in ps (printf is a shell builtin)
read -rsp 'PROBOT_TOKEN (@LeewayProBot): ' T; echo; printf 'PROBOT_TOKEN=%s\n' "$T" | sudo tee -a /opt/leeway/probot/probot.env >/dev/null; unset T

# check the name, never the value: exactly once and set; root 600
sudo awk -F= '/^PROBOT_TOKEN=/{n++; s=(length($2)?"set":"EMPTY")} END{print "PROBOT_TOKEN", s, n"x"}' /opt/leeway/probot/probot.env
sudo stat -c '%U %a' /opt/leeway/probot/probot.env
sudo install -d -o 1000 -g 1000 -m 700 /var/lib/leeway-probot   # the polling offset only
```

### 2a.4 One poller per token

Telegram delivers updates to one `getUpdates` poller or to a webhook, never both. Check, with the token kept out of the
command line (`curl -K -` reads the URL from stdin):

```sh
TOKEN=$(sudo sed -n 's/^PROBOT_TOKEN=//p' /opt/leeway/probot/probot.env)
tg() { printf 'url = "https://api.telegram.org/bot%s/%s"\n' "$TOKEN" "$1" | curl -s -K -; echo; }
tg getMe | head -c 200                          # "username":"LeewayProBot"
tg getWebhookInfo | head -c 300                 # "url":"" means no webhook; otherwise run: tg deleteWebhook
tg 'getUpdates?timeout=0&limit=1' | head -c 120 # {"ok":true,...}; error 409 Conflict = something else polls this token
unset TOKEN; unset -f tg
```

A 409 means another container, an old test run or a laptop polls the token: find it and stop it first.

### 2a.5 Start, and health checks

**[server]**

```sh
cd /opt/leeway/probot && sudo docker compose up -d && sudo docker compose logs --tail=20 probot
#   [probot] bot @LeewayProBot polling (bot-only mode: public commands; Crew Pass not served here)
sudo docker exec leeway-probot node probot/bot.mjs --health                 # ok   (it polled Telegram in the last 3 minutes)
sudo docker inspect --format '{{.State.Health.Status}}' leeway-probot       # healthy (after about a minute)
sudo docker compose logs probot | grep -cE '[0-9]{8,}:[A-Za-z0-9_-]{30,}'   # 0: the token never appears in the log
```

**[Telegram]**: open https://t.me/LeewayProBot and press Start: the welcome with seven buttons. Press 🔥 Burns (the burn
total with a proof link) and ⛵ Crew Pass (a "coming soon" popup); send `/bounty` (Round 1 with the time left),
`/release`, `/guard`, `/faq`. The menu button lists the seven commands.

Optional, for the community chat: in @BotFather, `/setjoingroups` → Enable (if it was disabled) and keep
`/setprivacy` → Enable (the bot then sees only commands and mentions); add @LeewayProBot to the chat as an ordinary member
(no admin rights) and try `/burns@LeewayProBot`.

What the log may say: `poll error: 409 Conflict, another process polls this token` (2a.4), `burns read failed` or
`npm read failed` (the chain or npm did not answer; the bot answers from its cache or says it couldn't read right now).

### 2a.6 Updates, and moving to the main checkout

The checkout in `/opt/leeway/probot-src` does not auto-pull. To take a new commit of the branch:
`git -C /opt/leeway/probot-src pull --ff-only` (deploy user, no `sudo`), then `cd /opt/leeway/probot && sudo docker compose restart`.

Once `main` contains `community/probot/` (the owner merges the branch), point the bot at the auto-pulled main checkout,
so `/bounty`, `/guard` and the CHANGELOG fallback follow `main`:

```sh
# community/node_modules in the main checkout (skip if the Crew Pass service already installed it, C9); deploy user's ids
sudo docker run --rm --user "$(id -u):$(id -g)" -e npm_config_cache=/tmp/npm -v /opt/leeway/repo/community:/c -w /c \
  "$NODE_IMAGE" npm ci --omit=dev --ignore-scripts --no-audit --no-fund
git -C /opt/leeway/repo status --short | head -3                 # must print nothing (node_modules is gitignored)
sudo sed -i 's#- /opt/leeway/probot-src:/repo:ro#- /opt/leeway/repo:/repo:ro#' /opt/leeway/probot/docker-compose.yml
cd /opt/leeway/probot && sudo docker compose up -d && sudo docker compose logs --tail=5 probot
rm -rf /opt/leeway/probot-src                                    # deploy user's files, no sudo
```

### 2a.7 Stop, start, hand over to Crew Pass, remove

```sh
cd /opt/leeway/probot && sudo docker compose down     # stop: the bot is silent again
cd /opt/leeway/probot && sudo docker compose up -d    # start again
```

**Hand over to the Crew Pass service (part 2).** The Crew Pass service polls the same token and serves the same public
commands (plus `/crew`, `/watch` and the rest), so stop this service right before C4, and in C3 copy the token instead of
typing it again:

```sh
# in C3, instead of the read -rsp line: the token, server-side
sudo sed -n 's/^PROBOT_TOKEN=/CREW_BOT_TOKEN=/p' /opt/leeway/probot/probot.env | sudo tee -a /opt/leeway/crew/crew.env >/dev/null
# in C3, once: the buy feed's lines under the same names (the crew service reads PROBOT_BUY_* as they are, 2a.8), but not
# the one-shot PROBOT_BUY_BACKFILL_MINUTES (it already ran; buys.json records it)
sudo grep -E '^PROBOT_BUY_' /opt/leeway/probot/probot.env | grep -v '^PROBOT_BUY_BACKFILL_MINUTES=' | sudo tee -a /opt/leeway/crew/crew.env >/dev/null
sudo grep -c '^PROBOT_BUY_CHATS=' /opt/leeway/crew/crew.env      # 1
# in C3, once, if the chat guard is on (2a.9): its lines under the same names (CREW_OWNER_ID is set in C3 anyway)
sudo grep -E '^PROBOT_GUARD_' /opt/leeway/probot/probot.env | sudo tee -a /opt/leeway/crew/crew.env >/dev/null
sudo grep -c '^PROBOT_GUARD_CHATS=' /opt/leeway/crew/crew.env    # 1 when the guard is on, 0 when it is off

cd /opt/leeway/probot && sudo docker compose down                 # right before C4: from here on its files no longer change
# the polling offset: the crew service starts after the last update the bot-only service handled, so nothing is answered twice
sudo install -m 600 -o 1000 -g 1000 /var/lib/leeway-probot/state.json /var/lib/leeway-crew/probot-state.json
# the buy feed's state: buys.json (block cursor, queue, posted keys, backfill record) and buys-media.json (the cached
# animation file_ids; the same bot, so the ids stay valid). Nothing is posted twice, no animation is uploaded twice,
# and buys made during the switch are posted once by the crew service.
for f in buys.json buys-media.json; do sudo install -m 600 -o 1000 -g 1000 "/var/lib/leeway-probot/$f" "/var/lib/leeway-crew/$f" || echo "MISSING $f: stop and check"; done
sudo cmp /var/lib/leeway-probot/buys.json /var/lib/leeway-crew/buys.json && sudo cmp /var/lib/leeway-probot/buys-media.json /var/lib/leeway-crew/buys-media.json && echo "buy feed state copied"
sudo stat -c '%n %u:%g %a' /var/lib/leeway-crew/probot-state.json /var/lib/leeway-crew/buys.json /var/lib/leeway-crew/buys-media.json   # 1000:1000 600 each
```

The crew service reads `probot-state.json` once, on its first poll, and only while its own database has no offset yet
(its log says `polling offset taken over from the bot-only service`). Without the file, Telegram re-sends the updates
the bot-only service handled in its last poll, and they are answered a second time. It reads `buys.json` and
`buys-media.json` at start (the log says `buys: buy feed on: …` and must **not** say `buys: starting at block …`: that
line means the cursor was not found, the switch buys are skipped and the first post uploads the animation again). The
copy is tested in `community/probot/test/buys.test.mjs` (section 14). Run C4 right after the copy: buys found more than
60 minutes after they happened (`PROBOT_BUY_MAX_AGE_MIN`) go to `/buys` only.

If Crew Pass is rolled back, stop `leeway-crew` first, copy the buy feed's state back (the crew service has posted since
the hand-over), then bring this service back:

```sh
cd /opt/leeway/crew && sudo docker compose stop crew
sudo docker ps --format '{{.Names}}' | grep -x leeway-crew && echo "STILL RUNNING: stop it first" || echo "crew stopped"
for f in buys.json buys-media.json; do sudo install -m 600 -o 1000 -g 1000 "/var/lib/leeway-crew/$f" "/var/lib/leeway-probot/$f"; done
cd /opt/leeway/probot && sudo docker compose up -d && sudo docker compose logs --tail=10 probot   # buys: buy feed on: … (no "starting at block")
```

`probot.env` still holds `PROBOT_TOKEN` and `PROBOT_BUY_CHATS` (both were copied out, not moved), so the feed carries on.
To resume Crew Pass, repeat the hand-over: probot down, both copies from `/var/lib/leeway-probot` again, crew up.

**Remove** (the bot goes silent):

```sh
cd /opt/leeway/probot && sudo docker compose down
sudo shred -u /opt/leeway/probot/probot.env && sudo rm -rf /opt/leeway/probot /var/lib/leeway-probot
rm -rf /opt/leeway/probot-src
```

Never `deploy/setup.sh`, never `sudo git pull`: this part touches only `/opt/leeway/probot`, `/opt/leeway/probot-src` and
`/var/lib/leeway-probot`.

### 2a.8 Live $LEEWAY buy feed in the community group (optional, off by default)

The bot can post every real on-chain $LEEWAY buy into the community group, because the Robinhood Chain community's buy
bot does not show them. Code and tests: `community/probot/buys.mjs` (README, "Buy feed"). What it does:

- Reads Uniswap v4 `Swap` events of the Pons LEEWAY/ETH pool (pool id `0xd815…4552`) on the v4 PoolManager
  `0x8366…0951` with `eth_getLogs`, only blocks with 2 confirmations or more, from a block cursor kept in
  `/var/lib/leeway-probot/buys.json`. A restart neither replays nor skips. Ranges are capped, and RPC failures back off
  up to 5 minutes without stopping the bot.
- A buy is ETH into the pool and LEEWAY out to the trader. Buys of 0.001 ETH or more are posted. Several in a minute are
  batched into one message. Sells are not posted unless `PROBOT_BUY_SELLS=1`.
- Buys by the deployer wallet `0xeffb…2ad3` are the team's buy-and-burn. They are posted as **"🔥 buy & burn (team)"**
  ("not organic demand"), or left out with `PROBOT_BUY_TEAM=hide`.
- Message: ETH spent (the amount that went into the pool swap; the Pons hook fee and any router fee come on top),
  LEEWAY received, ~USD (ETH/USD from Coinbase, else CoinGecko, cached for 5 minutes, left out when neither answers),
  the buyer's short address and the transaction on Blockscout, the market cap (pool price × (1B − the dEaD balance)) and
  a size bar. No predictions, no hype words.
- It posts **only** to the group ids in `PROBOT_BUY_CHATS` (negative numbers; a user id is refused, so it can never DM).
  `/buys` (the last 5 buys) exists only in those groups. `/chatid` answers group admins only.
- It posts only while this container holds the token (a 409 Conflict pauses it), so two services never post twice.

New outbound HTTPS: `api.coinbase.com` and `api.coingecko.com` (the ETH/USD price). No new npm dependency.

**What the owner provides:** the go to merge `feat/buy-alerts` into `feat/bot-polish` and push (a fast-forward), and
adding @LeewayProBot to the community group.

**1. Pull the code** **[server]**, as `hopdeploy` (git without `sudo`, never `sudo git pull`, never `deploy/setup.sh`):

```sh
git -C /opt/leeway/probot-src pull --ff-only
git -C /opt/leeway/probot-src log -1 --oneline            # the head that was pushed
test -f /opt/leeway/probot-src/community/probot/buys.mjs && echo "buy feed code present"
cd /opt/leeway/probot && sudo docker compose up -d --force-recreate && sudo docker compose logs --tail=5 probot
```

The feed is still off (no `PROBOT_BUY_CHATS`). The new `/chatid` command is live.

**2. Find the group id and add it to `probot.env`.**

**[Telegram]**: the owner adds @LeewayProBot to the community group as an ordinary member. (If the group allows only
admins to post, give the bot the "send messages" right only.) Then a group admin sends `/chatid@LeewayProBot` in the
group. The bot answers with the id, for example `-1001234567890`. It stays silent for anyone who is not an admin.

Without `/chatid` (another way): stop the bot, read `getUpdates` once with the token kept out of the command line
(2a.4), and look for `"chat":{"id":-100…` of the group (someone must have sent `/burns@LeewayProBot` there first):

```sh
cd /opt/leeway/probot && sudo docker compose stop
TOKEN=$(sudo sed -n 's/^PROBOT_TOKEN=//p' /opt/leeway/probot/probot.env)
printf 'url = "https://api.telegram.org/bot%s/getUpdates?timeout=0"\n' "$TOKEN" | curl -s -K - | grep -o '"chat":{"id":-[0-9]*,"title":"[^"]*"' | sort -u
unset TOKEN
cd /opt/leeway/probot && sudo docker compose start
```

**[server]**: add the id (the format is checked first; the file stays root 600):

```sh
CHAT='-1001234567890'                                     # the id from /chatid
printf '%s\n' "$CHAT" | grep -qE '^-[0-9]{5,16}$' && printf 'PROBOT_BUY_CHATS=%s\n' "$CHAT" | sudo tee -a /opt/leeway/probot/probot.env >/dev/null
sudo grep -c '^PROBOT_BUY_CHATS=' /opt/leeway/probot/probot.env   # 1
sudo stat -c '%U %a' /opt/leeway/probot/probot.env               # root 600
```

Optional lines in the same file (defaults in brackets): `PROBOT_BUY_MIN_ETH` [0.001], `PROBOT_BUY_CONFIRMATIONS` [2],
`PROBOT_BUY_SELLS=1` [off], `PROBOT_BUY_TEAM=hide` [label], `PROBOT_BUY_BATCH_PER_MIN` [18], `PROBOT_BUY_BATCH=1` [off], `PROBOT_BUY_POLL_SEC` [15],
`PROBOT_BUY_MAX_RANGE` [10000 blocks], `PROBOT_BUY_MAX_AGE_MIN` [60], `PROBOT_BUY_GIF=0` [animations on]. Several groups: ids separated by commas.

**Animations and the one-shot backfill.** Each post goes out as an animation (`community/probot/assets/buy.mp4`, or
`burn.mp4` for the team's buy-and-burn) with the text as its caption; the first upload's Telegram `file_id` is cached in
`/var/lib/leeway-probot/buys-media.json`. A caption over 1024 characters, or any `sendAnimation` error except a 429, falls
back to the plain text message. `PROBOT_BUY_BACKFILL_MINUTES=120` (one line, appended with the `tee -a` pattern above, then
recreate) posts the buys of the last 120 minutes that were not posted before, once: one post every 3 s, at most 30 posts.
`buys.json` records the run (`"backfill": {…}`), so a restart never repeats it; still delete the line afterwards
(`sudo sed -i '/^PROBOT_BUY_BACKFILL_MINUTES=/d' /opt/leeway/probot/probot.env`) and recreate. Log lines: `buys: backfill:
N trade(s) of the last 120 min not posted before … → N post(s)`, then `buys: backfill: done`. `/ca` (alias `/contract`,
or a group message that is exactly "ca") answers with the contract address; the command menu picks it up on restart
(`PROBOT_SET_MENU` is on by default).

**3. Restart so the container reads the new environment.** `docker compose restart` keeps the old environment, so recreate:

```sh
cd /opt/leeway/probot && sudo docker compose up -d --force-recreate && sleep 20 && sudo docker compose logs --tail=10 probot
#   [probot] buys: buy feed on: 1 chat(s), min 0.001 ETH, 2 confirmation(s), sells off, team buys labelled
#   [probot] buys: starting at block 134…              (first start only: buys from here on, nothing older)
sudo docker exec leeway-probot node probot/bot.mjs --health                 # ok
sudo docker compose logs probot | grep -cE '[0-9]{8,}:[A-Za-z0-9_-]{30,}'   # 0
```

**[Telegram]**: in the group, `/buys@LeewayProBot` answers "No buys … seen since the feed started" until the first buy,
then lists the last five. The first real buy appears within about 15 seconds. Check it against the transaction link.

What the log may say: `buys: chain read failed … (retrying with back-off)` (the RPC is down; logged at most every 5
minutes, nothing is lost), `buys: post to a buy chat failed` (the bot was removed from the group or cannot post there;
the post waits up to an hour), `buys: PROBOT_BUY_CHATS: "…" is not a group chat id` (fix the line, recreate).

**Off or pause:** delete the `PROBOT_BUY_CHATS` line (`sudo sed -i '/^PROBOT_BUY_CHATS=/d' /opt/leeway/probot/probot.env`)
and recreate as in step 3. The cursor stays in `buys.json`. When the feed comes back (or after a restart), the buys made
in between are posted once, marked with how long ago they happened. Buys found more than 60 minutes after they happened
(`PROBOT_BUY_MAX_AGE_MIN`) are only listed in `/buys`, not posted, so a long pause never floods the group. A post that
cannot be sent for an hour is dropped. To start fresh at the chain head instead, also run
`sudo rm /var/lib/leeway-probot/buys.json`.

**Hand-over to Crew Pass (2a.7):** the Crew Pass service runs the same feed (`crew/server.mjs` `createCrewBuyFeed`: the
same module, the same animations, the same "configured group chats only" check, and no post while its polling does not
hold the token), and its groups go through the same front door, so `/buys`, `/chatid`, `/ca`, `/contract` and the bare
"ca" answer as here. The commands are in 2a.7: the `PROBOT_BUY_*` lines copied into `crew.env` in C3 (without the one-shot
backfill line), and `buys.json` + `buys-media.json` copied into `/var/lib/leeway-crew` (owner 1000:1000, mode 600) after
`docker compose down` and right before C4. Without the copy the Crew service starts at the chain head (buys during the
switch are skipped) and uploads both animations again. How the settings map:

| leeway-probot | Crew Pass service |
|---|---|
| `PROBOT_BUY_CHATS`, `PROBOT_BUY_MIN_ETH`, `PROBOT_BUY_SELLS`, `PROBOT_BUY_TEAM`, `PROBOT_BUY_GIF`, `PROBOT_BUY_BACKFILL_MINUTES` and every other `PROBOT_BUY_*` | the same names, read as they are (no `CREW_` aliases) |
| `/var/lib/leeway-probot/buys.json`, `buys-media.json` (`PROBOT_DATA_DIR`) | `/var/lib/leeway-crew/buys.json`, `buys-media.json` (`CREW_DATA_DIR`) |
| `PROBOT_TOKEN` | `CREW_BOT_TOKEN` (copied server-side in C3) |
| `PROBOT_USERNAME` | `CREW_BOT_USERNAME` (compose: `LeewayProBot`) |
| `PROBOT_RPC_URL` (chain reads of `/burns` and the feed) | `CREW_RPC_URL`, default `rpc` in `config.json` (the same public Robinhood Chain RPC); `PROBOT_RPC_URL` is not read |
| `PROBOT_SET_MENU` | none: the crew service sets its own menu on every start (docs/telegram/BOT.md, "Menus") |
| `PROBOT_HEARTBEAT`, `--health` | `GET /api/crew/health` (the compose healthcheck) |
| `PROBOT_GUARD_CHATS`, `PROBOT_GUARD_STAFF`, `PROBOT_GUARD_RESTRICT` and every other `PROBOT_GUARD_*` (2a.9) | the same names, read as they are; `CREW_OWNER_ID` gets the notices in both |

### 2a.9 Community chat guard (optional, off by default)

Protection for the community group (@leewaymcpchat, chat id `-1006025932458`) against seed-phrase phishing, fake contract
addresses, fake admins and scam links. Code, rules and tests: `community/probot/chatguard.mjs` (README, "Chat guard"). It
acts **only** in the group ids of `PROBOT_GUARD_CHATS`; without that line nothing changes. In those groups:

- a pasted **seed phrase or private key** (a 12-24-word BIP-39 or Electrum seed with a valid checksum, also abbreviated
  or with look-alike letters, in text, captions, edits, polls and quotes; a WIF / xprv / Solana key that passes its own
  check; a 64-hex key) is deleted from anyone, and "Never share a seed phrase or private key. Admins never DM first." is
  posted and removed after ~60 s. A 64-hex from an admin, staff or the linked channel (release checksums), a bare
  `0x…` 64-hex and a seed with one word wrong get a short note instead; checksums, digests, salts and `sha256sum` lines
  are not keys;
- a **0x address that is not $LEEWAY** with contract wording (CA, contract, migration, v2, token, buy, …; Cyrillic and
  digit look-alikes folded) gets a reply with the real contract (the `/ca` text), also when a message is edited into one
  (never deleted; once per address per 2 minutes, 6 per 10 minutes per group);
- a **new member, or a channel posting, with a staff-like name** (Leeway, admin, support, mod, team, official;
  look-alike letters from other scripts and right-to-left tricks folded) who is not in `PROBOT_GUARD_STAFF` gets a warning
  in the group, and the owner (`CREW_OWNER_ID`) a private notice; a long-time member posting as "Leeway + a staff word"
  too. No ban. `PROBOT_GUARD_RESTRICT=1` also mutes "Leeway + a staff word" names (not "Leeway Fan" or "Team Rocket"),
  only after the warning with its "✅ Approve" button is in the chat, for 24 h at most; `/guard muted` lists them. Over
  the limits, warnings are batched and owner notices go into a "+N more" digest, never dropped;
- **links of members who joined less than 24 h ago, and of channels**, are deleted when they match the built-in patterns
  (look-alikes of leeway.icu, drainer hosts, fake Leeway support on t.me / `tg://`, wallet lures on telegra.ph,
  redirects to any of these; for new members also shorteners, raw IPs, IPFS gateways and Leeway-branded hosts) or
  `PROBOT_GUARD_DENY`; inline buttons count; `PROBOT_GUARD_LINKS=new-strict` deletes every link of a new member but the
  official ones;
- one short **welcome** per 5 minutes at most (/ca, leeway.icu, docs, "Admins never DM first. Leeway will never ask for
  your seed phrase.");
- group admins get `/guard status`, `/guard muted`, `/guard on`, `/guard off` and `/warn` (as a reply). `/guard off` needs
  the owner or an admin with "Delete messages" or "Ban users", lasts 60 minutes (then the guard turns itself back on), and
  the owner gets a notice.

It never DMs a member (the only private messages are the notices to the owner), never bans, and never logs message text
(a keyed hash only). It keeps `chatguard.json` in the data dir (`/data` in the container: keyed hashes of join times and
mutes for 24 h, and the ids of its own warnings still to delete), so a restart does not forget who is new. No new
outbound host, no new dependency.

**Start in warn-only mode for the first week.** Do not add `PROBOT_GUARD_RESTRICT=1` or `PROBOT_GUARD_LINKS=new-strict` at
first: watch `/guard status` and the owner notices for a week, add missing team ids (and the linked channel, if any
channel posts get flagged) to `PROBOT_GUARD_STAFF`, then decide on restrict mode.

**What the owner provides:** the go to fast-forward `feat/bot-polish` to `feat/chat-guard` and push (it is a fast-forward:
`feat/chat-guard` is `radar/launch-ready` plus the guard, and `radar/launch-ready` already contains `feat/bot-polish`); the
team's numeric Telegram ids for `PROBOT_GUARD_STAFF` (each person sends `/myid` to the bot once Crew Pass runs, or reads
it from a bot such as @userinfobot); the owner's own id for `CREW_OWNER_ID` (and pressing Start in @LeewayProBot once, so
the notices can arrive); and the bot's admin rights in the group.

**1. [Telegram] Make the bot an admin of the group.** Group → Administrators → Add admin → @LeewayProBot, with **Delete
messages** (required to delete), **Ban users** (only for `PROBOT_GUARD_RESTRICT=1`), nothing else. An admin bot receives
every group message (Telegram's privacy mode does not apply to admins); a bot that is not an admin sees only commands, so
the guard would see almost nothing. Without Delete messages it still runs and warns instead of deleting.

**2. [server] Pull the code** (as `hopdeploy`, git without `sudo`, never `sudo git pull`, never `deploy/setup.sh`):

```sh
git -C /opt/leeway/probot-src pull --ff-only
git -C /opt/leeway/probot-src log -1 --oneline                                  # the head that was pushed
test -f /opt/leeway/probot-src/community/probot/chatguard.mjs && echo "chat guard code present"
```

**3. [server] Add the lines to `probot.env`** (the formats are checked first; the file stays root 600):

```sh
CHAT='-1006025932458'                                     # the community group (or the id /chatid@LeewayProBot shows)
printf '%s\n' "$CHAT" | grep -qE '^-[0-9]{5,16}$' && printf 'PROBOT_GUARD_CHATS=%s\n' "$CHAT" | sudo tee -a /opt/leeway/probot/probot.env >/dev/null
STAFF='111111111,222222222'                               # the team's numeric Telegram ids (channels as -100…), comma-separated (may stay empty)
printf '%s\n' "$STAFF" | grep -qE '^([0-9]{1,15}|-100[0-9]{6,13})(,([0-9]{1,15}|-100[0-9]{6,13}))*$' && printf 'PROBOT_GUARD_STAFF=%s\n' "$STAFF" | sudo tee -a /opt/leeway/probot/probot.env >/dev/null
ID='123456789'                                            # the owner's numeric Telegram id: impersonation notices
printf '%s\n' "$ID" | grep -qE '^[0-9]{1,15}$' && ! sudo grep -q '^CREW_OWNER_ID=' /opt/leeway/probot/probot.env && printf 'CREW_OWNER_ID=%s\n' "$ID" | sudo tee -a /opt/leeway/probot/probot.env >/dev/null
sudo grep -cE '^(PROBOT_GUARD_CHATS|PROBOT_GUARD_STAFF|CREW_OWNER_ID)=' /opt/leeway/probot/probot.env   # 3 (2 without staff)
sudo stat -c '%U %a' /opt/leeway/probot/probot.env       # root 600
```

Optional lines in the same file (defaults in brackets; leave the first two out for the warn-only first week):
`PROBOT_GUARD_RESTRICT=1` [warn only], `PROBOT_GUARD_LINKS=new-strict|all|off` [new: members who joined < 24 h ago, and
channels], `PROBOT_GUARD_NEW_HOURS` [24], `PROBOT_GUARD_DENY=bad.example,other.example` [none], `PROBOT_GUARD_WELCOME=0`,
`PROBOT_GUARD_CA=0`, `PROBOT_GUARD_NAMES=0` [each on].

**4. [server] Recreate** (`restart` keeps the old environment):

```sh
cd /opt/leeway/probot && sudo docker compose up -d --force-recreate && sleep 10 && sudo docker compose logs --tail=10 probot
#   [probot] chat guard on: 1 chat(s), 2 staff id(s), links new, restrict off, welcome on, owner notices on, state kept in the data dir
#   [probot] bot @LeewayProBot polling (bot-only mode: public commands; Crew Pass not served here)
sudo docker exec leeway-probot node probot/bot.mjs --health                 # ok
sudo docker compose logs probot | grep -cE '[0-9]{8,}:[A-Za-z0-9_-]{30,}'   # 0
```

After the first join or warning: `sudo docker exec leeway-probot stat -c '%a' /data/chatguard.json` prints `600`.

**5. [Telegram] Check in the group**, as an admin: `/guard status@LeewayProBot` shows `State: on` and `Bot rights: admin ·
delete messages ✅`. From a second, ordinary account: send `CA 0x1111111111111111111111111111111111111111` (a reply with
the real contract), then the BIP-39 test phrase `legal winner thank year wave sausage worth useful legal winner thank yellow`
(a public test vector, never a real wallet: it is deleted and the warning disappears after a minute). As a reply to any
message, an admin's `/warn` posts a warning. `/guard muted@LeewayProBot` says "Nobody is muted by the guard right now"
in warn-only mode.

What the log may say: `chat guard: no "Delete messages" right in -100…` (step 1; once an hour), `chat guard: PROBOT_GUARD_RESTRICT=1
but no "Ban users" (restrict) right` (step 1), `chat guard: owner notice failed` (the owner has not pressed Start in the
bot), `PROBOT_GUARD_CHATS: "…" is not a group chat id` (fix the line, recreate), `chat guard: state restored (…)` (after a
restart), `chat guard: could not save its state` (the data dir is not writable), `chat guard: /guard off refused` (an
admin without the rights tried). Action lines name the chat and carry only `msg#…` / `user#…` / `channel#…` hashes.

**Pause for a moment:** the owner or an admin with "Delete messages" or "Ban users" sends `/guard off` in the group: off for
60 minutes (then it turns itself back on; `/guard on` sooner), and the owner gets a notice. **Off for good:**
`sudo sed -i '/^PROBOT_GUARD_/d' /opt/leeway/probot/probot.env` and recreate as in step 4 (keep `CREW_OWNER_ID`, the Crew
Pass service uses it too); `sudo docker exec leeway-probot rm -f /data/chatguard.json` removes its state.

**Crew Pass service** (after the hand-over, or if it already holds the token): the same lines go into
`/opt/leeway/crew/crew.env` (`CREW_OWNER_ID` is already there from C3; the 2a.7 hand-over copies the `PROBOT_GUARD_*` lines),
the crew checkout must contain `community/probot/chatguard.mjs`, and `cd /opt/leeway/crew && sudo docker compose up -d
--force-recreate crew` applies them. Its log says `[crew] chat guard on: …`; its state is `/data/chatguard.json` of the crew
container (a new file: members who joined in the minutes around the hand-over count as long-time members once).

## 2. Crew Pass launch checklist

One deploy covers Crew Pass M1 to M5. The Crew Pass service (`community/crew/server.mjs`) is one container: the API
behind `leeway.icu/api/crew`, the bot @LeewayProBot, Wallet Watch (alerts through the same bot), agent alerts (M4: the
hosted relay, webhook `leeway.icu/api/crew/hook/<feed id>`), agent profiles (M5: files served at `leeway.icu/agent/` by a
tiny separate container, C6b), the hourly pass re-check and a one-minute due sweep, with one SQLite file.

**What ships.** The branch `crew/launch-ready` is `main` (at 20b4451, 2026-12-10) plus `release/crew`, `feat/crew-launch` and `feat/bot-polish`: Crew Pass M1 to M5, the bot's public front door, the Leeway
Ops site parts (cookie consent, opt-in first-party analytics, the feedback form; they degrade quietly when Ops is not
running: analytics send nothing and the form offers email), and the no-holder-payouts cleanup. Nothing in it changes
the MCP server package or Leeway Guard.

**Soft launch first, one switch.** `community/crew/config.json` has `"launched": false`. While it is false, every Crew
Pass label on the site says "coming soon" (crew.html, token.html, index.html, rewards.html, docs.html; check-site-claims
enforces it) and the bot answers exactly as the bot-only service of part 2a does: the Crew Pass commands (`/crew`,
`/watch`, `/alerts`, ...) and the ⛵ button say "coming soon", groups get the public commands. Two exceptions: the owner
(`CREW_OWNER_ID`) gets every command, to test the soft launch with real wallets, and an account that is already a member
keeps full access (so switching back to false never locks anyone out of `/status`, `/unwatch` or `/delete`). `/myid`
answers everyone. The launch switch (C11) flips the site labels and, at the same moment, opens the bot: the service
re-reads `config.json` from its checkout on every message, so no restart is needed once it runs from the auto-pulled
main checkout (C9); before C9, pull `/opt/leeway/crew-src` after the switch commit.

**Order: crew service first, then the site.** C0 to C7 bring the service and `/api/crew` up from a separate checkout of
the branch; the current site never calls `/api/crew`, so this breaks nothing. Only then `main` moves (C8) and the gate
(part 1) publishes the pages within about 10 minutes of green CI. Leeway Ops (part 3) is a separate service: deploy it before,
after, or not at all.

### What the owner provides

| Input | Where it goes | Notes |
|---|---|---|
| The @LeewayProBot token (the current one; the owner keeps it) | typed at a hidden prompt in C3, into `/opt/leeway/crew/crew.env` only | never in the repo, a chat, a ticket or a command line. No other process may poll it (C3 checks) |
| `CREW_OWNER_ID`: your **numeric** Telegram id | C3 | @userinfobot answers `Id: 123456789`; or leave it empty, start (C4), send `/myid` to the bot, add it and restart. It is the only account that can approve agent profiles and it gets the owner alarms |
| The go to push `crew/launch-ready` | C1 | branch only, not `main` |
| The go to move `main` | C8 | publishes the pages ("coming soon") |
| The go to flip the launch switch | C11 | after the soft launch looks right |
| Optional: a paid Base RPC URL | `CREW_WATCH_RPC_BASE` in C3 | without it Base runs in curated scope (USDC, WETH, cbBTC, DAI, AERO, Permit2) |

Generated on the server in C3, never typed by anyone: `CREW_PROXY_SECRET`, `CREW_ALERTS_FEED_KEY`, `CREW_LEDGER_KEY`.
Copy the last two into your password manager afterwards (`sudo grep -E '^CREW_(ALERTS_FEED|LEDGER)_KEY=' /opt/leeway/crew/crew.env`
on your own terminal): losing the feed key revokes every agent alert feed, losing the ledger key breaks the payment
record's chain.

### C0. Checks (read-only)

**[server]**

```sh
git -C /opt/leeway/repo log -1 --oneline                        # what the site serves now (no sudo)
git -C /opt/leeway/repo status --short | head -3                # must print nothing
find /opt/leeway/repo ! -user "$(id -un)" -print -quit          # must print nothing (no root-owned files)
cat /etc/cron.d/leeway-site; tail -3 /opt/leeway/pull.log       # the gate from part 1, run as the deploy user
curl -s https://leeway.icu/api/health; echo                     # Leeway Ops if it runs ({"ok":true,...}); anything else = not running
sudo docker exec edge-caddy-1 caddy version                     # 2.8+ for log_skip (2.5-2.7: write skip_log instead)
sudo cp -p /opt/edge/sites/leeway.caddy /root/leeway.caddy.bak-crew-$(date +%F)   # -p: the copy keeps owner and mode
sudo stat -c '%n %U:%G %a' /opt/edge/sites/*.caddy                 # note owner and mode of every site file (C5 keeps them)
sudo cp /opt/leeway/Caddyfile /root/leeway-web.Caddyfile.bak-crew-$(date +%F)
sudo cp /opt/leeway/docker-compose.yml /root/leeway-web.compose.bak-crew-$(date +%F)
sudo grep -nE '^\s*log(\s|$|\{)' /opt/edge/sites/leeway.caddy || echo "no log directive in the leeway.icu site block"
```

The last line must print `no log directive in the leeway.icu site block`: the edge keeps no access log for leeway.icu
(the only one is the `leeway-web` container's, filtered in C6). If it finds one, stop and add the same `c` query filter
as in C6 to it first. If `find` prints a path, do not go on: the checkout needs the owner's repair
(`sudo chown -R hopdeploy:hopdeploy /opt/leeway/repo`, with the owner's explicit OK) before anything else.

**[laptop]**: note where `main` is now, for the rollback:

```sh
git fetch origin && git rev-parse origin/main | tee ~/leeway-main-before-crew.txt
```

### C1. Push the branch (not `main`), owner's go

**[laptop]**

```sh
git fetch origin
git merge-base --is-ancestor origin/main crew/launch-ready && echo "contains main" || echo "main moved: see 'If main moved' in C8 first"
git push origin crew/launch-ready
```

### C2. A temporary checkout, and the community dependencies

**[server]**, as the deploy user (git without `sudo`):

```sh
sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 755 /opt/leeway/crew-src
git clone -q --depth 1 --branch crew/launch-ready https://github.com/Leeway-mcp/Leeway-mcp.git /opt/leeway/crew-src
git -C /opt/leeway/crew-src log -1 --oneline                     # the head you pushed in C1
# viem for the API (signatures, balances); files owned by the deploy user, npm cache in the container's /tmp
sudo docker run --rm --user "$(id -u):$(id -g)" -e npm_config_cache=/tmp/npm -v /opt/leeway/crew-src/community:/c -w /c \
  "$NODE_IMAGE" npm ci --omit=dev --ignore-scripts --no-audit --no-fund
```

The container mounts the whole checkout read-only: Wallet Watch also loads `server/src/data.js`,
`server/src/onchain.js` and `extension/lib/poison.js`, which have no dependencies, so `community/node_modules` is the
only install.

### C3. Files and secrets

**[server]**

```sh
sudo install -d -m 755 /opt/leeway/crew
sudo cp /opt/leeway/crew-src/deploy/leeway-crew/docker-compose.yml /opt/leeway/crew/
sudo install -m 600 -o root -g root /opt/leeway/crew-src/deploy/leeway-crew/crew.env.example /opt/leeway/crew/crew.env
# drop the empty secret lines of the example; each value is appended once below
sudo sed -i -E '/^(CREW_BOT_TOKEN|CREW_PROXY_SECRET|CREW_OWNER_ID|CREW_ALERTS_FEED_KEY|CREW_LEDGER_KEY)=$/d' /opt/leeway/crew/crew.env

# the bot token at a hidden prompt: not echoed, not in the shell history, not in ps (printf is a shell builtin)
# (bot-only service running from 2a? copy its token instead of typing it: the sed line in 2a.7)
read -rsp 'CREW_BOT_TOKEN: ' T; echo; printf 'CREW_BOT_TOKEN=%s\n' "$T" | sudo tee -a /opt/leeway/crew/crew.env >/dev/null; unset T

# your numeric Telegram id (leave it empty now if you will use /myid after C4)
read -rp 'CREW_OWNER_ID (digits): ' ID
case "$ID" in ''|*[!0-9]*) echo "not set (digits only)";; *) printf 'CREW_OWNER_ID=%s\n' "$ID" | sudo tee -a /opt/leeway/crew/crew.env >/dev/null;; esac; unset ID

# three random values, made here and written straight into the file
printf 'CREW_PROXY_SECRET=%s\n'    "$(openssl rand -hex 24)" | sudo tee -a /opt/leeway/crew/crew.env >/dev/null
printf 'CREW_ALERTS_FEED_KEY=%s\n' "$(openssl rand -hex 32)" | sudo tee -a /opt/leeway/crew/crew.env >/dev/null
printf 'CREW_LEDGER_KEY=%s\n'      "$(openssl rand -hex 32)" | sudo tee -a /opt/leeway/crew/crew.env >/dev/null

# check names, never values: each secret exactly once and set
sudo awk -F= '/^CREW_[A-Z_]+=/{n[$1]++; s[$1]=(length($2)?"set":"EMPTY")} END{for(k in n) print k, s[k], n[k]"x"}' /opt/leeway/crew/crew.env | sort
sudo stat -c '%U %a' /opt/leeway/crew/crew.env                  # root 600

sudo install -d -o 1000 -g 1000 -m 700 /var/lib/leeway-crew
sudo install -d -o 1000 -g 1000 -m 755 /var/lib/leeway-crew-public /var/lib/leeway-crew-public/agent   # published profiles (public by design)
# TEMPORARY: run the service from the release checkout (C9 switches it back to /opt/leeway/repo)
sudo sed -i 's#- /opt/leeway/repo:/repo:ro#- /opt/leeway/crew-src:/repo:ro#' /opt/leeway/crew/docker-compose.yml
sudo grep -n ':/repo:ro' /opt/leeway/crew/docker-compose.yml    # - /opt/leeway/crew-src:/repo:ro
```

Optional, the same way: `CREW_WATCH_RPC_BASE` (a paid `https://` Base RPC that allows topic-only `eth_getLogs`; it
often holds an API key, so read it with `read -rsp`), `CREW_MEM_ALARM_MB` (default 400 of the 512 MB limit). Leave
`CREW_ALLOW_LOCALHOST` unset (tests only) and `CREW_PROFILES_DIR` as the compose file sets it.

**The token must be polled by this service only.** Telegram delivers updates to one `getUpdates` poller or to a
webhook, never both. Sending messages with the same token (for example the release announcer) is fine. Check, with the
token kept out of the command line (`curl -K -` reads the URL from stdin):

```sh
TOKEN=$(sudo sed -n 's/^CREW_BOT_TOKEN=//p' /opt/leeway/crew/crew.env)
tg() { printf 'url = "https://api.telegram.org/bot%s/%s"\n' "$TOKEN" "$1" | curl -s -K -; echo; }
tg getMe | head -c 200                          # "username":"LeewayProBot"
tg getWebhookInfo | head -c 300                 # "url":"" means no webhook; otherwise run: tg deleteWebhook
tg 'getUpdates?timeout=0&limit=1' | head -c 120 # {"ok":true,...}; error 409 Conflict = something else polls this token
unset TOKEN; unset -f tg
sudo docker ps --format '{{.Names}} {{.Image}}' | grep -iE 'bot|crew|telegram' || echo "no other bot container"
```

A 409 means another container, an old test run or a laptop polls the token: find it and stop it before C4. The
bot-only service of part 2a (`leeway-probot`) is such a poller: stop it right before C4
(`cd /opt/leeway/probot && sudo docker compose down`). A Crew Pass checkout that contains `community/probot/` (the branch
`feat/bot-polish`, or `main` once it is merged) serves the same public commands, `/start` keyboard included, so users see
no change; an older checkout answers `/start` with its `/help`.

### C4. Start

**[server]**

```sh
cd /opt/leeway/crew && sudo docker compose up -d && sudo docker compose logs --tail=30 crew
sudo docker exec leeway-crew wget -qO- http://127.0.0.1:8791/api/crew/health; echo   # {"ok":true,"version":"1.2.0","open":true,"alerts":true}
```

The log must show `bot @LeewayProBot polling` and `Wallet Watch started: base (curated scope), robinhood (full
scope)` (with `CREW_WATCH_RPC_BASE`: `base (full scope, custom RPC)`), one `[watch base] started at block ...` line per
chain, and after about 30 seconds a `re-check {...}` line. It must not say "X-Forwarded-For is believed only from
127.0.0.1" (that means `CREW_PROXY_SECRET` is empty). Without `CREW_OWNER_ID` it says profiles cannot be approved.
Outbound HTTPS is needed to `api.telegram.org`, `rpc.mainnet.chain.robinhood.com`, `base-rpc.publicnode.com` (or your
Base RPC), `api.gopluslabs.io`, `coins.llama.fi` and `api.coingecko.com`, plus `registry.npmjs.org`, `api.github.com` and
`raw.githubusercontent.com` for `/release` (the public commands).

### C5. Caddy: `/api/crew` on leeway.icu (same origin)

**[server]**: in `/opt/edge/sites/leeway.caddy` (`sudo nano`), add this handle **before** the catch-all proxy. If the
block is still a single `reverse_proxy leeway-web:8080`, wrap that line in `handle { }` so the handle below comes first.
If Leeway Ops runs, its `@opsapi` handle stays as it is (the matchers do not overlap).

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

	# Everything else: the static site container, as before.
	handle {
		reverse_proxy leeway-web:8080
	}
```

`log_skip` is required (privacy.html says Crew API requests are not written to access logs), and so is overwriting
`X-Forwarded-For`. Then put the secret in, validate, reload and check:

```sh
# put_secret ENV_FILE VAR SITE_FILE PLACEHOLDER: the secret never reaches a command line (ps, sudo's auth.log). A root
# shell reads it from the env file into its own environment, awk takes it from ENVIRON, and the site file is rewritten
# in place (cat > file: same inode, owner and mode), so a bind-mounted file stays current inside the container.
put_secret() {
  sudo ENVF="$1" VAR="$2" F="$3" PH="$4" sh -c '
    set -eu; umask 077
    S=$(sed -n "s/^$VAR=//p" "$ENVF"); [ -n "$S" ] || { echo "$VAR is empty in $ENVF" >&2; exit 1; }
    T=$(mktemp); trap "rm -f \"$T\"" EXIT
    S="$S" PH="$PH" awk "{ gsub(ENVIRON[\"PH\"], ENVIRON[\"S\"]); print }" "$F" > "$T"
    cat "$T" > "$F"'
}
put_secret /opt/leeway/crew/crew.env CREW_PROXY_SECRET /opt/edge/sites/leeway.caddy REPLACE_WITH_CREW_PROXY_SECRET
sudo grep -c REPLACE_WITH /opt/edge/sites/leeway.caddy          # must print 0
sudo stat -c '%n %U:%G %a' /opt/edge/sites/*.caddy               # leeway.caddy: the same owner and mode as before (C0)
# The file now holds a secret. Tighten it to 600 only when Caddy reads its config as root inside the container;
# otherwise keep the mode the sibling site files have (a mode Caddy cannot read breaks every site on the host).
[ "$(sudo docker exec edge-caddy-1 id -u)" = 0 ] && sudo chmod 600 /opt/edge/sites/leeway.caddy
# check from inside the container that Caddy sees the new file (a stale bind mount would still show the old one)
sudo docker exec edge-caddy-1 caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null | grep -c 'leeway-crew:8791'   # 1 or more
sudo docker exec edge-caddy-1 caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null | grep -c REPLACE_WITH         # 0
sudo docker exec edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo docker exec edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
curl -s https://leeway.icu/api/crew/health; echo                # {"ok":true,"version":"1.2.0","open":true,"alerts":true}
curl -sI https://leeway.icu/ | head -1                          # the site still answers 200
```

If `validate` fails, restore the copy from C0 (`sudo cp -p /root/leeway.caddy.bak-crew-<date> /opt/edge/sites/leeway.caddy`:
it writes into the existing file, so the inode stays, and `-p` puts the original owner and mode back) and validate
again before any reload.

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
sudo docker compose up -d --force-recreate web                  # log settings are read only at start
curl -sI 'https://leeway.icu/?c=test-code' | head -1            # 200
sudo docker compose exec web tail -n 1 /var/log/caddy/access.log   # the uri has no c=
```

### C6b. Agent profiles: serve the published files

The crew container writes approved profiles to `/var/lib/leeway-crew-public/agent/` (`<name>.json` and
`badge/<name>.svg`). They are served under `leeway.icu/agent/`, next to the page in git (`site/agent/index.html`), by a
**separate minimal container** (`agent-files`, `caddy:2.11-alpine`, read-only, user 65534, 32 MB) that mounts only that
directory read-only; the site container never mounts it. The public contract of these files (URLs, JSON shape,
headers, what a badge verifies) is `docs/specs/agent-profile-v1.md`: the profile page and Leeway Guard 0.4 both read
`/agent/<name>.json`.

**[server]**: compare the live files with the versioned ones, then copy over what is missing (do not retype it):

```sh
sudo diff -u /opt/leeway/docker-compose.yml /opt/leeway/crew-src/deploy/leeway-web/docker-compose.yml
sudo diff -u /opt/leeway/Caddyfile /opt/leeway/crew-src/deploy/leeway-web/Caddyfile
```

In `/opt/leeway/docker-compose.yml` copy the whole `agent-files` service from the versioned file. In
`/opt/leeway/Caddyfile`, before the final `handle { file_server }`, copy the two `/agent` blocks (keep the live file's
own differences, such as the stats password hash):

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
curl -sI https://leeway.icu/agent/badge/none-yet.svg | head -1  # 404 (nothing published yet), not the site's 200 page
curl -sI https://leeway.icu/agent/none-yet.json | head -1       # 404 as well
```

### C7. Check before the site moves

**[Telegram]**: `/help`, `/privacy` and `/myid` answer; `/alerts` answers (agent alerts on); `/queue` answers you as the
owner ("No agent profile waits for review"); `/crew` gives you (the owner) a join link (do not share it yet:
`crew/join.html` is not on the site until C8). From any other account `/crew` answers "coming soon" until C11.

### C8. Move `main` (owner's go)

**[laptop]**

```sh
git fetch origin
git checkout main && git merge --ff-only origin/main             # local main = remote main
git merge --ff-only origin/crew/launch-ready                      # exactly the commit CI and the review saw
node server/scripts/check-site-claims.mjs                        # must pass
git push origin main
```

Then CI runs on `main`; the gate (part 1) fast-forwards `/opt/leeway/repo` within 10 minutes of green CI. Watch it
**[server]**: `tail -f /opt/leeway/pull.log` until `deployed <sha>`, then `git -C /opt/leeway/repo log -1 --oneline`.

**If main moved** (`--ff-only` fails): do not force anything and do not merge on `main`. Bring the branch up to date,
re-run the suites, push the branch, and start C8 again:

```sh
git checkout crew/launch-ready && git pull --ff-only origin crew/launch-ready
git merge origin/main                                            # resolve conflicts if any
# run tests with HOME, USERPROFILE, TEMP/TMP/TMPDIR and LEEWAY_LEDGER/GRANTS/APPROVALS/SESSIONS pointed at a scratch folder
(cd community && npm ci && npm test && npm run test:crew && npm run test:crew-watch && npm run test:crew-m45 && npm run test:ops)
(cd server && npm ci && npm test) && node server/scripts/check-site-claims.mjs
git push origin crew/launch-ready
```

If that merge changed `community/`, update the service's checkout too **[server]** (no `sudo` for git):
`git -C /opt/leeway/crew-src pull -q --ff-only`, re-run the `npm ci` line of C2 if `community/package-lock.json`
changed, then `cd /opt/leeway/crew && sudo docker compose restart crew`.

### C9. Point the crew service at the main checkout

**[server]**, once `main` has been live for a day:

```sh
git -C /opt/leeway/repo log -1 --oneline                         # the C8 commit (or later) has arrived
sudo docker run --rm --user "$(id -u):$(id -g)" -e npm_config_cache=/tmp/npm -v /opt/leeway/repo/community:/c -w /c \
  "$NODE_IMAGE" npm ci --omit=dev --ignore-scripts --no-audit --no-fund
find /opt/leeway/repo ! -user "$(id -un)" -print -quit           # must print nothing
sudo sed -i 's#- /opt/leeway/crew-src:/repo:ro#- /opt/leeway/repo:/repo:ro#' /opt/leeway/crew/docker-compose.yml
sudo grep -n ':/repo:ro' /opt/leeway/crew/docker-compose.yml     # - /opt/leeway/repo:/repo:ro
cd /opt/leeway/crew && sudo docker compose up -d && sudo docker exec leeway-crew wget -qO- http://127.0.0.1:8791/api/crew/health; echo
```

`community/node_modules` is gitignored, so the auto-pull never touches it; it belongs to the deploy user, so it never
blocks a pull. Keep `/opt/leeway/crew-src` for a week (rollback), then `rm -rf /opt/leeway/crew-src` (no `sudo`
needed: it is the deploy user's). Re-run the `npm ci` line whenever `community/package-lock.json` changes; after any
change in `community/crew/` that reaches `main`: `cd /opt/leeway/crew && sudo docker compose restart crew`.

### C10. Verify after the deploy

**[server or laptop]**, after the gate has deployed the C8 commit:

```sh
curl -s https://leeway.icu/api/crew/health; echo                                    # {"ok":true,"version":"1.2.0","open":true,"alerts":true}
curl -s https://leeway.icu/crew.html | grep -o 'data-crew="launch-hero">[^<]*'       # data-crew="launch-hero">Beta · coming soon
curl -s https://leeway.icu/token.html | grep -o 'data-crew="launch-token">[^<]*'     # ...>Coming soon
curl -s https://leeway.icu/docs.html | grep -o 'data-crew="launch-docs">[^<]*' | sort -u   # ...>Coming soon
curl -sI https://leeway.icu/crew/join.html | head -1                                 # 200
curl -s https://leeway.icu/rewards.html | grep -c noindex                            # 1 or more (the short notice page)
curl -sI https://leeway.icu/agent/none-yet.json | head -1                            # 404
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d '{}' https://leeway.icu/api/crew/nonce   # 4xx: no Origin, refused
```

**[Telegram]** and a browser (the soft launch, with your own wallets):

- `/crew`, open the link: the page shows your own @username before you connect; connect a wallet and sign the one
  message: "Wallet linked" on the page and in Telegram; `/status` shows `pending` with the countdown (or `active` for a
  wallet that held the threshold for the whole window).
- `/watch <your wallet> base`: the reply says what Base covers. Optional: from a throwaway wallet approve 1 USDC on Base
  to any contract; an alert arrives within about a minute. Revoke it afterwards.
- `/threshold 5000`, `/watches` (the new level).
- Agent alerts: `/alerts` (as crew, or after `/alerts grant <your id> 1`) shows the two env lines; put them in a test
  leeway-mcp's environment, trigger an approval request, the message arrives in the bot chat; `/alerts revoke`.
- Agent profiles: **[laptop]** `npx leeway-mcp verified issue`; `/profile new <name> <Display Name>` with the statement;
  as the owner `/approve <name> <statement id>`; `https://leeway.icu/agent/<name>` shows VERIFIED and the badge loads;
  `/profile delete <name>`, then the page answers "No such profile".
- `/delete`, then `/delete confirm`.
- **[server]** `sudo docker compose -f /opt/leeway/docker-compose.yml exec web tail -n 20 /var/log/caddy/access.log | grep -c 'c='` prints 0.
- In the first days: `sudo docker stats --no-stream leeway-crew` (memory under the alarm), `/crewstats` (counts only).

### C11. The launch switch (owner's go), and the bot menu

**The bot menu and texts** (once, after C4; no BotFather chat needed; the crew service now sets the menu itself on every start, so the `setMyCommands` call below is only a fallback and the next restart replaces it). **[server]**:

```sh
TOKEN=$(sudo sed -n 's/^CREW_BOT_TOKEN=//p' /opt/leeway/crew/crew.env)
cat > /tmp/cmds.json <<'JSON'
{"commands":[{"command":"crew","description":"Crew Pass and your one-time join link"},{"command":"status","description":"your pass, countdown, linked wallets"},{"command":"watch","description":"watch a wallet: /watch 0x… [chain]"},{"command":"watches","description":"your watched wallets"},{"command":"unwatch","description":"stop watching: /unwatch <id>"},{"command":"threshold","description":"outflow alert level: /threshold [id] <usd>"},{"command":"alerts","description":"agent alerts from your leeway-mcp server"},{"command":"profile","description":"Guarded by Leeway agent profiles"},{"command":"wallets","description":"your linked wallets"},{"command":"unlink","description":"unlink a wallet: /unlink 0x…"},{"command":"keep","description":"keep a wallet another account asked to move: /keep 0x…"},{"command":"privacy","description":"what is stored and for how long"},{"command":"delete","description":"delete all your data now"},{"command":"help","description":"how Leeway Crew works"}]}
JSON
printf 'url = "https://api.telegram.org/bot%s/setMyCommands"\n' "$TOKEN" | curl -s -K - -H 'content-type: application/json' -d @/tmp/cmds.json; echo   # {"ok":true,"result":true}
# description and short description: the texts in docs/telegram/BOT.md ("Profile texts"), as {"description": "..."} and
# {"short_description": "..."}, posted the same way to setMyDescription and setMyShortDescription
rm /tmp/cmds.json; unset TOKEN
```

**The switch** (when the owner announces the launch, not before). **[laptop]**, on an up-to-date `main`:

```sh
git checkout main && git pull --ff-only origin main
# in community/crew/config.json set "launched": true, then rewrite the labels and check:
node server/scripts/crew-claims.mjs --apply-launch               # crew, token, index, rewards and docs pages: "live" labels
node server/scripts/check-site-claims.mjs                        # must pass
# also move the Crew Pass rows in docs/ROADMAP.md from "coming soon" to live in the same commit
git commit -am "Crew Pass: launched" && git push origin main     # the gate publishes it after green CI
```

The same commit opens the bot for everyone: the crew service reads `launched` from its checkout on every message and
every API call, through one reader for the bot, its front door and the API. **Only `launched` is read live.** Every other `config.json` value (threshold,
window, grace, tiers, chains, the bot username) is read when the service starts: after changing one, restart the
service (`cd /opt/leeway/crew && sudo docker compose restart crew`). `/crewstats` says the same.

When the switch goes back to `false`, join links that accounts without a membership already hold stop working (the
bot freezes them within a minute, and the API refuses them at the link step); the owner's own link and members keep
working.
After C9 the 10-minute auto-pull brings it; before C9 run **[server]** `git -C /opt/leeway/crew-src pull -q --ff-only`
(deploy user, no `sudo`; the switch commit must then be on the branch the checkout follows). check-site-claims refuses
a page whose labels do not match `launched`.

### Roll back

| What went wrong | Roll back | Effect |
|---|---|---|
| The launch was announced too early | **[laptop]** set `"launched": false`, `node server/scripts/crew-claims.mjs --apply-launch`, check, commit, push | labels and the bot say "coming soon" again for new accounts; members keep access; the service keeps running |
| The site misbehaves after C8 | the site rollback below | the old pages return after green CI; the service keeps running from `/opt/leeway/crew-src` (before C9) |
| The service misbehaves | **[server]** `cd /opt/leeway/crew && sudo docker compose stop crew` (`start` to resume); to bring the bot-only service back with its buy feed, the rollback in 2a.7 (copies `buys.json` and `buys-media.json` back first) | the bot stops answering, the join page shows an error, Wallet Watch and alerts pause; data is kept |
| `/api/crew` must close | **[server]** `sudo cp -p /root/leeway.caddy.bak-crew-<date> /opt/edge/sites/leeway.caddy` (same inode, original owner and mode), validate, reload | `/api/crew` answers with the site again; other projects untouched |
| The static site container | **[server]** restore `/root/leeway-web.Caddyfile.bak-crew-<date>` and `/root/leeway-web.compose.bak-crew-<date>`, validate, `sudo docker compose up -d --remove-orphans --force-recreate web` | the `/agent` routes and the `c` log filter are gone |
| Everything | "Remove" below | |

Paid agent alerts (the Radar relay) when rolling back (red team AP-11):

- **Paid periods are absolute end times.** An outage of `leeway-crew` (a stopped service, a rollback to the bot-only
  service) does not pause them. After a long outage, give the affected users the lost days with
  `/alerts grant <telegram id> <days>` (the payment ledger lists who had a running period).
- **Removing `CREW_ALERTS_FEED_KEY` also turns off `/alerts verify` and `/alerts pay`** (the paid relay hangs on it).
  Users with an open payment code cannot verify a burn until the key is back: put the same key back within the codes'
  claim window (7 days after they expire), or check those burns by hand later ("A burn that was not accepted" in
  docs/RADAR_BOT.md) and grant the days.
- **Never roll the service back below `f289f89`** (quoted payment codes) while codes are open: older code reads the
  price from today's `plans.json`, and while the switch is off it refuses the codes outright. If you must, note the open
  codes first (the `alert_pay_codes` table) and settle them by hand afterwards.
- **Backups hold deleted members' data.** A backup taken before a `/delete` still holds that member; keep backups in
  `/var/backups/leeway-crew` only (never `/root` or a laptop) and delete them after 7 days ("Crew backup and restore").

**Site rollback** **[laptop]**: one new commit on top of `main` whose tree is the tree `main` had before C8. It is a
fast-forward (no force-push), the gate takes it after green CI, and nothing in your working copy is touched (no
checkout, no `git clean`):

```sh
OLD=$(cat ~/leeway-main-before-crew.txt)
git fetch origin
NEW=$(git commit-tree "$OLD^{tree}" -p origin/main -m "Roll back the Crew Pass site release (tree of $OLD)")
git show --stat "$NEW" | head -20                                # review what changes back
git push origin "$NEW:refs/heads/main"
```

If other commits landed on `main` after C8 and must stay, revert only the Crew Pass range instead
(`git revert --no-edit <first>^..<last>` on a clean checkout of `main`). In an emergency, after CI is green on the
rollback commit, the deploy user can skip the 10-minute wait **[server]**:
`git -C /opt/leeway/repo fetch -q origin main && git -C /opt/leeway/repo merge -q --ff-only FETCH_HEAD` (no `sudo`).
After C9 the crew service runs from `/opt/leeway/repo`, so before a site rollback point it back at the release checkout:
`sudo sed -i 's#- /opt/leeway/repo:/repo:ro#- /opt/leeway/crew-src:/repo:ro#' /opt/leeway/crew/docker-compose.yml`, then
`cd /opt/leeway/crew && sudo docker compose up -d` (that is why C9 keeps the checkout for a week).

### Crew alarms

The service sends these to `CREW_OWNER_ID` (or `CREW_OPS_CHAT_ID`), counts only, never an address or a Telegram id:

- **Memory** above `CREW_MEM_ALARM_MB` (default 400 of the 512 MB limit): check `/crewstats` and `sudo docker stats
  --no-stream leeway-crew`. A restart is safe: `cd /opt/leeway/crew && sudo docker compose restart crew`.
- **Holding cache**: a linked wallet with more than 20,000 Transfer logs in the holding window, or more than 500,000
  cached logs. Someone is sending token dust to members' wallets; checks stay correct (the cache holds only members'
  wallets, is pruned to the window plus an hour, and zero-value transfers are dropped). Watch memory and disk
  (`sudo du -sh /var/lib/leeway-crew`).
- **Holding check, busy wallets**: a linked wallet needed more than 200 log requests in one check (transfer spam,
  often zero-value transfers that a node still counts toward its result cap). That member's pass stays as it was
  (`/status` says so); each check continues from the last block it saved, and other members are not slowed down.
  `/crewstats` shows the count. If it does not clear within a few hours, the RPC's log limits are too tight for the
  spam: a paid Robinhood Chain RPC (`CREW_RPC_URL`) helps.
- **Holding check, logs that do not add up**: a wallet's Transfer logs did not match its balance (`balanceOf`). One
  node of a load-balanced RPC is usually behind the others. That wallet's cache is dropped and read again from scratch;
  the pass did not change, and it turns active only after two consistent reads 15 minutes apart. If it repeats, point
  `CREW_RPC_URL` at an RPC that serves logs and state from the same node.
- **Re-check running over 20 minutes**: one message when a run passes 20 minutes, one when it ends. A slow RPC or
  many busy wallets; the bot keeps answering meanwhile (chain reads never hold up other users).
- **Re-checks failing for more than an hour** (the Robinhood Chain RPC is down or rate-limits the server): passes stay
  as they were, but grace periods still end on time. Retries run every 10 minutes; a second message says when they
  work again. Check `sudo docker compose logs --tail=50 crew` and, if needed, set `CREW_RPC_URL` to another Robinhood
  Chain RPC in `crew.env` (then `sudo docker compose up -d`).
- **VACUUM failed** (after `/delete` or the daily one): deleted rows are already zeroed (`secure_delete`); free pages
  stay until a VACUUM works. Usually the disk is too full (`SQLITE_TMPDIR` is `/data`). Free space, then run it by
  hand: `sudo docker exec leeway-crew node -e "const {DatabaseSync}=require('node:sqlite');const d=new
  DatabaseSync('/data/crew.db');d.exec('VACUUM');d.exec('PRAGMA wal_checkpoint(TRUNCATE)');console.log('ok')"`.
- **Paid agent alerts, plans.json missing or broken** (at start or later): sales are closed until the file is fixed;
  codes already issued keep their own quote and stay claimable. The service itself keeps running. Fix the file on the
  checkout the service reads (git, as the deploy user), nothing else.
- **Paid agent alerts, used-tx lines without a valid MAC**: lines in `alerts-billing/used-txs.jsonl` that were not
  written with `CREW_LEDGER_KEY`. They still block their transaction, but never become a paid period. Unexpected lines
  mean someone wrote to `/var/lib/leeway-crew`: check the host, then run the reconcile script (below).
- **Paid agent alerts, a repaired period** (after a crash between "transaction used" and "ledger written"): the
  service read the burn again on chain and it matched; one message per repair. A record that did not match is refused
  and reported instead.
- **Paid agent alerts are off** (the payment ledger failed verification at start): Crew Pass and the rest run on; the
  paid relay waits for a restore ("Crew backup and restore" below).
- Wallet Watch chain failures (15 minutes) and long outages: see `community/crew/WATCH.md`. After an outage longer
  than 6 hours the members are told, and the skipped blocks are read again in the background (alerts marked late).

### Crew backup and restore (the agent alerts payment record)

`/var/lib/leeway-crew` holds `crew.db` (SQLite in WAL mode: members, payment codes with their quotes) and
`alerts-billing/` (`subscriptions.jsonl`, the hash-chained payment ledger, and `used-txs.jsonl`). They belong
together: a copy of one without the other, or a `tar` of a live database, can lose or double paid periods
(red team AP-3).

**Backup** **[server]**, a few seconds of downtime (Telegram keeps the updates meanwhile):

```sh
sudo install -d -m 700 -o root -g root /var/backups/leeway-crew
cd /opt/leeway/crew && sudo docker compose stop crew              # crew.db, its -wal and the ledger stand still
sudo tar czf /var/backups/leeway-crew/crew-$(date +%F-%H%M).tgz -C /var/lib leeway-crew
cd /opt/leeway/crew && sudo docker compose start crew
sudo chmod 600 /var/backups/leeway-crew/*.tgz
sudo find /var/backups/leeway-crew -name 'crew-*.tgz' -mtime +7 -delete   # deleted members are gone from backups within 7 days
```

Without the downtime: `sudo docker exec leeway-crew node -e "const {DatabaseSync}=require('node:sqlite');new
DatabaseSync('/data/crew.db').exec(\"VACUUM INTO '/data/crew-backup.db'\")"`, then copy `/var/lib/leeway-crew/crew-backup.db`
and `alerts-billing/` into the backup together and delete `crew-backup.db` from the data directory. Never `tar` the
live directory.

**Restore** **[server]**: never extract over the damaged directory (newer ledger lines would be overwritten, and a stale
`-wal`/`-shm` would be replayed into the restored `crew.db`):

```sh
cd /opt/leeway/crew && sudo docker compose stop crew
sudo mv /var/lib/leeway-crew /var/lib/leeway-crew.damaged-$(date +%F)          # keep it: it may hold newer payments
sudo tar xzf /var/backups/leeway-crew/crew-<date>.tgz -C /var/lib
sudo rm -f /var/lib/leeway-crew/crew.db-wal /var/lib/leeway-crew/crew.db-shm   # only for a VACUUM INTO copy (no -wal of its own)
# what the restored record lacks: payments made after the backup, read-only; CREW_LEDGER_KEY comes from crew.env
sudo docker run --rm --env-file /opt/leeway/crew/crew.env -v /opt/leeway/repo:/repo:ro -w /repo/community \
  -v /var/lib/leeway-crew:/v/now:ro -v /var/lib/leeway-crew.damaged-<date>:/v/old:ro \
  "$NODE_IMAGE" node crew/scripts/reconcile-payments.mjs /v/now --other /v/old --chain
cd /opt/leeway/crew && sudo docker compose start crew
```

For every payment the script lists as made after the backup and matching on chain, give the days back with
`/alerts grant <telegram id> <days>` (the line prints the command). Lines marked "NO VALID MAC" are never credited.
The output holds Telegram ids: do not paste it anywhere. Delete `/var/lib/leeway-crew.damaged-<date>` once every
payment is settled (it holds deleted members' data too).

### Remove

**[server]**

```sh
cd /opt/leeway/crew && sudo docker compose down
sudo cp -p /root/leeway.caddy.bak-crew-<date> /opt/edge/sites/leeway.caddy  # or take the @crewapi handle out by hand
sudo docker exec edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo docker exec edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
sudo rm -rf /var/lib/leeway-crew /var/lib/leeway-crew-public /opt/leeway/crew
# and take the agent-files service and the two /agent blocks out of /opt/leeway (C6b), then:
cd /opt/leeway && sudo docker compose up -d --remove-orphans --force-recreate web
```

Without `/api/crew` the join page cannot link a wallet (it shows an error) and the bot is gone; nothing else on the
site calls the API. Removing `/var/lib/leeway-crew` also deletes the agent alerts payment record: export it first if a
paid period may still be running.

## 3. Leeway Ops (wave 2) reference

Leeway Ops is the self-hosted backend for the site's cookie consent, opt-in first-party analytics and feedback tickets,
plus the owner dashboard at `ops.leeway.icu`. Its site parts ship with `crew/launch-ready` (C8). The Ops service itself
is separate from Crew Pass: the crew service only shares code from `community/ops/lib/` (IP truncation, rate limits,
the trusted-proxy rule), not the running Ops service. These steps were written for the wave 2 branch; today they run
from a checkout of `crew/launch-ready`, and git on the server always runs as the deploy user, without `sudo`.

### Why this order

`/opt/leeway/repo` follows `main` (part 1) and the site is served straight from it. Once `main` contains wave 2 (C8),
the banner, analytics and the ticket form are on the site. Without the Ops service they degrade quietly (analytics
send nothing, the form offers email), so Ops may also come later. To have them working from the first minute: run Leeway
Ops from a separate checkout of the branch and open `/api` on leeway.icu before C8. The current site never calls `/api`,
so opening it early breaks nothing.

### 0. Checks before you start (read-only)

```sh
dig +short ops.leeway.icu                         # must print the VPS address; add an A record "ops" first if not
docker exec edge-caddy-1 caddy version            # v2.8 or newer: use log_skip as written; v2.5-2.7: write skip_log instead
sudo cat /opt/edge/sites/leeway.caddy             # the current leeway.icu site block (compare with step 7)
sudo cp -p /opt/edge/sites/leeway.caddy /root/leeway.caddy.bak-$(date +%F)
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

### 1. Push the branch (not `main`)

The branch is `crew/launch-ready`, pushed in C1 (owner's go). Nothing else to push for Ops.

### 2. A separate checkout for Leeway Ops (temporary)

**[server]**, as the deploy user (git without `sudo`):

```sh
sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 755 /opt/leeway/ops-src
git clone -q --depth 1 --branch crew/launch-ready https://github.com/Leeway-mcp/Leeway-mcp.git /opt/leeway/ops-src
```

### 3. Secrets: password, authenticator, proxy secret

```sh
cd /opt/leeway/ops-src/community
sudo docker run --rm -it -v "$PWD":/c:ro -w /c "$NODE_IMAGE" node ops/scripts/hash-password.mjs   # -> OPS_ADMIN_HASH=...
sudo docker run --rm -v "$PWD":/c:ro -w /c "$NODE_IMAGE" node ops/scripts/setup-totp.mjs          # -> OPS_TOTP_SECRET=... and an otpauth:// URI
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

### 4. Files and compose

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
  sudo docker run --rm --env-file /opt/leeway/ops/ops.env -v /opt/leeway/ops-src/community:/c:ro -w /c "$NODE_IMAGE" \
    node ops/scripts/setup-totp.mjs --check <code from the app>          # -> Code OK.
  ```

### 5. Offline IP data and start

```sh
cd /opt/leeway/ops && sudo docker compose run --rm ops node ops/scripts/refresh-geo.mjs   # ~12 MB download, ~15 s
sudo docker compose up -d && sudo docker compose logs --tail=20 ops
sudo docker exec leeway-ops wget -qO- http://127.0.0.1:8790/api/health                    # {"ok":true,"version":"1.0.0"}
```

The log must not say "X-Forwarded-For is believed only from 127.0.0.1": that means `OPS_PROXY_SECRET` is empty.

### 6. Caddy: the dashboard at ops.leeway.icu

```sh
# a new site file: the same owner and mode as the sibling site files (see C5 for why; 600 only if Caddy runs as root)
M=$(sudo stat -c '%a' /opt/edge/sites/leeway.caddy); O=$(sudo stat -c '%u:%g' /opt/edge/sites/leeway.caddy)
sudo install -m "$M" -o "${O%:*}" -g "${O#*:}" /opt/leeway/ops-src/deploy/leeway-ops/ops.caddy /opt/edge/sites/leeway-ops.caddy; unset M O
put_secret /opt/leeway/ops/ops.env OPS_PROXY_SECRET /opt/edge/sites/leeway-ops.caddy REPLACE_WITH_OPS_PROXY_SECRET   # the function from C5
sudo grep -c REPLACE_WITH /opt/edge/sites/leeway-ops.caddy            # must print 0
sudo docker exec edge-caddy-1 caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null | grep -c 'leeway-ops:8790'   # seen inside the container
docker exec edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker exec edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
```

Open https://ops.leeway.icu/ops/, sign in (password and code), open **Audit log**: the `login.ok` row must show **your
own network** (for example `203.0.113.0/24`), not a `172.x` docker address. A `172.x` network means the secret in the
Caddy file and in `ops.env` differ.

### 7. Caddy: `/api` on leeway.icu (same origin)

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
put_secret /opt/leeway/ops/ops.env OPS_PROXY_SECRET /opt/edge/sites/leeway.caddy REPLACE_WITH_OPS_PROXY_SECRET   # the function from C5
sudo grep -c REPLACE_WITH /opt/edge/sites/leeway.caddy          # must print 0
[ "$(sudo docker exec edge-caddy-1 id -u)" = 0 ] && sudo chmod 600 /opt/edge/sites/leeway.caddy   # else keep the siblings' mode
sudo docker exec edge-caddy-1 caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null | grep -c REPLACE_WITH   # 0, seen inside the container
docker exec edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker exec edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
curl -s https://leeway.icu/api/health          # {"ok":true,"version":"1.0.0"}
curl -sI https://leeway.icu/ | head -1         # the site still answers 200
```

### 8. `main`

`main` moves once, for Ops and Crew Pass together: C8 in part 2. The gate deploys it after green CI.

### 9. Point Leeway Ops back at the main checkout

**[server]**, once `main` has been live for a day (Ops uses Node built-ins only, so no `npm ci` is needed for it):

```sh
sudo sed -i 's#- /opt/leeway/ops-src:/repo:ro#- /opt/leeway/repo:/repo:ro#' /opt/leeway/ops/docker-compose.yml
sudo grep -n ':/repo:ro' /opt/leeway/ops/docker-compose.yml     # - /opt/leeway/repo:/repo:ro
cd /opt/leeway/ops && sudo docker compose up -d && sudo docker exec leeway-ops wget -qO- http://127.0.0.1:8790/api/health
rm -rf /opt/leeway/ops-src                                       # a week later; it is the deploy user's, no sudo
```

After any later change in `community/ops/` (the cron pulls it): `cd /opt/leeway/ops && sudo docker compose restart ops`.

### 10. Live check

- leeway.icu in a private window: the banner shows; before **Accept analytics** the browser's network panel has no
  request to `/api/t/event`; after it, one request per page (204), and the dashboard's Live tile goes up.
- Footer → Feedback → send a test ticket: it shows up under Tickets with your network; delete it there (**Delete
  ticket**).
- A browser with Global Privacy Control or Do Not Track: no banner, no events.

### 11. Scheduled jobs

`/etc/cron.d/leeway-ops`:

```
# Tor exit list daily, DB-IP monthly (the script always fetches all; DB-IP is cached by month on their side)
17 4 * * *  root  cd /opt/leeway/ops && docker compose run --rm ops node ops/scripts/refresh-geo.mjs >> /var/log/leeway-ops-geo.log 2>&1 && docker kill -s HUP leeway-ops
# Backup without full IPs: /var/backups/leeway-ops/leeway-ops-<weekday>.db, 7 files, each overwritten a week later
30 4 * * *  root  docker exec leeway-ops node ops/scripts/backup.mjs /backups >> /var/log/leeway-ops-backup.log 2>&1
```

No `sqlite3` on the host is needed for anything: the backup runs inside the container.

### Locked out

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

### Rotate the password or TOTP secret

Generate the new value (step 3), edit `/opt/leeway/ops/ops.env`, then `cd /opt/leeway/ops && sudo docker compose up -d`
(a restart is not enough: `up -d` recreates the container with the new environment). Sign out everywhere afterwards.
For a new proxy secret, change it in `ops.env` and in both edge site files at the same time, validate, reload the edge,
then `docker compose up -d`.

### Backup and restore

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

### SQL from the container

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

### The shared edge network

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

### Remove

```sh
cd /opt/leeway/ops && sudo docker compose down
sudo rm /opt/edge/sites/leeway-ops.caddy
# take the @opsapi handle out of /opt/edge/sites/leeway.caddy (or restore the copy from step 0), then:
docker exec edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker exec edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
sudo rm -rf /var/lib/leeway-ops /var/backups/leeway-ops /etc/cron.d/leeway-ops
```

If the site already runs wave 2, it degrades quietly without `/api`: analytics send nothing and the form offers email.
