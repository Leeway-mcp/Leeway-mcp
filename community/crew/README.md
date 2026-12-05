# Leeway Crew Pass (M1: crew core)

> **Hold $LEEWAY, join the crew. The crew gets the full shield.**

Crew Pass extends Leeway's protection from AI agents to the people around them. A holder links a wallet with one
free sign-in message (no transaction, no gas); while the linked wallets together hold at least the threshold,
measured as the **lowest combined balance over the last 72 hours**, the member is crew and gets the crew allowance of
hosted perks, starting with Wallet Watch (M2). Nothing is locked, staked or sent anywhere, and nothing is paid out.

- Design: [docs/design/crew-pass.md](../../docs/design/crew-pass.md). Bot identity: [docs/telegram/BOT.md](../../docs/telegram/BOT.md) (`@LeewayProBot`).
- Pages: [leeway.icu/crew.html](https://leeway.icu/crew.html) (landing) and `leeway.icu/crew/join.html` (wallet link). API: `leeway.icu/api/crew`.
- Owner decisions (4 December 2026): threshold **500,000 $LEEWAY**, window 72 h, grace 48 h, free tier 1 wallet on 1
  chain, crew up to 10 wallets on Base and Robinhood Chain, API on the main site (no subdomain), the new bot
  `@LeewayProBot`. **No crew chat and no polls** (parked in the design backlog).

```
community/crew/
  config.json          owner values (threshold, window, grace, tiers, bot username, exclusions)
  server.mjs           HTTP API on 127.0.0.1 + the bot + the hourly re-check, in one process (node crew/server.mjs)
  bot.mjs              @LeewayProBot commands (started by server.mjs when CREW_BOT_TOKEN is set)
  lib/config.mjs       config validation, chains, exclusions (fail closed)
  lib/link.mjs         join codes, the EIP-4361 message, nonces, EOA + ERC-1271 signature checks
  lib/holding.mjs      window minimum from $LEEWAY Transfer logs (rewards indexer cache) + balanceOf
  lib/recheck.mjs      pass states and transitions, Telegram notices, the hourly re-check
  lib/store.mjs        SQLite (node:sqlite, secure_delete): members, wallets, codes, nonces, watches, alerts, audit
  lib/net.mjs          IP truncation, rate limiters, trusted-proxy rule (same rules as Leeway Ops)
  test/                offline tests (fake Telegram, fake JSON-RPC, fixture Transfer logs) + a headless join-page test
  data/                gitignored: crew.db and the Transfer-log cache
site/crew.html, site/crew.css, site/crew/join.html, site/crew/join.js     the pages
deploy/leeway-crew/                                                        compose file and env example
server/scripts/crew-claims.mjs                                             site-claims check for the crew pages
```

Tests: `cd community && npm ci && npm run test:crew` (offline). Browser test of the join page with a mocked
EIP-6963 wallet: `node crew/test/join-browser.test.mjs <dir with node_modules/puppeteer-core> [chrome]` (skips when
puppeteer-core or Chrome is missing). The site check: `node server/test/crew-claims.js` (part of `server` `npm test`).

---

## Owner values (`config.json`)

| Key | Value | Meaning |
|---|---|---|
| `thresholdTokens` | `"500000"` | Whole $LEEWAY the linked wallets must hold together (window minimum). `null` = Crew Pass not open: no join links, the API answers 503, the re-check does nothing |
| `windowHours` | `72` | Holding window |
| `graceHours` | `48` | Perks stay on this long after a re-check finds the minimum below the threshold. **Must be shorter than the window** (validated): see "Why one bag can never back two passes" |
| `freeTier` | `{ wallets: 1, chains: 1 }` | Wallet Watch for everyone |
| `crewTier` | `{ wallets: 10 }` | Wallet Watch for crew, on every launch chain |
| `launchChains` | `["base", "robinhood"]` | Wallet Watch chains |
| `botUsername` | `"LeewayProBot"` | `CREW_BOT_USERNAME`. The site shows `@LeewayProBot` because this is set; `null` makes it say "announced at launch" |
| `exclusionsFile` | `../supply/excluded.json` | Published supply exclusions; a malformed file stops linking and re-checks (fail closed) until fixed |
| `excludedAddresses` | dEaD, Pons pool | Never eligible (zero, dEaD and the token are always excluded) |
| `linkedWalletsMax`, `codeTtlMinutes`, `nonceTtlMinutes`, `maxCodesPerHour`, `maxNoncesPerCode`, `confirmations`, `maxHeadLagSeconds`, `watchDefaults.largeOutflowUsd` | 10, 10, 10, 5, 5, 20, 600, 1000 | Limits and defaults |

Changing a value that the page shows (threshold, window, grace, tiers, bot) means changing `site/crew.html` in the
same commit: `server/scripts/check-site-claims.mjs` (CI) fails otherwise. The site never shows a USD figure.

## How it works

### Linking a wallet

1. `/crew` in `@LeewayProBot` → a **join code**: 24 random URL-safe characters, single use, valid 10 minutes, bound to
   that Telegram account, stored only as a SHA-256 hash; a newer code replaces the older one; at most 5 per hour.
2. `leeway.icu/crew/join.html?c=CODE` discovers browser wallets (EIP-6963, `window.ethereum` as fallback), asks for
   the account (`eth_requestAccounts`), fetches the message from `POST /api/crew/nonce`, shows it, and asks for
   `personal_sign`. Those are the only wallet requests it ever makes. The code is removed from the address bar, the
   page sends no referrer, loads no external script and carries its own Content-Security-Policy.
3. The message is EIP-4361 (Sign-In with Ethereum):

   ```
   leeway.icu wants you to sign in with your Ethereum account:
   0xYourWallet

   This links this wallet to Telegram account 123456789 for Leeway Crew Pass. It is not a transaction and cannot move funds.

   URI: https://leeway.icu/crew
   Version: 1
   Chain ID: 4663
   Nonce: <32 alphanumeric characters, single use>
   Issued At: <time>
   Expiration Time: <time + 10 minutes>
   ```

   Implementation note: the design draft's first line ("wants you to link your wallet to Leeway Crew:") and its
   two-line statement are not valid EIP-4361 (the header is fixed by the standard and the statement is one line).
   The standard header makes wallets show a sign-in request and lets them warn when the page is not on leeway.icu.
4. `POST /api/crew/link` checks, in order: the code (unused); the message's domain (`leeway.icu`), URI, version, chain
   (4663) and address; the nonce (exists, issued for **this** code, unused, unexpired); that the message equals,
   byte for byte, the one the server would build (so the Telegram account, the times and every line are bound); the
   exclusions; then the nonce is spent and the signature checked: EOA by local recovery (`recoverMessageAddress`), a
   contract wallet by a read-only `isValidSignature(hashMessage(message), signature)` `eth_call` on Robinhood Chain
   that must return `0x1626ba7e` (ERC-1271). Pools and exchanges cannot sign, so they cannot be linked.
5. One wallet backs one member. Linking a wallet that backs another member (with a fresh signature) moves it; the
   other member is told and loses it at once.

### Holding: the window minimum

`lib/holding.mjs` reads public chain data only. The rewards indexer (`community/rewards/indexer.mjs`) keeps every
$LEEWAY Transfer up to `head - confirmations` in `data/cache/` (a restart fetches only new blocks); the last
unconfirmed blocks are fetched live and never cached. For a member's wallets: the combined `balanceOf` at the head
block, then the window's transfers walked backwards give every combined balance in the window; the lowest is the
window minimum. Transfers are netted per transaction (a router taking and giving back tokens in one transaction is
not a dip), and moves between the member's own wallets change nothing. A chain head older than 10 minutes fails the
read. Excluded wallets count as zero.

### Pass states

| State | Meaning |
|---|---|
| `none` | no linked wallet |
| `pending` | linked, but the wallets have not held the threshold for the whole window; `/status` and the join page show the countdown to active |
| `active` | window minimum ≥ threshold: crew perks on |
| `grace` | an hourly re-check found the window minimum below the threshold: perks stay on until the grace ends |
| `paused` | grace ran out, or a wallet the pass needed was removed: perks off, watches beyond the free tier paused (not deleted). Resumes by itself when the window minimum is back at the threshold |

The only way into `active`, from any state, is window minimum ≥ threshold. The re-check runs hourly in the service
(and on `/status` when the last check is older than 10 minutes, at most every 5 minutes per user). Telegram notices
on activated, grace, paused, resumed and ended; each change is in the audit table. A failed chain read or a
malformed exclusions file changes nothing (fail closed).

### Why one bag can never back two passes

- Moving the **tokens** to another member's wallet: that member needs the full 72 hours with them; the member they
  left goes to grace (48 h) and pauses before that. A dip stays in the window for the whole window and grace is
  shorter, so a pass that dipped always pauses: grace cannot be cleared early by topping up.
- Moving the **wallet** (fresh signature) or `/unlink`: the account it leaves loses it at once, with no grace;
  otherwise one wallet moved back and forth would keep two accounts in grace for ever.
  The removal is recorded on that member in the same transaction as the move, so a restart before the next
  evaluation cannot turn it into a grace period. Evaluations of one member never overlap (the hourly job, `/status`
  and the API are serialized per member), so a change is applied and announced once.
- The tests simulate both for a week, hour by hour, including shuttling the bag every 24 hours.

## HTTP API (`leeway.icu/api/crew`)

| Endpoint | Body / query | Answer |
|---|---|---|
| `POST /api/crew/nonce` | `{code, address?}` | `{ok, domain, uri, version, chainId, nonce, statement, issuedAt, expirationTime, address, message?}` (`message` when `address` is given) |
| `POST /api/crew/link` | `{code, address, message, signature}` | `{ok, wallet (masked), kind: eoa\|erc1271, already, pass, wallets}`; the bot confirms in Telegram |
| `GET /api/crew/status?code=` | | `{ok, linked, wallets (masked), pass}`; a code works while unexpired and 30 minutes after use |
| `GET /api/crew/health` | | `{ok, version, open}` |

`pass` = `{open, state, crew, countdownMs, activeAt, graceEnds, threshold, windowHours, graceHours, current, windowMin, checkedAt}`.
Errors: `{error: <code>, message: <for people>}` with 400/401/403/404/409/410/413/415/429/503 (`closed`,
`code_used`, `code_expired`, `code_replaced`, `nonce_used`, `nonce_expired`, `nonce_other_account`, `wrong_domain`,
`wrong_chain`, `wrong_address`, `message_mismatch`, `bad_signature`, `excluded`, `limit`, `chain_unavailable`, …).
No answer ever contains a Telegram id or a full wallet address.

CORS: only `https://leeway.icu` (localhost only with `CREW_ALLOW_LOCALHOST=1`, tests). POSTs must carry an allowed
`Origin`. JSON only (`application/json` or `text/plain`), 16 KB at most, unknown fields refused. Rate limits per
network (IPv4 /24, IPv6 /40) and global, per minute: nonce 20 / 600, link 10 / 300, status 30 / 1200; 429 answers say
`scope: network|global` with `Retry-After`. `X-Forwarded-For` (its last entry) is believed only from a trusted proxy:
with `CREW_TRUST_PROXY=1` and the `X-Leeway-Proxy` header carrying `CREW_PROXY_SECRET` (optionally also
`CREW_TRUSTED_PROXIES`), exactly like Leeway Ops.

## Bot (`@LeewayProBot`)

The menu: `/crew` (explanation, the anti-phishing line in bold and the one-time join link), `/status` (state,
countdown, masked wallets, watch allowance), `/watch 0x… [chain]`, `/watches`, `/unwatch <id>`, `/wallets`,
`/unlink 0x…`, `/privacy`, `/delete` (then `/delete confirm` within 5 minutes), `/help` (`/start` too). Owner:
`/crewstats` (counts only, `CREW_OWNER_ID`). Private chats only, 8 commands a minute per user. `/watch` without a
chain uses every launch chain for crew; free members pick their one chain. Alert delivery is M2; the bot says so.

Anti-phishing, in `/crew`, `/help` and on both pages: **"Leeway never asks you to send tokens, approve tokens or sign
a transaction to join. Only one sign-in message."**

## Wallet Watch interface for M2 (`lib/store.mjs`)

```js
import { openStore } from '../crew/lib/store.mjs';
import { loadCrewConfig } from '../crew/lib/config.mjs';
const store = openStore('/data/crew.db', { cfg: loadCrewConfig() }); // the same file the Crew service uses (WAL)
```

| Function | Contract |
|---|---|
| `listActiveWatches(chainKey)` | → `[{ watchId, memberId, chatId, address, chain, rules: { largeOutflowUsd } }]` for `'base'` or `'robinhood'` (unknown or non-launch chain → `[]`). Only watches within each member's allowance: crew (pass `active` or `grace`, threshold set) up to `crewTier.wallets` distinct wallets on every launch chain; everyone else `freeTier.wallets` wallet on `freeTier.chains` chain. The allowance is filled oldest watch first; watches beyond it (a paused pass) are left out, **not deleted**, and come back when the pass is active again. `watchId` is an integer, `memberId` an opaque string, `chatId` a number, `address` lowercase |
| `addWatch(memberId, address, chain, rules?)` | → `{ watchId, address, chain, rules }`. `rules` = `{ largeOutflowUsd }` (default from config, 1000). Throws `CrewError` with `.code`: `ADDRESS`, `CHAIN`, `DUPLICATE`, `LIMIT` (clear message naming the free and crew allowances), `RULES`, `NOT_FOUND` |
| `removeWatch(memberId, watchId)` | → `true`; `CrewError NOT_FOUND` unless the watch belongs to the member. Its alerts go with it |
| `recordAlert({ watchId, kind, chain, txHash, logIndex, summary })` | → `true` when stored, `false` when a duplicate (unique on watchId + txHash + logIndex + kind; `logIndex` null is stored as -1) **or the watch no longer exists**: send only on `true`. `kind`: 1-40 chars `a-z0-9_.-`. Alert text is kept at most 7 days |
| `memberChat(memberId)` | → the Telegram chat id (number) or `null` |

Run Wallet Watch inside the Crew process and pass it the same `store` object when you can: `/delete` ends with a `VACUUM`, which another connection holding a read transaction would block (the rows are still zeroed by `secure_delete`, but stale copies could stay in page gaps until the daily `VACUUM`).

Also available: `listWatches(memberId)` (each with `active`), `allowanceOf(member)`, `isCrew(member)`, `stats()`.
Token names and symbols in alert text are attacker-controlled: escape them (`escapeHtml` in `lib/config.mjs`).

## Privacy and security

- Stored: the Telegram user id (= the private chat id), linked wallets (address, kind, time), the pass status from
  public chain data, watched wallets with their rules, alerts (7 days). Join codes as hashes and nonces, both deleted within
  two hours (the hourly clean-up removes them an hour after they expire). Nothing else: no name, username or IP address.
- The audit table uses a random member id only (never a Telegram id or an address; a filter strips anything that
  looks like one) and cannot be updated (trigger). Rows older than a year are deleted.
- `/delete`: the member, wallets, watches, alerts, codes, nonces and that member's audit rows, then `VACUUM` and a
  WAL checkpoint, so nothing is left in the files (the test byte-scans `crew.db` and `crew.db-wal`). The
  Transfer-log cache holds public chain data for every holder, not who linked what.
- Logs never contain a Telegram id, a wallet address or the bot token (tested). The bot token comes from
  `CREW_BOT_TOKEN` only; the service refuses a token of another Leeway bot.
- Never published: the member list, who holds what, who watches which wallet. `stats()` and `/crewstats` are counts.
- `site/privacy.html#crew` says the same in plain words. No backups are configured; adding one means updating the
  privacy page (how long a deleted member can survive in a backup).

## Environment

| Variable | Default | |
|---|---|---|
| `CREW_BOT_TOKEN` | — | @LeewayProBot token (env only, never logged). Without it the API runs alone (no bot, no notices) |
| `CREW_BOT_USERNAME` | `LeewayProBot` | must match `config.json` and the bot behind the token (warned otherwise) |
| `CREW_PORT` / `CREW_HOST` | `8791` / `127.0.0.1` | |
| `CREW_DATA_DIR` | `community/crew/data` | `crew.db`, `cache/` |
| `CREW_CONFIG` | `community/crew/config.json` | |
| `CREW_RPC_URL` | config `rpc` | Robinhood Chain RPC (balances, logs, ERC-1271) |
| `CREW_TRUST_PROXY`, `CREW_PROXY_SECRET`, `CREW_TRUSTED_PROXIES` | off | trusted-proxy rule (secret at least 24 characters) |
| `CREW_ALLOWED_ORIGINS` | `https://leeway.icu` | comma list |
| `CREW_ALLOW_LOCALHOST` | off | tests only |
| `CREW_OWNER_ID` | — | Telegram id allowed to `/crewstats` |

Local run: `cd community && CREW_ALLOW_LOCALHOST=1 node crew/server.mjs` (API only), then
`curl http://127.0.0.1:8791/api/crew/health`.

---

## Deploy (shared VPS, next to Leeway Ops)

Same pattern and rules as `docs/OPS-DEPLOY.md` (release/wave2): never run `deploy/setup.sh` on this host, touch only
the site file named below in `/opt/edge`, validate before every reload. Only on the owner's go, after the hands-on
review and the red-team pass (design section 13, M3).

```sh
# 0. Read-only checks
docker exec edge-caddy-1 caddy version                       # 2.8+ for log_skip (2.5-2.7: skip_log)
sudo cp /opt/edge/sites/leeway.caddy /root/leeway.caddy.bak-$(date +%F)

# 1. Dependencies (viem) next to the read-only code; re-run after community/package-lock.json changes
sudo docker run --rm -v /opt/leeway/repo/community:/c -w /c node:24-alpine npm ci --omit=dev --ignore-scripts

# 2. Files, secrets, data
sudo install -d -m 755 /opt/leeway/crew
sudo cp /opt/leeway/repo/deploy/leeway-crew/docker-compose.yml /opt/leeway/crew/
sudo install -m 600 /opt/leeway/repo/deploy/leeway-crew/crew.env.example /opt/leeway/crew/crew.env
openssl rand -hex 24                                          # -> CREW_PROXY_SECRET
sudo nano /opt/leeway/crew/crew.env                           # CREW_BOT_TOKEN (rotated), CREW_BOT_USERNAME=LeewayProBot, CREW_PROXY_SECRET, CREW_OWNER_ID
sudo install -d -o 1000 -g 1000 -m 700 /var/lib/leeway-crew

# 3. Start
cd /opt/leeway/crew && sudo docker compose up -d && sudo docker compose logs --tail=20 crew
sudo docker exec leeway-crew wget -qO- http://127.0.0.1:8791/api/crew/health     # {"ok":true,"version":"1.0.0","open":true}
```

The log must show `bot @LeewayProBot polling` and must not say "X-Forwarded-For is believed only from 127.0.0.1".
One process polls the bot: never run the same token on two machines.

**4. Caddy: `/api/crew` on leeway.icu (same origin).** In `/opt/edge/sites/leeway.caddy`, next to the Ops `@opsapi`
handle and before the catch-all `handle { reverse_proxy leeway-web:8080 }`:

```caddy
	# Leeway Crew Pass API (same origin as the site)
	@crewapi path /api/crew/*
	handle @crewapi {
		log_skip
		reverse_proxy leeway-crew:8791 {
			header_up X-Forwarded-For {remote_host}
			header_up X-Leeway-Proxy "REPLACE_WITH_CREW_PROXY_SECRET"
		}
	}
```

`log_skip` is required (privacy.html says Crew API requests are not written to access logs), and so is overwriting
`X-Forwarded-For`. Then:

```sh
SECRET=$(sudo sed -n 's/^CREW_PROXY_SECRET=//p' /opt/leeway/crew/crew.env)
sudo sed -i "s/REPLACE_WITH_CREW_PROXY_SECRET/$SECRET/" /opt/edge/sites/leeway.caddy; unset SECRET
sudo grep -c REPLACE_WITH /opt/edge/sites/leeway.caddy        # must print 0
docker exec edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker exec edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
curl -s https://leeway.icu/api/crew/health
```

**5. The static site's access log** must not keep join codes: apply the updated `deploy/leeway-web/Caddyfile`
(its log filter now deletes the `c` query parameter) as described in `deploy/leeway-web/README.md`.

**6. Live check:** `/crew` in the bot → open the link → connect a wallet → sign → "Wallet linked" on the page and in
Telegram; `/status`; `/delete` then `/delete confirm`. After a later change in `community/crew/`:
`cd /opt/leeway/crew && sudo docker compose restart crew`.

**Remove:** `cd /opt/leeway/crew && sudo docker compose down`, take the `@crewapi` handle out of the site file
(validate, reload), `sudo rm -rf /var/lib/leeway-crew /opt/leeway/crew`.

## What the owner still provides

- [ ] Rotate the `@LeewayProBot` token (docs/telegram/BOT.md) and put it in `/opt/leeway/crew/crew.env` only.
- [ ] `CREW_PROXY_SECRET` in `crew.env` and the edge site file; optionally `CREW_OWNER_ID`.
- [ ] Go for the deploy after M3 (M1 + M2 integrated, hands-on review, red team); apply the leeway-web Caddyfile change.
- [ ] Publish the bot handle in the GitHub README and the pinned channel post (the site already shows it).
- [ ] Confirm or extend the exclusions (`community/supply/excluded.json`, `config.json` `excludedAddresses`).
- [ ] Later: a backup policy (and the matching privacy text), and whether to show live crew counts on the metrics page.
