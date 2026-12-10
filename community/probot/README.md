# @LeewayProBot: the public commands

The front door of the official Leeway bot: what anyone gets when they press Start, in a private chat or in a group.
Read-only: it stores nothing about users and needs no account. It runs in two ways:

- **Bot only** (`probot/bot.mjs`): just these commands, on Telegram long polling, without the Crew Pass service. This is
  how the bot comes online now. Runbook: [docs/OPS-DEPLOY.md, part 2a](../../docs/OPS-DEPLOY.md#2a-bot-only-leewayprobot-answers-without-crew-pass).
- **Inside the Crew Pass service** (`crew/server.mjs` passes them to `crew/bot.mjs`): the same `/start`, keyboard and
  commands next to `/crew`, `/watch` and the rest, so nothing changes for users when Crew Pass takes the token over.

```
community/probot/
  lib.mjs        links, the safety line, formatting, the cache helper, the /start keyboard
  sources.mjs    burns (chain), release (npm + GitHub, CHANGELOG fallback), Guard (store versions), the signed bounty round,
                 the Crew Pass launch switch; each cached and allowed to fail
  commands.mjs   the replies: { text, buttons }
  buys.mjs       the live $LEEWAY buy feed (off unless PROBOT_BUY_CHATS is set); loaded by both runners
  chatguard.mjs  the community chat guard (off unless PROBOT_GUARD_CHATS is set); loaded by both runners
  bot.mjs        the bot-only runner: long polling, groups, rate limits, buttons, heartbeat; CLI
  test/probot.test.mjs
  test/buys.test.mjs
  test/chatguard.test.mjs
```

Tests: `cd community && npm run test:probot` (offline: fake Bot API, fake chain RPC, fake npm, GitHub and ETH/USD; it runs
`test/probot.test.mjs`, `test/buys.test.mjs` and `test/chatguard.test.mjs`; `npm run test:chatguard` runs the last one). They cover
every command's reply, the keyboards and buttons, groups, rate limits, the never-first rule, failures of each source,
token-free logs, the polling offset and health, and the same commands inside the Crew Pass bot.

## Commands

| Command | Reply | Source |
|---|---|---|
| `/start` | welcome, what Leeway is, the safety line; buttons 🌐 Website · 📚 Docs · 🐛 Break Leeway (bounty) · 🔥 Burns · ⛵ Crew Pass · 💬 Community chat · 🐦 X | `/start burns` (and bounty, release, guard, faq, help) opens that command: deep links `t.me/LeewayProBot?start=burns` |
| `/burns` | total burned, % of total supply, number of burns, the latest burn with its Blockscout proof link | Robinhood Chain via `burns/snapshot.mjs readBurns` (the info module's reader), 5-minute cache; down: the last read, else `site/token/burns.json`, labelled; nothing: "couldn't read right now" |
| `/bounty` | the newest Break Leeway round: open / upcoming / closed, time left, prizes, points, scope, how to report privately | `community/bounty/rounds/round-N-program.json` verified against the owner key pinned in `bounty/config.json`; a file that does not verify is not quoted. Reports are never read or shown |
| `/release` | npm's latest leeway-mcp, its date and title, three "what's new" lines, `npx -y leeway-mcp@latest` | `registry.npmjs.org/leeway-mcp/latest`; "what's new" from the GitHub release `v<version>` if one exists, else `docs/releases/v<version>.md` ("## Highlights" bullets), else the `CHANGELOG.md` entry, each from the checkout or, when the checkout is older than the release, from `main` on GitHub; 15-minute cache; npm down: the last answer, labelled |
| `/guard` | what Leeway Guard is, Chrome and Firefox links, store versions; when the repo is ahead of the stores it says so | `site/metrics/latest.json` (written by the metrics bot) and `extension/manifest.json` |
| `/faq` | 7 short answers: what Leeway is, audits (none by a firm: internal red teams and the public bounty), keys, hardware wallets, bugs, the token's uses (access, burns, bounty; no holder rewards, no staking), where to follow | text |
| `/help` | the list | text |

The ⛵ Crew Pass button answers with a "coming soon" popup while `"launched"` in `community/crew/config.json` is false (read
each time it changes); once launched it links the Crew Pass page (inside the Crew Pass service: the `/crew` reply with the
join link). In bot-only mode the Crew Pass commands of the full bot (`/crew`, `/watch`, …) answer "coming soon".

## Buy feed (`buys.mjs`)

The Robinhood Chain community's buy bot does not show $LEEWAY buys, so @LeewayProBot can post them into the Leeway
community group. Factual market data only. **Off by default**: it runs only when `PROBOT_BUY_CHATS` lists group chat ids.
Enabling it on the live container: [docs/OPS-DEPLOY.md, 2a.8](../../docs/OPS-DEPLOY.md).

- **Animations** (`animations.mjs`, `assets/buy.mp4` and `assets/burn.mp4`, 640×640 silent H.264 loops of 2.5 s): each
  post goes out with `sendAnimation` and its HTML text as the caption. Buys get the gold "BUY" loop; a post whose buys are
  all the team's buy-and-burn gets the ember "BUY & BURN" loop (so it never looks like organic demand); sells get none.
  The first post of each file uploads it; Telegram's `file_id` is cached in `buys-media.json` next to `buys.json` (keyed
  by the file's sha256) and reused. **Long captions:** a caption over Telegram's 1024 characters (counted after the HTML
  is parsed; a 12-line batch is about 600) is posted as the plain text message, without the animation, so no detail is cut.
  **Failures:** any `sendAnimation` error falls back to the text message, so a buy is never lost; only a 429 is retried
  later instead (text would hit the same limit). `PROBOT_BUY_GIF=0` turns the animations off.
- **/ca** (and `/contract`, and a group message that is exactly "ca"): the token contract address in a code block, with
  Blockscout, chart and token page links. Once per 30 s per group, like every command.
- **One-shot backfill:** `PROBOT_BUY_BACKFILL_MINUTES=N` (default 0, off) posts, on the next start, the buys of the last N
  minutes that the feed did not already handle (deduplicated by trade key against `buys.json`), oldest first, one post
  every 3 s, at most 30 posts (above that the oldest go out as one batched message). `buys.json` records that it ran, so it
  never runs twice, even if the line stays. Remove the line from the env afterwards anyway.

- **Source:** Uniswap v4 `Swap` events of the Pons LEEWAY/ETH pool (pool id
  `0xd81560543a5221a49e12267ba4032fd05d58ba0bcd348156cecbbe0410084552`, currency0 native ETH, currency1 LEEWAY, hook
  `0xb496…65cc`) on the v4 PoolManager `0x8366a39cc670b4001a1121b8f6a443a643e40951`, read with `eth_getLogs` every 15 s.
  The amounts are the swapper's deltas: a **buy** is ETH into the pool (amount0 < 0) and LEEWAY out (amount1 > 0) **to an
  address**, taken from the LEEWAY `Transfer` logs of the same transaction (the sender when it gained LEEWAY, else the
  biggest gainer: a router that forwards is skipped). A swap whose LEEWAY never reached an address (a route or an
  arbitrage through another pool in the same transaction) is not a buy. Sells are posted only with `PROBOT_BUY_SELLS=1`.
- **Cursor:** blocks are read only with `PROBOT_BUY_CONFIRMATIONS` (2) blocks on top, from a cursor in
  `PROBOT_DATA_DIR/buys.json` that is written together with the post queue, so a restart neither replays nor skips. The
  first start begins at the chain head (nothing older is posted). If the cursor block's hash changes (a deeper reorg),
  the last 50 blocks are read again; posts are deduplicated by transaction and log index. Ranges are capped
  (`PROBOT_BUY_MAX_RANGE`, halved when the RPC refuses), and catching up runs a round a second.
- **Failures:** an RPC failure never throws; reads back off from 15 s up to 5 minutes and are logged at most every 5
  minutes. A post that fails stays queued (in the state file) and is retried; after an hour it is dropped and logged. Buys
  found more than `PROBOT_BUY_MAX_AGE_MIN` (60) minutes after they happened (a long pause) go to `/buys` only.
- **Team buys:** a buy sent by, or received by, the deployer wallet `0xeffb0d7e9c0bea93de231bbfdd3a76111ace2ad3` is the
  team's buy-and-burn. It is posted as **"🔥 buy & burn (team)"** with "not organic demand", or left out with
  `PROBOT_BUY_TEAM=hide`.
- **Message** (HTML, the owner's style): a bold first line with one emoji, a size bar (one emoji per 0.01 ETH, at most 15),
  then ETH spent, LEEWAY received, ~USD, the buyer's short address (Blockscout), the transaction (Blockscout), the market
  cap and a chart link (GeckoTerminal). "ETH spent" is the amount that went into the pool swap: the Pons hook fee and any
  router fee come on top (about 5% today). USD uses ETH/USD from Coinbase, else CoinGecko, cached 5 minutes; without a
  price the USD is left out. Market cap = pool price (the swap's `sqrtPriceX96`) × circulating supply, where circulating
  = 1,000,000,000 − the balance of `0x…dEaD` (read on chain, cached 10 minutes); left out when that read fails.
- **Limits:** buys under `PROBOT_BUY_MIN_ETH` (0.001) are not posted. Per chat, at most `PROBOT_BUY_BATCH_PER_MIN` (4)
  messages a minute: when more are waiting, they go out as one batched message (12 lines, then "and N more", with totals).
- **Where:** only the group ids in `PROBOT_BUY_CHATS` (negative numbers; positive user ids and @names are refused, so the
  feed can never DM). The runner checks the chat again before sending. The bot-only runner posts only while its Telegram
  polling works (a 409 Conflict means another process holds the token, and the feed pauses), so the two services never
  both post. `/buys` (the last 5 buys) exists only in those groups; elsewhere it is an unknown command (silence in groups).
  `/chatid` answers group admins only (creator, administrator, or an anonymous admin) with the chat's id, to set the
  feed up; for everyone else, and in private chats, it does not exist.
- **Honesty:** only swaps read from the chain, never a sample or simulated buy (the module has no code path that makes
  one). No predictions or hype words (the test scans every feed text). The feed is the one place where the bot shows
  prices and the word "buy". It is opt-in per group, and the rules below apply to everything else.
- **Both runners:** `createBuyFeedFromEnv()` is called by `bot.mjs` (bot-only) and by `crew/server.mjs` (Crew Pass, state in
  `CREW_DATA_DIR/buys.json`). The feed rides on the front door (`createPublicCommands({ buys })` → `front.buys`), so
  every runner that shares the front door serves `/buys` in the feed's groups.

## Chat guard (`chatguard.mjs`)

Protection for the community group (@leewaymcpchat) against the usual crypto-chat scams: fake admins, "support" links,
seed-phrase phishing and fake contract addresses. **Off by default**: it acts only in the group chats listed in
`PROBOT_GUARD_CHATS` (negative ids), and nowhere else. Enabling it on the live container:
[docs/OPS-DEPLOY.md, 2a.9](../../docs/OPS-DEPLOY.md). The bot must be a group **admin** to see ordinary messages (Telegram
sends a bot only commands and mentions otherwise) and needs the **Delete messages** right to delete; **Ban users** only for
`PROBOT_GUARD_RESTRICT=1`. Without a right it degrades: it warns instead of deleting, and never errors out.

| Check | What happens | Limit |
|---|---|---|
| Seed phrase or private key pasted in the group (text, caption or an edit) | deleted, from anyone (admins too); then "Never share a seed phrase or private key. Admins never DM first." which deletes itself after ~60 s. Without the delete right: a reply asking to delete it now | the warning once per 30 s per group; every such message is deleted |
| A 0x address that is not $LEEWAY, with CA / contract / token / buy in the same message | a reply with the real contract (the `/ca` text) and "Only trust the address from /ca or leeway.icu." Never deleted. Admins and staff are not answered | once per 2 minutes per group |
| A new member whose display name or username looks like staff (Leeway, admin, support, mod, team, official; case, homoglyphs, small caps, digits and spacing folded; Russian админ / поддержка / модератор / официальный) and who is not in `PROBOT_GUARD_STAFF` | a warning in the group (a reply to the join, with a tap-to-profile link, never the name itself) and a notice to `CREW_OWNER_ID` (if set). Never a ban. `PROBOT_GUARD_RESTRICT=1` also mutes them, with an "✅ Approve (admins)" button that restores the group's default permissions. Members added by an admin are not flagged. A member who joined in the last 24 h and renamed to such a name is flagged when they first post | 5 group warnings per 10 minutes per group; 10 owner notices an hour |
| Links (and @mentions) from a member who joined less than 24 h ago | deleted only when they match the built-in patterns: telegra.ph-style pages with a wallet / claim / airdrop lure; punycode or Unicode hosts that fold to "leeway"; one-letter misspellings of leeway; Leeway-branded hosts other than leeway.icu with a claim / airdrop / wallet lure, "leeway icu" in the name, or the .icu TLD; t.me accounts (and @mentions) that are Leeway-branded support / claim names or near copies of @leewaymcp, @leewaymcpchat, @LeewayProBot; `https://leeway.icu@other.site` (the user-name trick); a hidden link whose visible text is a Leeway-looking address but which opens another site; plus `PROBOT_GUARD_DENY` domains. Everything else stays | a short note, once a minute per group, deleted after ~60 s |
| Welcome | "Welcome to the Leeway community!" with /ca, leeway.icu, docs and "Admins never DM first. Leeway will never ask for your seed phrase." The previous welcome is removed | one per 5 minutes per group; joins in between are batched into the next one |

**Strictness (false positives).** Seed phrases: an exact 12/15/18/21/24-word run of BIP-39 English words with a valid
checksum (a label word or one trailing word around it is allowed); ordinary sentences rarely reach five dictionary words in
a row, and a 12-word run still has to pass a 4-bit checksum (8 bits for 24 words). Keys: 64 hex characters standing alone,
not inside a URL or a path; `0x` + 64 hex (how tx hashes look) only counts next to "private key" / "pk" / "secret key", and a
bare 64-hex does not count when the message talks about a tx, hash, block or explorer. Contract replies need both an
address other than $LEEWAY and the wording outside of links. Names: admin / support / official / moderator at the start
or end of a word ("LeewayAdmin", not "badminton"; "supporter" is fine), mod / team / staff as whole words only. Links: only
from members whose join the guard saw in the last 24 h (`PROBOT_GUARD_LINKS=all` for everyone), and only on the patterns
above. Admins, anonymous admins, the linked channel's automatic forwards and `PROBOT_GUARD_STAFF` are never answered or
deleted, except for a seed phrase or key, which is deleted from anyone.

**Admin commands** (group admins and anonymous admins only; the runner checks with getChatMember): `/guard status` (state,
the bot's rights, the checks, counters since start), `/guard on` / `/guard off` (this process only: on restart
`PROBOT_GUARD_CHATS` decides again; `on` is refused in chats that are not listed), and `/warn` as a reply to a message (a
warning as a reply to it; the `/warn` itself is removed). For anyone else `/guard status` is the usual `/guard` reply (Leeway
Guard, the browser extension) and `/warn` is silence. Both count against the per-user command limit.

**Privacy.** Message text is never logged or stored: log lines carry a keyed hash (a random key per process) of the text,
the user id and the link host. Nothing is written to disk. In memory: counters, rate-limit clocks, a 5-minute admin cache
and, for 24 h, a keyed hash of (chat, member) with the join time, for the "joined less than 24 h ago" rule. A restart
forgets all of it (members who joined before the restart then count as long-time members).

**Never a DM.** Everything goes through one gate in `chatguard.mjs`: group methods (sendMessage, deleteMessage,
getChatMember, restrictChatMember, getChat, editMessageReplyMarkup) only in a chat listed in `PROBOT_GUARD_CHATS`; the
only private message is the impersonation notice to `CREW_OWNER_ID`. It never bans or kicks.

**Both runners.** `createChatGuardFromEnv()` is called by `bot.mjs` (bot-only) and by `crew/server.mjs` (Crew Pass, the same
`PROBOT_GUARD_*` names). The guard rides on the front door (`createPublicCommands({ chatGuard })` → `front.chatGuard`), and
the Crew Pass bot hands its group updates to the front door's handler, so the group sees no change at the hand-over. With
the guard on, the runner also asks Telegram for `edited_message` and `chat_member` updates (joins in big groups often come
only as `chat_member`), and runs the guard's clock every 5 s (the batched welcome, removing its own warnings).

| Env | Default | |
|---|---|---|
| `PROBOT_GUARD_CHATS` | none (off) | group chat ids, comma-separated (negative numbers only; a user id is refused) |
| `PROBOT_GUARD_STAFF` | none | Telegram user ids of the team: staff-like names allowed, and never answered or link-checked |
| `PROBOT_GUARD_RESTRICT` | off | `1` = mute a staff-like new member until an admin taps Approve |
| `PROBOT_GUARD_LINKS` | `new` | `new` (members who joined < `PROBOT_GUARD_NEW_HOURS` ago), `all`, or `off` |
| `PROBOT_GUARD_NEW_HOURS` | `24` | 1 to 720 |
| `PROBOT_GUARD_DENY` | none | extra domains whose links are deleted (and their subdomains) |
| `PROBOT_GUARD_WELCOME` / `PROBOT_GUARD_CA` / `PROBOT_GUARD_NAMES` | on | `0` turns that check off |
| `CREW_OWNER_ID` | none | the owner's numeric Telegram id: impersonation notices (the owner must have pressed Start in the bot) |

## Rules

- No prices, no "buy", no promise of returns in the public commands. The token is described by its uses only (the test
  scans every reply). The opt-in buy feed above is the exception: market numbers only, only in its configured groups.
- Never first: the only `sendMessage` call answers an update, in that update's chat (in groups, as a reply). No
  broadcasts, no DMs, no greeting when added to a group. The exceptions are the buy feed, which posts only to the group
  chats listed in `PROBOT_BUY_CHATS` (through the same single call site), and the chat guard, which acts only in the group
  chats listed in `PROBOT_GUARD_CHATS` (its own gate) and may notify `CREW_OWNER_ID` about a staff-like new member.
- Never asks for a seed phrase, a key or a payment; `/start` and `/faq` say that admins never DM first. A private message
  that looks like a seed phrase or a private key gets a warning to delete it; its text is never logged.
- Groups: commands (`/burns`, `/burns@LeewayProBot`; a command for another bot is ignored) and mentions only; unknown
  commands and chatter get silence; messages older than 15 minutes (a backlog after a restart) are not answered.
- Limits: 6 commands or button presses a minute per user (private chats get one "too many" warning, groups nothing);
  10 replies a minute per group; the same command or button in the same group once per 30 seconds; 600 replies a minute
  in all.
- Links only to leeway.icu, the GitHub repository, npm, the two extension stores, Blockscout and the official Telegram and
  X accounts. The community chat link must equal `data-community-chat` in `site/index.html` (a test compares them).
- The token is read from `PROBOT_TOKEN` only, refused when it belongs to another bot (getMe) or equals another Leeway bot
  token in the environment, and redacted from every log line. Logs never contain message texts or user ids.

## Running it

```sh
PROBOT_TOKEN=<from the server env only> node probot/bot.mjs     # long polling
PROBOT_HEARTBEAT=/tmp/probot.alive node probot/bot.mjs --health   # exit 0 when it polled in the last 3 minutes
```

| Env | Default | |
|---|---|---|
| `PROBOT_TOKEN` | (required) | the @LeewayProBot token |
| `PROBOT_USERNAME` | `LeewayProBot` | getMe must match |
| `PROBOT_DATA_DIR` | memory only | keeps `state.json` (the polling offset) |
| `PROBOT_HEARTBEAT` | none | file touched after each poll, for `--health` |
| `PROBOT_SET_MENU` | on | `0` keeps the current command menu (otherwise setMyCommands with the seven commands at start) |
| `PROBOT_RPC_URL` | the public Robinhood Chain RPC | for `/burns` and the buy feed |
| `PROBOT_BUY_CHATS` | none (feed off) | group chat ids for the buy feed, comma-separated (negative numbers only) |
| `PROBOT_BUY_MIN_ETH` | `0.001` | smaller buys are not posted |
| `PROBOT_BUY_CONFIRMATIONS` | `2` | blocks on top before a block is read |
| `PROBOT_BUY_SELLS` | off | `1` also posts sells |
| `PROBOT_BUY_TEAM` | `label` | `hide` leaves the team's buy-and-burn buys out |
| `PROBOT_BUY_BATCH_PER_MIN` | `4` | messages a minute per chat before buys are batched |
| `PROBOT_BUY_POLL_SEC` | `15` | seconds between reads |
| `PROBOT_BUY_MAX_RANGE` | `10000` | blocks per `eth_getLogs` call (about 17 minutes of chain) |
| `PROBOT_BUY_MAX_AGE_MIN` | `60` | buys found later than this after they happened go to `/buys` only |

Outbound HTTPS: `api.telegram.org`, `rpc.mainnet.chain.robinhood.com`, `registry.npmjs.org`, `api.github.com`, `raw.githubusercontent.com`,
and with the buy feed on `api.coinbase.com` and `api.coingecko.com` (ETH/USD). The
container (`deploy/leeway-probot/`) runs read-only, without capabilities, on no shared network and with no port.

## Owner decisions

- [ ] Chat guard in the community group: the go to enable it (docs/OPS-DEPLOY.md 2a.9), the team's Telegram ids for
      `PROBOT_GUARD_STAFF`, and whether to mute staff-like newcomers (`PROBOT_GUARD_RESTRICT=1`) or only warn.

- [ ] Whether the bot joins the community chat (BotFather `/setjoingroups`; keep `/setprivacy` on).
- [ ] The BotFather description texts (docs/telegram/BOT.md) still describe Crew Pass perks; they can stay for the soft
      launch or be shortened to the public commands until Crew Pass is live.
