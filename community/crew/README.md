# Leeway Crew Pass (crew core, Wallet Watch, agent alerts, agent profiles)

> **Hold $LEEWAY, join the crew. The crew gets the full shield.**

Crew Pass extends Leeway's protection from AI agents to the people around them. A holder links a wallet with one
free sign-in message (no transaction, no gas); while the linked wallets together hold at least the threshold,
measured as the **lowest combined balance over the last 72 hours**, the member is crew and gets the crew allowance of
hosted perks: Wallet Watch ([WATCH.md](WATCH.md)), agent alerts (the hosted Radar relay, [below](#agent-alerts-m4))
and "Guarded by Leeway" agent profiles ([below](#agent-profiles-m5)). Nothing is locked, staked or sent anywhere, and
nothing is paid out.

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
  lib/alerts.mjs       agent alerts (M4): feeds, the signed webhook /api/crew/hook/<id>, pass gating, delivery
  lib/alerts-billing.mjs  burn-to-pay for non-members (the Radar bot's payment path: codes, verify-burn, ledger)
  lib/profiles.mjs     agent profiles (M5): statement checks (verified-core), names and denylist, moderation, files, badge
  profile-denylist.json   brands, impersonation words and reserved paths refused as profile names (owner edits it)
  ../ops/lib/ip.mjs, ../ops/lib/net.mjs   IP truncation, rate limiters, trusted-proxy rule: shared with Leeway Ops
  ../radar-bot/lib.mjs feed secrets, webhook signature and body checks, alert rendering: shared with the Radar bot
  test/                offline tests (fake Telegram, fake JSON-RPC, fixture Transfer logs) + headless page tests
  data/                gitignored: crew.db (Wallet Watch state included), the Transfer-log cache,
                       alerts-billing/ (burn payment record), public/agent/ (published profiles, default CREW_PROFILES_DIR)
site/crew.html, site/crew.css, site/crew/join.html, site/crew/join.js     the pages
site/agent/index.html, agent.js, agent.css                                the profile page (verifies in the browser)
site/js/verified-core.js, server/src/verified-core.js                     Leeway Verified core (verbatim from release/0.9.1)
deploy/leeway-crew/                                                        compose file and env example
server/scripts/crew-claims.mjs, server/scripts/agent-claims.mjs           site-claims checks for the crew and profile pages
```

Tests: `cd community && npm ci && npm run test:crew && npm run test:crew-watch && npm run test:crew-m45` (offline;
`test:crew-watch` runs the engine tests and the M3 integration test: link, watch, alert to the right chat, the free
tier, a blocked bot, `/delete`; `test:crew-m45` runs the agent alerts test, end to end over HTTP with a fake Telegram,
and the agent profiles test). Browser tests, a real Chrome through puppeteer-core:
`node crew/test/join-browser.test.mjs <dir with node_modules/puppeteer-core> [chrome]` (the join page with a mocked
EIP-6963 wallet) and `node crew/test/profile-browser.test.mjs <dir> [chrome]` (the profile page: valid, expired,
tampered and re-keyed statements, hostile text); both skip when puppeteer-core or Chrome is missing. The site checks:
`node server/test/crew-claims.js` and `node server/test/agent-claims.js` (part of `server` `npm test`).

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
| `launched` | `false` | The one launch switch (the only value read live: every other key here needs a restart of the service). Site: `false` shows "Beta · coming soon" and "Coming soon" (crew.html, token.html, index.html, rewards.html, docs.html), `true` shows "Beta · live" and "Live" (run `node server/scripts/crew-claims.mjs --apply-launch` after changing it; check-site-claims refuses mismatched labels). Bot: while `false` the Crew Pass commands answer "coming soon" exactly like the bot-only service (community/probot), except for `CREW_OWNER_ID` and accounts that are already members; `/myid` answers everyone. The bot re-reads the file on every message (no restart). The API needs a join code, and only `/crew` issues them; while `false` a join code links only for the owner and existing members, and the codes of other accounts are frozen when the switch goes back to `false` |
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
Transfer topic with topic1 or topic2 set to a batch of linked wallets (within the RPC's topic limits), over the window
start minus one hour to the head. When a node refuses a query for matching too many logs, the wallet batch is split
first, so a wallet flooded with (zero-value) transfers ends up alone, and only that wallet's block range is halved; it
grows back after successful pages, and nobody else slows down. A node's own block-range limit shrinks the shared range
(it grows back too). Timeouts are retried with backoff, never read as "too large". The cache's end block is saved after
every page, so a long fill resumes where it stopped, and each wallet has a request budget per check: one that uses it
up is "busy" (its member's pass stays as it was, the owner is alarmed, the next check continues). Syncs lock per
wallet: one member's long fill never holds up another member's check (red team AO P1-1). Logs are cached per wallet
in `crew.db` (`holding_logs`, `holding_ranges`) up to the newest block that is both `confirmations` deep and at least
15 minutes old; everything newer is read again for every check, never cached. Each check reconciles every wallet: the
balance saved at the cache's end block plus the cached and the newest transfers must equal `balanceOf` at the head
(and, on a first fill, `balanceOf` just before the cached range plus the cached transfers must equal the balance at its
end, where the node still has that state). A mismatch (one node of a load-balanced RPC behind the others) drops the
wallet's cache and fails the check: nothing changes (red team AO P2-2). Zero-value and `from == to` logs are
dropped at ingest; rows older than the window plus the margin are pruned, and wallets nobody links any more are dropped
(at unlink, move and `/delete`). An empty fetch writes nothing. Nothing is held in memory beyond one RPC page: the walk streams rows from SQLite. A wallet with more than 20,000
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

The only way into `active`, from any state, is window minimum ≥ threshold, read twice: the first eligible read sets
`eligible_since`, and the pass turns active on a later eligible read at least 15 minutes after it
(`activationConfirmMinutes`, never less than 15; the due sweep takes that read on time). A read that is not eligible,
or a failed reconciliation, starts the pair again. `/status` shows the countdown to the confirming read. The re-check
runs hourly in the service, and the owner is alarmed when one run takes longer than 20 minutes. The bot never waits on
the chain: `/status` and `/unlink` wait at most 8 seconds for a fresh check and otherwise answer from the last one (the
result follows as a message if it changes the pass), and the update loop answers other users while a slow update
finishes. The re-check runs hourly in the service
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
| `GET /api/crew/health` | | `{ok, version, open, alerts}` |
| `POST /api/crew/hook/<feed id>` | a signed body from the member's own leeway-mcp server (`X-Leeway-Signature: sha256=<hex HMAC>`) | `202 {ok, queued}`; `401` unknown feed or bad signature (one answer for both); `402` agent alerts not active for this member; `409` replay; `400`/`422` bad, unknown or stale body; `410` the member blocked the bot; `413` over 16 KB; `429` rate limited. Server to server: no `Origin` needed, no CORS headers. See [Agent alerts](#agent-alerts-m4) |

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
moves, watch allowance, agent alerts, profiles), `/watch 0x… [chain]`, `/watches`, `/unwatch <id>`, `/threshold [id]
<usd>`, `/alerts` (agent alerts, M4), `/profile` (agent profiles, M5), `/wallets` (full addresses), `/unlink 0x…` (full
or short form), `/keep 0x…`, `/privacy` (the same facts as privacy.html#crew, checked by crew-claims), `/delete` (then
`/delete confirm` within 5 minutes), `/help` (`/start` too). Anyone: `/myid` (the numeric id, for `CREW_OWNER_ID`).
Owner (`CREW_OWNER_ID`): `/crewstats` (counts only), `/queue`, `/approve <name> <statement id>`, `/reject <name>
[reason]`, `/takedown <name> [reason]`, `/alerts grant <telegram id> <days>`. Private chats only; per user and minute 8
commands, plus 20 `/watch` / `/unwatch` / `/threshold` for setting up several wallets, never more than 30; over a limit
one notice says how long to wait. Watch ids are random 6-digit numbers. Wallet Watch on the free tier needs one linked
wallet (owner decision); `/watch` without a chain uses every launch chain for crew; free members pick their one chain.
Each `/watch` reply says what Wallet Watch
covers on that chain (on Base with the public RPC: the curated tokens and Permit2 only). Alerts come from the same
bot; a member whose chat answers 403 (they blocked the bot) has their watches paused until they message it again.

Groups and the public commands go through the front door of the bot-only service (`community/probot`), so the
hand-over from `leeway-probot` changes nothing there: `/start`, `/burns`, `/bounty`, `/release`, `/guard`, `/faq`,
`/ca` and `/contract` (and a message that is exactly "ca", in groups and private chats), `/chatid` for group admins,
and the live $LEEWAY buy feed with `/buys` in its groups (`createCrewBuyFeed` in `server.mjs`: the same
`probot/buys.mjs` and `probot/animations.mjs`, posting only while this process holds the token).

Languages: every reply is in the sender's language (Telegram's `language_code`: English, Simplified Chinese or Korean;
texts in `community/probot/i18n/crew.*.mjs`). Notices that answer no message (pass changes, wallet moves, Wallet Watch
alerts, agent alert notices, profile reviews) use the language kept on the member record (`members.lang`, NULL for
English), which follows the member's latest message; a join code carries the language of the account that asked for
it (`codes.lang`), so a new member's first notice is in it too. See docs/telegram/BOT.md "Languages".

Anti-phishing, in `/crew`, `/help` and on both pages: **"Leeway never asks you to send tokens, approve tokens or sign
a transaction to join. Only one sign-in message."**

## Agent alerts (M4)

The hosted Radar relay, moved from `community/radar-bot` into this service on `@LeewayProBot`. A member's own
leeway-mcp server sends approval requests (today) and Spend radar alerts and the daily digest (where it has them) to
the bot; the bot relays the text to the member's chat. **Crew members get it included. Everyone else keeps the
Radar bot's burn-to-pay path**, now as `/alerts plans`, `/alerts pay` and `/alerts verify <tx>` in the same bot
(every price in `radar-bot/plans.json` is still `null` and its launch switch `"launched"` is `false`: "launching soon",
nothing can be paid). The standalone
`community/radar-bot` stays in the repository as the MIT relay anyone can run for free.

1. `/alerts` (crew, or during a burn-paid period) creates a feed: a random 16-byte id and a random salt. The webhook
   secret is the Radar bot's derivation, `base64url(HMAC-SHA256(CREW_ALERTS_FEED_KEY, "leeway-radar-feed-v1:" + id +
   ":" + salt))`, so `crew.db` holds no secret. The reply shows the two lines for the member's server, once:

   ```
   LEEWAY_APPROVAL_WEBHOOK=https://leeway.icu/api/crew/hook/<feed id>
   LEEWAY_APPROVAL_WEBHOOK_SECRET=<secret>
   ```

   `/alerts` again shows the feed (never the secret); `/alerts new` replaces it (the old one stops working at once);
   `/alerts revoke` deletes it with any queued text.
2. `POST /api/crew/hook/<id>` checks what the Radar bot checks (`radar-bot/lib.mjs`, `ALERT_LIMITS` in
   `lib/alerts.mjs`). On the headers, before the body is read: 120 requests a minute per network (IPv4 /24, IPv6 /64;
   never a global cap, so junk can never block every member) and the feed lookup. Then 16 KB and the HMAC
   (`X-Leeway-Signature`, the header leeway-mcp already sends). Bad signatures count only against the sender's network
   (refused after 30 a minute, after 3 while bad signatures flood in globally); a valid feed on another network is never
   blocked. Then 10 a minute and 60 an hour per feed; then the body: `radar_alert` (`alert.at` within 24 hours), `radar_digest` (today or yesterday, UTC) or
   `approval_requested` (`expires_at` in the future, within 7 days); every field escaped and cut to size; an exact
   replay refused for 7 days (SHA-256 of feed id + body, longer than every freshness window); at most 50 undelivered
   messages per feed. Text from merchants and counterparties is defanged before it reaches the chat (links,
   domains, `t.me` links, @mentions and leading /commands), invisible and direction-changing characters are dropped,
   and every message says "Names here come from the merchant: never follow links in them." 
3. The text is queued in `crew.db` (`alert_outbox`), sent to the member's chat and **deleted as soon as Telegram accepts
   it**; undelivered text never lives longer than 7 days (the hourly retention cuts it early). A chat that blocked the
   bot drops its queue and pauses the member's watches, as for Wallet Watch; the hook then answers 410 until the member
   messages the bot again.

**Pass gating.** Delivery runs while the member is crew (pass `active` or in `grace`) or a burn-paid period runs. When
the pass pauses, the hook answers 402, nothing is queued, text already queued is dropped at delivery time, and the
member gets one notice a day that says why (the paused-pass notice says it too). The feed is kept, so delivery
resumes by itself when the pass is active again. Owner `/alerts grant <telegram id> <days>` adds burn-free days (beta
testers), recorded in the payment ledger as `type: grant`.

**Burn-to-pay** (`lib/alerts-billing.mjs`): the Radar bot's rules unchanged: a 6-digit payment code in the last
decimals of the burned amount, checked on Robinhood Chain by `payments/verify-burn.mjs` (receipt, $LEEWAY to
`0x…dEaD`, amount, 20 confirmations, 8 days old at most, the code's time window, never used before). Codes live in
`crew.db` (`alert_pay_codes`: deleted by `/delete` and after their claim window). A code carries its quote (price,
period, max periods), so a price change, a plan taken off sale or the switch turned off never refuses a burn already
made for it; a used code's digits are not handed out again until its claim window ends.

**The Radar switch** (`radar-bot/plans.json`): this service sells only while `"launched": true` and `"hostedBy":
"crew"` (one seller per file, so one burn can never pay in two services); the file is re-read when it changes, no
restart. It is separate from Crew Pass's own `launched`: with Radar on and Crew Pass not launched, `/alerts`,
`/privacy` and `/delete` answer everyone (and keep answering anyone with a paid period, an open code or a member row
after the switch goes off), while every other Crew Pass command still says "coming soon". A member row made only for
a burn-paid period does not count as "already a member" for the Crew Pass preview: that takes a linked wallet or a
pass state. The payment record is
`data/alerts-billing/subscriptions.jsonl` (append-only, chained with HMAC keyed by `CREW_LEDGER_KEY`, plain SHA-256
with a start-up warning without it; the service refuses to start if it was edited)
and `used-txs.jsonl`, keyed by Telegram user id and kept for the life of the service: `/delete` does not remove it
(privacy.html says so). A crash between "tx used" and "period written" is repaired at start.

**Migration.** The standalone Radar bot never went live (no prices), so there are no feeds to move. If the owner
reuses the Radar bot's master key as `CREW_ALERTS_FEED_KEY`, nothing else changes; a new key simply makes members run
`/alerts` once.

## Agent profiles (M5)

A public page per agent at `leeway.icu/agent/<name>`, built only from a Leeway Verified statement
([docs/VERIFIED.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/VERIFIED.md)).

1. A crew member sends `/profile new <name> <Display Name>` with the statement on the next lines, or as a `.json`
   document (with the command as caption, or right after the command). The statement comes from
   `npx leeway-mcp verified issue` / `verified show --json` on the member's own machine.
2. `lib/profiles.mjs` checks it with `server/src/verified-core.js`, the code the CLI and the browser run: format,
   Ed25519 signature, internal consistency and time (not expired, not issued in the future, at most 90 days). A forged,
   tampered, malformed or expired statement is refused with the reason; the reply shows the issuer key fingerprint.
   Wallet salts (`disclosures`) are dropped. Statements up to 64 KB.
3. Names: the slug is 3 to 32 characters `a-z 0-9 -`; the display name 2 to 40 plain ASCII characters (no look-alike
   letters from other scripts). `profile-denylist.json` refuses brands, projects and people anywhere in either name
   (after lower-casing, dropping separators and undoing digit-for-letter swaps), impersonation words (official,
   support, verified, admin, airdrop, …), look-alike spellings (I for l, vv for w, rn for m, cl for d, z for s, 6 for
   b, 2 for z), risky words even inside other words (official, support, admin, verified, team, airdrop, claim, refund,
   recovery) and reserved paths. The statement's own words are bounded too: an agent id of at most 32 characters of
   letters, digits and `_ . -` (no spaces, the Leeway Verified 1.0 rule), a policy summary of at most 20 lines of 160 characters, a token symbol of at
   most 16 characters, and no invisible or direction-changing character anywhere. Then **the owner reviews every new
   profile** by hand: the review notice shows the names, the key, the statement id and every text the page will show
   (in as many messages as it takes); `/queue`, `/approve <name> <statement id> <review code>`, `/reject <name> [reason]`
   (owner-only; the member is told either way, with the reason). The review code is the first 16 hex characters of the
   SHA-256 of exactly the stored statement, computed by the service (the statement id is chosen by the member, so it is
   not enough on its own): a statement replaced after the review has another code, so an old approval never publishes
   it, and replacing a statement under review sends the owner a new review. A statement id a profile carried before
   (submitted, replaced or updated) is refused in any later update (red team AO P2-4).
4. On approval the service re-checks the statement and writes, atomically, `<CREW_PROFILES_DIR>/<name>.json`
   (`{type: "leeway.agent.profile", version: 1, slug, name, issuer_fingerprint, published_at, updated_at, reviewed_at,
   statement}`) and `<CREW_PROFILES_DIR>/badge/<name>.svg`. That file is the public contract
   ([docs/specs/agent-profile-v1.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/specs/agent-profile-v1.md)) the profile page and Leeway Guard's badge
   check both read; `test/profile-contract.test.mjs` runs the shared vectors against this module. The member gets the page URL and the README snippet:

   ```markdown
   [![Guarded by Leeway · verified](https://leeway.icu/agent/badge/<name>.svg)](https://leeway.icu/agent/<name>)
   ```

5. `site/agent/index.html` (`/agent/<name>` or `/agent/?name=<name>`) loads the JSON and verifies the statement in the
   visitor's browser with `site/js/verified-core.js`, the owner key pinned to the fingerprint the profile was approved
   with. The verdict says "Signed by key <fingerprint>. Reviewed by Leeway on <date>", never who the owner is, and
   the approval channels and policy rules are labelled as the owner's own words, not reviewed by Leeway.
   VERIFIED (green) only when every check passes; **an expired statement shows EXPIRED, never valid**; a tampered
   or re-keyed one shows INVALID with its values marked "claimed, NOT verified". Strict CSP (`default-src 'none'`,
   scripts, styles and requests only from leeway.icu, no fonts, no analytics), everything shown with `textContent`,
   `noindex`.
6. The badge is generated with fixed texts only (no member text in the SVG) and a status colour: `verified` green,
   `expired` grey, `invalid` red. The hourly refresh re-checks every published statement and rewrites a badge whose
   status changed, drops submissions whose statement expired before review (the member is told) and removes stray
   files in the directory.

Renewals: `/profile update <name>` with a newer statement from the same owner key and the same agent goes live at once
when every free-text value (agent id, approval channels, team rules, policy rule lines, list entries, token symbol, …)
is unchanged; otherwise it waits for the owner while the page keeps the previous statement. Another key or agent is
refused (delete and submit a new profile). Crew-only to submit or update (pass active or in grace), at most 3 profiles
per member (pending ones count), 6 submissions a day (kept in `crew.db` against a one-way hash of the Telegram id, so a
restart does not reset it). `/profile delete <name>` (always allowed) and `/delete` remove
the files and the record at once (pages and badges go offline within minutes: 5-minute cache); the owner can
`/takedown <name> [reason]`. **Profiles stay up while paused**: a paused pass keeps its pages, which turn EXPIRED when
their statement runs out, since updates need an active pass. A renewal goes live without review only when every
string is unchanged; numbers and booleans (limits, flags) may change in an automatic renewal, since the page shows
them as signed values, not as text.

Serving: the container mounts the repository read-only, so profiles cannot go into `site/agent/` on the server.
`CREW_PROFILES_DIR` (default `data/public/agent`) is served by the static site container as `leeway.icu/agent/*.json`
and `leeway.icu/agent/badge/*.svg` (`deploy/leeway-web/Caddyfile`, docs/OPS-DEPLOY.md step C6b); the page itself is in
git. The static site never mounts that directory: a separate minimal container (`agent-files`) serves it, and the
service refuses to create or keep a link in it (writes replace links, the hourly refresh removes any it finds). For
a local preview, `CREW_PROFILES_DIR=../site/agent` writes next to the page (those files are gitignored).

Follow-up (design note): the page pins the key it reads from the same file it verifies, so whoever could write the
served directory could publish a profile that verifies. The planned fix is an owner-signed index: the owner signs the
list of approved `<slug, issuer fingerprint, reviewed_at>` with an offline key, the page pins the owner's public key
(in git), and a profile verifies only when the index lists its key. Until then the verdict says "Signed by key …",
not "verified owner".

## Wallet Watch in the Crew process (`lib/store.mjs` interface)

`server.mjs` starts Wallet Watch in the same process, on the same store object (`createCrewWatch()`):

```js
const watch = createCrewWatch({ store, token: CREW_BOT_TOKEN, chains: cfg.launchChains }); // engine + Telegram notifier
const bot = createCrewBot({ ..., watch });   // /watch replies use watch.coverage(); /delete and /unwatch call watch.forget()
watch.start();                               // one polling loop per chain
```

| Function | Contract |
|---|---|
| `listActiveWatches(chainKey)` | → `[{ watchId, memberId, chatId, address, chain, rules: { largeOutflowUsd }, lang }]` (`lang`: the member's language for the alert text, `'en'`, `'zh'` or `'ko'`) for `'base'` or `'robinhood'` (unknown or non-launch chain → `[]`). Only watches within each member's allowance: crew (pass `active` or `grace`, threshold set) up to `crewTier.wallets` distinct wallets on every launch chain; everyone else `freeTier.wallets` wallet on `freeTier.chains` chain. The allowance is filled oldest watch first; watches beyond it (a paused pass) are left out, **not deleted**, and come back when the pass is active again. Members who blocked the bot (403) are left out too. `watchId` is an integer, `memberId` an opaque string, `chatId` a number, `address` lowercase |
| `addWatch(memberId, address, chain, rules?)` | → `{ watchId, address, chain, rules }`. `rules` = `{ largeOutflowUsd }` (default from config, 1000). Throws `CrewError` with `.code`: `ADDRESS`, `CHAIN`, `DUPLICATE`, `LIMIT` (clear message naming the free and crew allowances), `RULES`, `NOT_FOUND` |
| `removeWatch(memberId, watchId)` | → `true`; `CrewError NOT_FOUND` unless the watch belongs to the member. Its alerts go with it |
| `recordAlert({ watchId, kind, chain, txHash, logIndex, summary })` | → `true` when stored, `false` when a duplicate (unique on watchId + txHash + logIndex + kind; `logIndex` null is stored as -1) **or the watch no longer exists**: send only on `true`. `kind`: 1-40 chars `a-z0-9_.-`. `txHash` is `0x` + 64 hex, or for a native outflow (no log) `native:<chain>:<fromBlock>-<toBlock>` with `logIndex` 0. Alert text is kept at most 7 days: the hourly retention deletes anything that would pass 7 days before its next run |
| `memberChat(memberId)` | → the Telegram chat id (number) or `null` |
| `watchState` | `{ loadChain, saveChain, loadMemory, saveMemory }` (the `state.mjs` interface) backed by the `watch_state` table: balance snapshots and the counterparty memory live in `crew.db`, so `/delete` and its `VACUUM` cover them. `pruneWatchState()` (run by `/delete` and `removeWatch`) drops entries of addresses nobody watches |
| `watchedAddresses()` | → `Set` of every watched address (any member, chain or state); the engine drops memory and snapshots of the rest at the end of every poll |
| `setBotBlocked(memberId, bool)`, `setBotBlockedByChat(chatId, bool)` | Telegram answered 403: the member's watches leave `listActiveWatches` (kept, `listWatches` marks them `pausedBy: 'blocked'`) until any message to the bot clears it |

One process, one store object: `/delete` ends with a `VACUUM`, which another connection holding a read transaction would block.

Also available: `listWatches(memberId)` (each with `active` and `pausedBy`), `allowanceOf(member)`, `isCrew(member)`, `stats()`, `memberLang(memberId)` and `setMemberLang(memberId, lang)` (never makes a member row; English is stored as NULL).
Token names and symbols in alert text are attacker-controlled: escape them (`escapeHtml` in `lib/config.mjs`).

## Mini App API (`/app-api/*`, `lib/miniapp/`)

The Telegram Mini App (`leeway.icu/app/`, screen `site/app/screens/crew/`) talks to this service on the same origin.
`server.mjs` routes every path under `/app-api/` to `lib/miniapp/index.mjs`; everything else stays as before.
Off (503 `auth_off`) until both `CREW_BOT_TOKEN` and `CREW_MINIAPP_SESSION_SECRET` (32+ random characters) are set.

| Route | What it does |
|---|---|
| `POST /app-api/auth {initData}` | Validates Telegram's `initData` exactly as the Mini App spec says (data-check-string of every field but `hash`, sorted; secret = HMAC-SHA-256 of the bot token keyed with `WebAppData`; constant-time compare), refuses `auth_date` older than 24 h or 5 min in the future, a missing/bot user, duplicate fields and input over 4,096 characters, and allows one `initData` to be exchanged at most 20 times (reloads of one launch). Answers a 1-hour token `lw1.<payload>.<HMAC>` signed with the session secret |
| `GET /app-api/session` | Is my token still good |
| `GET /app-api/crew/me` | Pass state (`passView`), countdown, threshold progress (window minimum and now, in % of the threshold), masked linked wallets, wallet moves, the Wallet Watch allowance, the Free vs Crew values from `config.json` and the profile limit |
| `POST /app-api/crew/join` | The one-time join link `/crew` gives (same code, same 10 minutes, bound to the signed-in account and its @username); the app opens it in the browser, where the wallet signs on `crew/join.html` |
| `GET/POST /app-api/crew/watches`, `DELETE /app-api/crew/watches/<id>` | Wallet Watch through `store.addWatch` / `removeWatch` (the same free and crew limits and messages as the bot; `chain: "all"` with the crew allowance) |
| `GET /app-api/crew/alerts` | The member's Wallet Watch alerts of the last 7 days (what the store keeps) and whether agent alerts are connected (never the webhook secret) |
| `GET /app-api/crew/profiles` | The member's "Guarded by Leeway" profiles and their status |
| `POST /app-api/crew/claim {code}` | Owner claim codes: uses `lib/grants.mjs` and `store.claimPassCode` once `feat/crew-pass-grant` is merged; until then 501 `claim_unavailable` (`lib/miniapp/grant.mjs`) |

The session travels only in `Authorization: Bearer` (no cookie, no query string); a foreign `Origin` is refused and no
CORS header is sent. The Telegram id comes from the session, never from a request body. The launch switch works as in
the bot: while `launched` is false only the owner and accounts already in the crew get past "launching soon". Limits:
30 sign-ins a minute per network, 120 calls a minute per account, 20 watch edits, 3 join links and 5 claims a minute
per account; bodies up to 8 KB. Nothing logs `initData`, a token, a hash or a Telegram id. Tests:
`node crew/test/miniapp.test.mjs` (part of `npm run test:crew`; fake bot token). The edge Caddy needs a route for
`/app-api/*` to `leeway-crew:8791`, like `/api/crew/*`.

### Home feed and "Open in app" links (`lib/miniapp/home.mjs`, `lib/miniapp/links.mjs`)

| Route | What it does |
|---|---|
| `GET /app-api/home` | One answer for the Mini App home screen: `crew` (from `crew/me`), `alerts` (from `crew/alerts`: count, the 3 newest, each with an opaque `ref`), `console` (the Owner Console relay's metadata, when its relay is on), `daily` (Daily Break `today` and your board place, when that module is mounted). A section that is off answers `{state:'off'}`, one that fails `{state:'error'}`; the call still answers 200 |
| `GET /app-api/home/alert/<ref>` | One Wallet Watch alert of the signed-in member by its ref; 404 for anything else |

With `CREW_MINIAPP_LINKS=1` (off by default) Wallet Watch alerts, hourly-cap summaries, pass notices (activated,
grace, paused, recovered, ended, wallet moves), profile notices and agent alerts get one more button row, "Open in
app" (English, Chinese, Korean), to `https://t.me/<bot>/<CREW_MINIAPP_SHORT_NAME or app>?startapp=<param>`. The text of
the message and its other buttons do not change. `param` is a Mini App route: `home__a__<ref>` (one alert),
`crew__alerts`, `crew__pass`, `crew__profiles`, `console` (agent alerts, when `CREW_CONSOLE_RELAY=1`) or `home`. A
`ref` is the first 64 bits of HMAC-SHA-256 over the alert's watch id, chain, tx hash and log index, keyed from
`CREW_MINIAPP_SESSION_SECRET`: no address, Telegram id or text is ever in a link, and a ref resolves only among the
signed-in member's own alerts. `CREW_MINIAPP_BUTTON=web_app` uses an inline `web_app` button on `CREW_MINIAPP_URL`
instead (private chats only). Tests: `node crew/test/miniapp-home.test.mjs` (part of `npm run test:crew`).

With `CREW_MINIAPP_MENU=1` (off by default; `lib/miniapp/menu.mjs`) the way into the Mini App is always there: at
start the bot's default chat menu button (the button left of the message field in every private chat) becomes "Open
Leeway", a `web_app` button on `CREW_MINIAPP_URL` (default `https://leeway.icu/app/`), and `/start` in private chats
gets an "Open Leeway" button on top (English, Chinese, Korean; also when `/lang` shows `/start` again). Groups get
nothing new: Telegram allows `web_app` buttons in private chats only. The start reads `getChatMenuButton` first and
sets nothing when the button is already that one; a failed call is logged and the bot runs on. The URL must be plain
https on `leeway.icu` (or a subdomain); anything else is refused with a warning and the flag has no effect. Turn it
on only after the Mini App answers 200 at that URL. Without the flag the menu button stays the commands list.
Tests: `node crew/test/miniapp-menu.test.mjs` (part of `npm run test:crew`).

### Your Crew week: the weekly summary in the bot (`lib/digest`, `CREW_DIGEST=1`)

A weekly message for members who turn it on in the Mini App (More › Settings, or the card in Crew › Alerts). Off by
default: without `CREW_DIGEST=1` nothing is scheduled and the routes answer `503 digest_off`.

| Route | What it does |
|---|---|
| `GET /app-api/digest/settings` | `{ available, member, on, day, hourUtc, nextAt, lastSentAt }` |
| `POST /app-api/digest/settings` | `{ on: true \| false }`. Needs a member row (the account has started the bot): `409 not_member` otherwise; 10 changes a minute per account |
| `GET /app-api/digest/preview` | the lines of the last 7 days as plain text (`{ label, quiet, lines: [{ k, icon, label, text }] }`) |

What one message says, from data this service already has: Wallet Watch alerts of the week on the member's own
watches (by kind), the approval alerts among them (Allowance Guard), the Crew Pass state and days left (grace, or an
owner grant), Daily Break days played, best rank and streak, the burns of the week and the total (from
`site/token/burns.json`: counts and tokens only), and Radar cost-per-call changes of merchants the member watches when a
radar module is wired (`createCrewDigest({ radar })`, optional; no line without it). Never an owner's leeway-mcp
ledger (it never reaches this service), never a full address, never a value of the token. Bold title, one
blockquote list, an italic call to action; the "Open in app" buttons come from `CREW_MINIAPP_LINKS` (home, and this
week's alerts when there were some), none when links are off.

Schedule: `CREW_DIGEST_DAY` (mon..sun, default sun) at `CREW_DIGEST_UTC_HOUR` (0-23, default 17) UTC, covering the 7
days before that moment. Each member has a fixed offset of up to `CREW_DIGEST_JITTER_MIN` minutes (default 60) from a
hash of their opaque member id; messages leave one at a time, at most `CREW_DIGEST_RATE` a second (default 20, max 25)
and `CREW_DIGEST_MAX_PER_RUN` per one-minute pass (default 500). Once per member per week (the week key is the slot's
UTC date, kept in `crew.db`), at most once even across a crash (a send in flight counts as sent); a failed send is
tried up to 3 times that week; a 403 marks the member bot-blocked like Wallet Watch. A service that was down for more
than 24 hours after the slot skips that week. Turning it on after this week's slot starts with next week. Opt-ins live
in `digest_subs` (member id, when it was turned on, the last week sent); turning it off deletes the row, and `/delete`
erases it with the member (foreign key, `ON DELETE CASCADE`). Alerts are kept 7 days, so the first hour or so of a week
may already be gone when it is sent. Tests: `node crew/test/digest.test.mjs` (fake token, fake sender, fixed clock).

## Privacy and security

- Stored: the Telegram user id (= the private chat id), linked wallets (address, kind, time), the pass status from
  public chain data, watched wallets with their rules, alerts (7 days), Wallet Watch state (each watched wallet's
  last ETH balance and up to 50 recent recipients for 90 days, in `crew.db`), when Telegram reported the bot blocked, and
  the member's language (from their Telegram app, so notices arrive in it; also on a join code while it exists). Join codes as hashes and nonces, both deleted within
  two hours (the hourly clean-up removes them an hour after they expire). Nothing else: no name, username or IP address.
- The audit table uses a random member id only (never a Telegram id or an address; a filter strips anything that
  looks like one) and cannot be updated (trigger). Rows older than a year are deleted.
- `/delete`: the member, wallets, watches, alerts, codes, nonces and that member's audit rows, then `VACUUM` and a
  WAL checkpoint, so nothing is left in the files (the test byte-scans `crew.db` and `crew.db-wal`). The
  Transfer-log cache holds public chain data for every holder, not who linked what.
- Logs never contain a Telegram id, a wallet address or the bot token (tested). The bot token comes from
  `CREW_BOT_TOKEN` only; the service refuses a token of another Leeway bot.
- Never published: the member list, who holds what, who watches which wallet. `stats()` and `/crewstats` are counts.
- Agent alerts: the feed id and salt (never the secret; `CREW_ALERTS_FEED_KEY` is env only and never logged), alert
  text until Telegram accepts it (7 days at most), body hashes for 7 days. Never the member's server address, keys or
  ledger. Logs never contain alert text or a secret (tested). Burn payment records are kept (see above).
- Agent profiles are public by design: the names and the statement as signed, only the fields the owner chose to
  disclose. No Telegram id or member id in the files; the statement and names stay in `crew.db` only while the
  profile exists.
- `site/privacy.html#crew` says the same in plain words. No backups are configured; adding one means updating the
  privacy page (how long a deleted member can survive in a backup).

## Environment

| Variable | Default | |
|---|---|---|
| `CREW_BOT_TOKEN` | — | @LeewayProBot token (env only, never logged). Without it the API runs alone (no bot, no notices) |
| `CREW_BOT_USERNAME` | `LeewayProBot` | must match `config.json` and the bot behind the token (warned otherwise) |
| `CREW_PORT` / `CREW_HOST` | `8791` / `127.0.0.1` | |
| `CREW_DATA_DIR` | `community/crew/data` | `crew.db`, `cache/`; the buy feed's `buys.json` and `buys-media.json`; `probot-state.json` at the hand-over |
| `CREW_CONFIG` | `community/crew/config.json` | |
| `CREW_RPC_URL` | config `rpc` | Robinhood Chain RPC (balances, logs, ERC-1271) |
| `CREW_TRUST_PROXY`, `CREW_PROXY_SECRET`, `CREW_TRUSTED_PROXIES` | off | trusted-proxy rule (secret at least 24 characters) |
| `CREW_ALLOWED_ORIGINS` | `https://leeway.icu` | comma list |
| `CREW_ALLOW_LOCALHOST` | off | tests only |
| `CREW_OWNER_ID` | — | Telegram id (digits only, trimmed; anything else is ignored with a start-up warning) allowed to the owner commands and profile moderation; also the default `CREW_OPS_CHAT_ID` |
| `CREW_OPS_CHAT_ID` | `CREW_OWNER_ID` | Wallet Watch notices for the owner: a chain failing 15 minutes, curated-scope fallback, skipped blocks |
| `CREW_WATCH_RPC_BASE` | `https://base-rpc.publicnode.com` | optional paid Base RPC (https) that allows topic-only `eth_getLogs`: full coverage on Base. Secret if it holds a key |
| `CREW_WATCH_RPC_ROBINHOOD` | `https://rpc.mainnet.chain.robinhood.com` | Wallet Watch RPC for Robinhood Chain |
| `CREW_WATCH_CHAINS` | config `launchChains` | chains Wallet Watch polls |
| `CREW_WATCH_BLOCKLIST` | `community/crew/watch-blocklist.json` | see WATCH.md |
| `CREW_ALERTS_FEED_KEY` | — | agent alerts master key, at least 64 hex (`openssl rand -hex 32`); env only, never logged. Without it `/alerts` says agent alerts are off and the hook answers 404. Changing it revokes every feed |
| `CREW_LEDGER_KEY` | — | 64+ hex (`openssl rand -hex 32`): HMAC key of the agent alerts payment ledger chain. Set it before the first payment; without it the service warns |
| `CREW_PUBLIC_URL` | `https://leeway.icu` | base of the webhook URL shown by `/alerts` and of profile links |
| `CREW_PROFILES_DIR` | `<CREW_DATA_DIR>/public/agent` | where approved profiles are written: `<name>.json` and `badge/<name>.svg`, served as `leeway.icu/agent/` |
| `PROBOT_BUY_CHATS`, `PROBOT_BUY_MIN_ETH`, `PROBOT_BUY_SELLS`, `PROBOT_BUY_TEAM`, `PROBOT_BUY_GIF`, `PROBOT_BUY_BACKFILL_MINUTES`, other `PROBOT_BUY_*` | off | the live $LEEWAY buy feed, read under the bot-only service's names (probot/README.md, "Buy feed"); copied from `probot.env` at the hand-over. Its RPC is `CREW_RPC_URL` (`PROBOT_RPC_URL` is not read). Mapping: docs/OPS-DEPLOY.md 2a.8 |

Local run: `cd community && CREW_ALLOW_LOCALHOST=1 node crew/server.mjs` (API only), then
`curl http://127.0.0.1:8791/api/crew/health`.

---

## Deploy

One guide for the shared VPS: [docs/OPS-DEPLOY.md](../../docs/OPS-DEPLOY.md), part 2, "Crew Pass launch checklist". The
order is **the crew service first, then the site** (Leeway Ops is a separate service, part 3): the crew container (`CREW_BOT_TOKEN`, `CREW_PROXY_SECRET`, optional
`CREW_WATCH_RPC_BASE`), the community `node_modules` install, the Caddy `@crewapi` block and the static site's log
filter all come before `main` moves. Only on the owner's go, after the hands-on review and the red-team pass.

## What the owner still provides

- [ ] The `@LeewayProBot` token, entered at a hidden prompt into `/opt/leeway/crew/crew.env` only (docs/OPS-DEPLOY.md C3).
- [ ] `CREW_PROXY_SECRET` in `crew.env` and the edge site file; optionally `CREW_OWNER_ID`.
- [ ] Go for the deploy (M1 + M2 are integrated in M3; hands-on review and red team still open); the guide includes the leeway-web log filter.
- [ ] Decide on `CREW_WATCH_RPC_BASE` (a paid Base RPC for full coverage) or keep the curated Base scope.
- [ ] Publish the bot handle in the GitHub README and the pinned channel post (the site already shows it).
- [ ] Confirm or extend the exclusions (`community/supply/excluded.json`, `config.json` `excludedAddresses`).
- [ ] Later: a backup policy (and the matching privacy text), and whether to show live crew counts on the metrics page.
- [ ] Agent alerts: `CREW_ALERTS_FEED_KEY` in `crew.env` (generate once, keep it, back it up), and the go to switch the
      hosted relay on inside the crew service (the standalone Radar bot is not deployed as a hosted service).
- [ ] Agent profiles: `CREW_OWNER_ID` (only the owner can approve), the `leeway-crew-public` mount and the
      leeway-web Caddy block (docs/OPS-DEPLOY.md C6b), and a look at `profile-denylist.json`.
- [ ] Prices for the non-member burn-to-pay plans (`community/radar-bot/plans.json`), when wanted.
