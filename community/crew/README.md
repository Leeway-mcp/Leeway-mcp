# Leeway Crew Pass (crew core + Wallet Watch)

> **Hold $LEEWAY, join the crew. The crew gets the full shield.**

Crew Pass extends Leeway's protection from AI agents to the people around them. A holder links a wallet with one
free sign-in message (no transaction, no gas); while the linked wallets together hold at least the threshold,
measured as the **lowest combined balance over the last 72 hours**, the member is crew and gets the crew allowance of
hosted perks, starting with Wallet Watch ([WATCH.md](WATCH.md)). Nothing is locked, staked or sent anywhere, and nothing is paid out.

- Design: [docs/design/crew-pass.md](../../docs/design/crew-pass.md). Bot identity: [docs/telegram/BOT.md](../../docs/telegram/BOT.md) (`@LeewayProBot`).
- Pages: [leeway.icu/crew.html](https://leeway.icu/crew.html) (landing) and `leeway.icu/crew/join.html` (wallet link). API: `leeway.icu/api/crew`.
- Owner decisions (4 December 2026): threshold **500,000 $LEEWAY**, window 72 h, grace 48 h, free tier 1 wallet on 1
  chain, crew up to 10 wallets on Base and Robinhood Chain, API on the main site (no subdomain), the new bot
  `@LeewayProBot`. **No crew chat and no polls** (parked in the design backlog).

```
community/crew/
  config.json          owner values (threshold, window, grace, tiers, bot username, exclusions)
  server.mjs           HTTP API on 127.0.0.1 + the bot + Wallet Watch + the hourly re-check, in one process (node crew/server.mjs)
  bot.mjs              @LeewayProBot commands (started by server.mjs when CREW_BOT_TOKEN is set)
  lib/config.mjs       config validation, chains, exclusions (fail closed)
  lib/link.mjs         join codes, the EIP-4361 message, nonces, EOA + ERC-1271 signature checks
  lib/holding.mjs      window minimum from the $LEEWAY Transfer logs of linked wallets (per-wallet SQLite cache) + balanceOf
  lib/recheck.mjs      pass states and transitions, Telegram notices, the hourly re-check
  lib/store.mjs        SQLite (node:sqlite, secure_delete): members, wallets, codes, nonces, watches, alerts, Watch state, audit
  lib/watch/           Wallet Watch: pollers, alert rules, dedup, caps, Telegram delivery (WATCH.md)
  ../ops/lib/ip.mjs, ../ops/lib/net.mjs   IP truncation, rate limiters, trusted-proxy rule: shared with Leeway Ops
  test/                offline tests (fake Telegram, fake JSON-RPC, fixture Transfer logs) + a headless join-page test
  data/                gitignored: crew.db (Wallet Watch state included) and the Transfer-log cache
site/crew.html, site/crew.css, site/crew/join.html, site/crew/join.js     the pages
deploy/leeway-crew/                                                        compose file and env example
server/scripts/crew-claims.mjs                                             site-claims check for the crew pages
```

Tests: `cd community && npm ci && npm run test:crew && npm run test:crew-watch` (offline; `test:crew-watch` runs the
engine tests and the M3 integration test: link, watch, alert to the right chat, the free tier, a blocked bot, `/delete`).
Browser test of the join page with a mocked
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
5. One wallet backs one member. Linking a wallet that backs another member (with a fresh signature) does not move it
   at once: a move is recorded with a notice period as long as the holding window (72 h). The member who holds it is
   told at once (with the @username of the account that asked) and can keep it with `/keep` (or by signing for it
   again); the new member does not count the wallet until the move happens. When the notice is over (the hourly
   re-check or the one-minute due sweep), the wallet moves and the member it left pauses at once, without grace.
   Unlinking the wallet, or `/delete` by its holder, lets a pending move happen at once.
6. The join page shows, before any wallet request, the Telegram account the wallet goes to: the @username (or first
   name) kept with the join code only, and named in the signed statement when it is URI-safe ("Telegram account 123
   (@alice)"). A forwarded link is therefore visible as someone else's. `link()` checks the code's 10 minutes as
   well as the nonce's, a nonce never outlives its code, and a refused attempt leaves no wallet address in the nonce
   row. Signatures: EOA recovery for 65-byte signatures; ERC-1271 only with a signature of at least 65 bytes; an
   EIP-7702 account (code `0xef0100…`) by EOA recovery only, never through its delegate.

### Holding: the window minimum

`lib/holding.mjs` reads public chain data only, and only for linked wallets (red team J H1: anyone can make the token
emit zero-value Transfer spam, so the service never keeps the token's full history). `eth_getLogs` asks for the
Transfer topic with topic1 or topic2 set to a batch of linked wallets (within the RPC's topic limits; ranges and
batches are halved when the node refuses), over the window start minus one hour to the head. Logs are cached per wallet
in `crew.db` (`holding_logs`, `holding_ranges`) up to `head - confirmations`; zero-value and `from == to` logs are
dropped at ingest; rows older than the window plus the margin are pruned, and wallets nobody links any more are dropped
(at unlink, move and `/delete`). An empty fetch writes nothing; the last unconfirmed blocks are read live and never
cached. Nothing is held in memory beyond one RPC page: the walk streams rows from SQLite. A wallet with more than 20,000
logs in the window, or a cache over 500,000 logs, raises an owner alarm (counts only). For a member's wallets: the
combined `balanceOf` at the head block, then the window's transfers walked backwards give every combined balance in the
window; the lowest is the window minimum, and the first moment it was below the threshold (`dipAt`) anchors grace. Transfers are netted per transaction (a router taking and giving back tokens in one transaction is
not a dip), and moves between the member's own wallets change nothing. A chain head older than 10 minutes fails the
read. Excluded wallets count as zero.

### Pass states

| State | Meaning |
|---|---|
| `none` | no linked wallet |
| `pending` | linked, but the wallets have not held the threshold for the whole window; `/status` and the join page show the countdown to active |
| `active` | window minimum ≥ threshold: crew perks on |
| `grace` | the window minimum fell below the threshold: perks stay on until graceEnds = the moment the balance first fell below it + 48 h (anchored to the chain, not to the re-check, and enforced whenever perks are read, so it ends on time even while re-checks fail) |
| `paused` | grace ran out, or a wallet the pass needed was removed: perks off, watches beyond the free tier paused (not deleted). Resumes by itself when the window minimum is back at the threshold |

The only way into `active`, from any state, is window minimum ≥ threshold. The re-check runs hourly in the service
(every 10 minutes while it fails; the owner is alerted after an hour of failures), a due sweep every minute evaluates
members whose countdown ran out or whose grace ended (so activation is not up to an hour late), and `/status`
re-checks when the last check is older than 10 minutes (at most every 5 minutes per user). One member's failure never
stops the others, and a member deleted during their evaluation is left alone. Telegram notices
on activated, grace, paused, resumed and ended; each change is in the audit table. A failed chain read or a
malformed exclusions file changes nothing (fail closed).

### Why one bag can never back two passes

- Moving the **tokens** to another member's wallet: that member needs the full 72 hours with them; the member they
  left goes to grace (48 h) and pauses before that. A dip stays in the window for the whole window and grace is
  shorter, so a pass that dipped always pauses: grace cannot be cleared early by topping up.
- Moving the **wallet** (fresh signature, after the notice period) or `/unlink`: the account it leaves loses it at
  once, with no grace; otherwise one wallet moved back and forth would keep two accounts in grace for ever. During the
  notice period only the holder counts the wallet.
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

The menu: `/crew` (explanation, the anti-phishing line in bold and the one-time join link in `<code>` with "Open the
join page" and "Copy join link" buttons and a hint for phones), `/status` (state, countdown, masked wallets, wallet
moves, watch allowance), `/watch 0x… [chain]`, `/watches`, `/unwatch <id>`, `/threshold [id] <usd>`, `/wallets` (full
addresses), `/unlink 0x…` (full or short form), `/keep 0x…`, `/privacy` (the same facts as privacy.html#crew, checked
by crew-claims), `/delete` (then `/delete confirm` within 5 minutes), `/help` (`/start` too). Anyone: `/myid` (the
numeric id, for `CREW_OWNER_ID`). Owner: `/crewstats` (counts only, `CREW_OWNER_ID`). Private chats only; per user and
minute 8 commands, plus 20 `/watch` / `/unwatch` / `/threshold` for setting up several wallets, never more than 30;
over a limit one notice says how long to wait. Watch ids are random 6-digit numbers. Wallet Watch on the free tier
needs one linked wallet (owner decision); `/watch` without a chain uses every launch chain for crew; free members pick
their one chain. Each `/watch` reply says what Wallet Watch
covers on that chain (on Base with the public RPC: the curated tokens and Permit2 only). Alerts come from the same
bot; a member whose chat answers 403 (they blocked the bot) has their watches paused until they message it again.

Anti-phishing, in `/crew`, `/help` and on both pages: **"Leeway never asks you to send tokens, approve tokens or sign
a transaction to join. Only one sign-in message."**

## Wallet Watch in the Crew process (`lib/store.mjs` interface)

`server.mjs` starts Wallet Watch in the same process, on the same store object (`createCrewWatch()`):

```js
const watch = createCrewWatch({ store, token: CREW_BOT_TOKEN, chains: cfg.launchChains }); // engine + Telegram notifier
const bot = createCrewBot({ ..., watch });   // /watch replies use watch.coverage(); /delete and /unwatch call watch.forget()
watch.start();                               // one polling loop per chain
```

| Function | Contract |
|---|---|
| `listActiveWatches(chainKey)` | → `[{ watchId, memberId, chatId, address, chain, rules: { largeOutflowUsd } }]` for `'base'` or `'robinhood'` (unknown or non-launch chain → `[]`). Only watches within each member's allowance: crew (pass `active` or `grace`, threshold set) up to `crewTier.wallets` distinct wallets on every launch chain; everyone else `freeTier.wallets` wallet on `freeTier.chains` chain. The allowance is filled oldest watch first; watches beyond it (a paused pass) are left out, **not deleted**, and come back when the pass is active again. Members who blocked the bot (403) are left out too. `watchId` is an integer, `memberId` an opaque string, `chatId` a number, `address` lowercase |
| `addWatch(memberId, address, chain, rules?)` | → `{ watchId, address, chain, rules }`. `rules` = `{ largeOutflowUsd }` (default from config, 1000). Throws `CrewError` with `.code`: `ADDRESS`, `CHAIN`, `DUPLICATE`, `LIMIT` (clear message naming the free and crew allowances), `RULES`, `NOT_FOUND` |
| `removeWatch(memberId, watchId)` | → `true`; `CrewError NOT_FOUND` unless the watch belongs to the member. Its alerts go with it |
| `recordAlert({ watchId, kind, chain, txHash, logIndex, summary })` | → `true` when stored, `false` when a duplicate (unique on watchId + txHash + logIndex + kind; `logIndex` null is stored as -1) **or the watch no longer exists**: send only on `true`. `kind`: 1-40 chars `a-z0-9_.-`. `txHash` is `0x` + 64 hex, or for a native outflow (no log) `native:<chain>:<fromBlock>-<toBlock>` with `logIndex` 0. Alert text is kept at most 7 days: the hourly retention deletes anything that would pass 7 days before its next run |
| `memberChat(memberId)` | → the Telegram chat id (number) or `null` |
| `watchState` | `{ loadChain, saveChain, loadMemory, saveMemory }` (the `state.mjs` interface) backed by the `watch_state` table: balance snapshots and the counterparty memory live in `crew.db`, so `/delete` and its `VACUUM` cover them. `pruneWatchState()` (run by `/delete` and `removeWatch`) drops entries of addresses nobody watches |
| `watchedAddresses()` | → `Set` of every watched address (any member, chain or state); the engine drops memory and snapshots of the rest at the end of every poll |
| `setBotBlocked(memberId, bool)`, `setBotBlockedByChat(chatId, bool)` | Telegram answered 403: the member's watches leave `listActiveWatches` (kept, `listWatches` marks them `pausedBy: 'blocked'`) until any message to the bot clears it |

One process, one store object: `/delete` ends with a `VACUUM`, which another connection holding a read transaction would block.

Also available: `listWatches(memberId)` (each with `active` and `pausedBy`), `allowanceOf(member)`, `isCrew(member)`, `stats()`.
Token names and symbols in alert text are attacker-controlled: escape them (`escapeHtml` in `lib/config.mjs`).

## Privacy and security

- Stored: the Telegram user id (= the private chat id), linked wallets (address, kind, time), the pass status from
  public chain data, watched wallets with their rules, alerts (7 days), Wallet Watch state (each watched wallet's
  last ETH balance and up to 50 recent recipients for 90 days, in `crew.db`), and when Telegram reported the bot blocked. Join codes as hashes and nonces, both deleted within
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
| `CREW_OWNER_ID` | — | Telegram id allowed to `/crewstats`; also the default `CREW_OPS_CHAT_ID` |
| `CREW_OPS_CHAT_ID` | `CREW_OWNER_ID` | Wallet Watch notices for the owner: a chain failing 15 minutes, curated-scope fallback, skipped blocks |
| `CREW_WATCH_RPC_BASE` | `https://base-rpc.publicnode.com` | optional paid Base RPC (https) that allows topic-only `eth_getLogs`: full coverage on Base. Secret if it holds a key |
| `CREW_WATCH_RPC_ROBINHOOD` | `https://rpc.mainnet.chain.robinhood.com` | Wallet Watch RPC for Robinhood Chain |
| `CREW_WATCH_CHAINS` | config `launchChains` | chains Wallet Watch polls |
| `CREW_WATCH_BLOCKLIST` | `community/crew/watch-blocklist.json` | see WATCH.md |

Local run: `cd community && CREW_ALLOW_LOCALHOST=1 node crew/server.mjs` (API only), then
`curl http://127.0.0.1:8791/api/crew/health`.

---

## Deploy

One guide for the shared VPS: [docs/OPS-DEPLOY.md](../../docs/OPS-DEPLOY.md), section "Crew Pass (release/crew)". The
order is **Ops first, then crew, then the site**: the crew container (`CREW_BOT_TOKEN`, `CREW_PROXY_SECRET`, optional
`CREW_WATCH_RPC_BASE`), the community `node_modules` install, the Caddy `@crewapi` block and the static site's log
filter all come before `main` moves. Only on the owner's go, after the hands-on review and the red-team pass.

## What the owner still provides

- [ ] A fresh production token for `@LeewayProBot` (docs/telegram/BOT.md, "Token hygiene"), only in `/opt/leeway/crew/crew.env`.
- [ ] `CREW_PROXY_SECRET` in `crew.env` and the edge site file; optionally `CREW_OWNER_ID`.
- [ ] Go for the deploy (M1 + M2 are integrated in M3; hands-on review and red team still open); the guide includes the leeway-web log filter.
- [ ] Decide on `CREW_WATCH_RPC_BASE` (a paid Base RPC for full coverage) or keep the curated Base scope.
- [ ] Publish the bot handle in the GitHub README and the pinned channel post (the site already shows it).
- [ ] Confirm or extend the exclusions (`community/supply/excluded.json`, `config.json` `excludedAddresses`).
- [ ] Later: a backup policy (and the matching privacy text), and whether to show live crew counts on the metrics page.
