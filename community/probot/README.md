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
- **Dev fee:** the Pons hook takes 4% of every trade in ETH (of the ETH paid on a buy, of the ETH out of the pool on a
  sell) and logs it in the same transaction (hook event `0xc532c43b…`, topic1 = the pool id, data = `[0, hook fee 1%,
  creator tax 3%]`). The creator (the deployer) is credited the creator tax plus the hook fee minus the protocol's 30% of
  it: about 3.7% of the trade. Checked over the pool's whole history on 2026-12-12: the hook's 237 sweeps (event
  `0x2f3c4357…`, `[protocol, 0, creator, 0]`) each paid out exactly the fee events since the previous one with that split,
  and the fee vault `0xbb7c…e95c` credited the deployer exactly the creator part (4.6331 ETH; 4.5655 ETH claimed, the rest
  is its `balanceOf`). Each post shows, after "Spent" (sells: after "Got"),
  **"🧑‍💻 Dev fee: ≈ $3.73 (0.00186 ETH) · 3% tax + 0.7% hook share"**, and "Spent" is what the buyer paid, the 4% pool fee included: dollars first at today's cached ETH/USD (ETH only without a price);
  the percentage is computed from the event (dev fee ÷ (ETH into the pool + fee); a sell: ÷ ETH out of the pool) and left
  out when one transaction both buys and sells. A team buy-and-burn shows it too, "paid by the team wallet to itself"
  (the deployer pays the fee and is credited most of it back). It is read from the receipt the feed already fetches (no
  extra RPC call per buy); no fee event, no line (never estimated). A batch shows the total of its trades (only when every
  trade's fee event was read), with the team's own part named; `/buys` adds "dev fee" per line. The USD is the ETH
  amount valued at today's ETH price (the cached price at the time of the post), marked "≈", not the price at the moment
  of the trade. A fee event with a non-zero first word (a part whose recipient is not known) gives no line. The 30%
  protocol share is a constant (`PROTOCOL_SHARE_BPS`) checked against the sweeps on 2026-12-12; if Pons changes the split,
  update it.
- **Limits:** buys under `PROBOT_BUY_MIN_ETH` (0.001) are not posted. Every buy is its own message. Per chat, at most `PROBOT_BUY_BATCH_PER_MIN`
  (18) messages a minute: when more are waiting, the rest go out in the next minute, oldest first. With `PROBOT_BUY_BATCH=1`
  they go out instead as one batched message (12 entries, then "and N more", with totals).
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

**Recommended start: warn-only for the first week.** Leave `PROBOT_GUARD_RESTRICT` unset (nobody is muted) and
`PROBOT_GUARD_LINKS` at `new`, read `/guard status` and the owner notices for a week, add the team (and the linked
channel, if it is not linked in the group settings) to `PROBOT_GUARD_STAFF`, and only then consider
`PROBOT_GUARD_RESTRICT=1` or `PROBOT_GUARD_LINKS=new-strict`.

**Who the sender is.** A member (`from`), or, for a post sent "as a channel", that channel (`sender_chat`): its links,
addresses and title are checked like a new member's. Trusted (never answered or link-checked): group admins, an anonymous
admin (posting as the group), the group's linked channel (its automatic forwards, and posts sent as it), and
`PROBOT_GUARD_STAFF` ids (members, or channels as `-100…`). Real bots are skipped.

| Check | What happens | Limit |
|---|---|---|
| Seed phrase or private key (text, caption, an edit, a poll, a quote) | deleted, from anyone (admins too); then "Never share a seed phrase or private key. Admins never DM first." which deletes itself after ~60 s. Without the delete right: a reply asking to delete it now. A 64-hex from an admin, staff or the linked channel (release checksums) gets a short note instead of a delete; so do a bare `0x` + 64-hex alone and a seed with one word wrong or missing | the warning once per 30 s per group; every such message is deleted |
| A 0x address that is not $LEEWAY, with contract wording (CA, contract, migration, v2; token / buy / ape / address / Leeway unless the message is about someone's own wallet or a transfer; Cyrillic СА, "C A", c0ntract, контракт; invisible characters and a line break inside the address are undone), also in an edit | a reply with the real contract (the `/ca` text) and "Only trust the address from /ca or leeway.icu." Never deleted. Admins and staff are not answered | once per address per 2 minutes, 6 per 10 minutes per group |
| A new member (or a channel posting) whose name looks like staff (Leeway, admin, support, mod, team, official; homoglyphs folded with the TR39 Latin-target confusables before lower case, right-to-left overrides read both ways, 1-2 letter fragments joined; Russian админ / поддержка / модератор / официальный), not in `PROBOT_GUARD_STAFF` | a warning in the group (a reply, with a tap-to-profile link, never the name itself) and a notice to `CREW_OWNER_ID`. Never a ban. A long-time member who posts with "Leeway + a staff word" gets the same (no mute). `PROBOT_GUARD_RESTRICT=1` also mutes, but only a **strong** name ("Leeway + a staff word", or a near copy of @leewaymcp / @leewaymcpchat / @LeewayProBot): first the warning with an "✅ Approve (admins)" button is posted, then the mute (24 h at most, `until_date`); if the warning cannot be posted, nobody is muted. Weak names (Leeway Fan, Team Rocket, Mod Sam) are only warned about. Members added by an admin are not flagged | 5 warnings at once per 10 minutes per group, the rest in one batched warning a minute (up to 10 members, with their Approve buttons); 10 owner notices an hour, the rest in a "+N more" digest every 5 minutes |
| Links, buttons and @mentions from a member who joined less than 24 h ago, or from a channel | deleted when they match the built-in patterns: punycode / homoglyph / one-letter look-alikes of leeway.icu; Leeway-branded hosts with a lure, "leeway icu" or the .icu TLD; hosts made of two or more lure words (claim-airdrop-rewards.xyz); telegra.ph pages with a lure; `https://leeway.icu@other.site`; a hidden link or a button whose visible text is a Leeway address but which opens another site; t.me and `tg://resolve` links and @mentions (also "@ name", "DM name", `t[.]me/name`, fullwidth ＠) of Leeway-branded support names or near copies of the official ones; a redirect (google.com/url?q=, any `?url=https://…`) to any of these; `PROBOT_GUARD_DENY` domains. For new members also: link shorteners, raw IP addresses, IPFS gateways, a lure word on a throwaway TLD or free hosting, any Leeway-branded host other than leeway.icu, telegra.ph pages about Leeway. Inline buttons (url, login_url, web_app) count. `PROBOT_GUARD_LINKS=new-strict`: every link of a new member except leeway.icu, the official Telegram accounts and invite, the GitHub repo, the npm package and the official X account | a short note, once a minute per group, deleted after ~60 s |
| Welcome | "Welcome to the Leeway community!" with /ca, leeway.icu, docs and "Admins never DM first. Leeway will never ask for your seed phrase." The previous welcome is removed | one per 5 minutes per group; joins in between are batched into the next one |

**Strictness (false positives).** Seed phrases: a run of BIP-39 English words is checked at every offset for every size
(12/15/18/21/24) for a valid BIP-39 checksum or an Electrum seed version, but a window inside a longer run counts only
when the run is at most 2 words longer, when it starts the run (or follows a label such as "seed phrase") with at most 4
words after it, when it ends the run with at most 4 words before it, or when line breaks, numbering or punctuation set
it off. Words written as their first 4 letters and homoglyph letters are read too. Random 12-14 dictionary-word lists
still trip the 4-to-8-bit checksum about 12% of the time (as before); random 20-40-word lists about 1%; ordinary prose
almost never has 12 dictionary words in a row. Keys: a base58check WIF / xprv, a Solana secret key whose ed25519 pair
checks out, a 64-byte key array, or 64 hex characters standing alone (not in a real link, not a `sha256sum` line, not in
a code block); a bare 64-hex does not count when the message talks about a tx, hash, checksum, digest, salt, merkle,
nonce, keccak, a transfer or a public key, and "key" / "private key" wins over those. Contract replies need an address
other than $LEEWAY and the wording outside of links. Names: admin / support / official / moderator at the start or end
of a word ("LeewayAdmin", not "badminton", "unofficial" or "Supportov"), mod / team / staff as whole words; "Lee Wayne"
and "Ashlee Wayland" are not joined into "leeway". Links: only from members whose join the guard saw in the last 24 h
and from channels (`PROBOT_GUARD_LINKS=all`: everyone, with the new-member-only patterns still limited to new members).

**Admin commands** (group admins and anonymous admins; the runner checks with getChatMember): `/guard status` (state, the
bot's rights, the checks, counters since start), `/guard muted` (who the guard muted, hours left, an Approve button each),
`/guard on`, `/guard off`, and `/warn` as a reply to a message (a warning as a reply to it; the `/warn` itself is removed).
`/guard off` needs the group owner or an admin with "Delete messages" or "Ban users" (checked fresh; an anonymous admin
is asked to send it as themselves), lasts 60 minutes (the guard turns itself back on; `/guard on` sooner; a restart also
turns it on), and the owner gets a notice with who turned it off and until when (and when it is back on). Approve works
only for a member the guard muted and who is still muted (a member banned by hand since is left alone), and only for the
owner or an admin with "Ban users". A promotion or demotion (a `chat_member` update) clears the admin cache at once. For
anyone else `/guard status` is the usual `/guard` reply (Leeway Guard, the browser extension) and `/warn` is silence.

**Privacy.** Message text is never logged or stored: log lines carry a keyed hash (a random key per process) of the text,
the sender id and the link host. With a data dir (`PROBOT_DATA_DIR`, `CREW_DATA_DIR`) the guard keeps `chatguard.json`
there (mode 600): keyed hashes of (chat, member) with the join time (24 h, for the "joined less than 24 h ago" rule, so a
restart does not make new members old), keyed hashes of the members it muted with the mute's end (24 h, so Approve still
works after a restart), and the message ids of its own warnings still to delete (removed at the next start). The hash key
is in the same file. In memory only: counters, rate-limit clocks, the admin cache, and the user ids of members it muted
(for `/guard muted`; after a restart it shows only how many).

**Never a DM.** Everything goes through one gate in `chatguard.mjs`: group methods (sendMessage, deleteMessage,
getChatMember, restrictChatMember, getChat, editMessageReplyMarkup, editMessageText) only in a chat listed in
`PROBOT_GUARD_CHATS`; the only private messages are the notices to `CREW_OWNER_ID` (staff-like names, `/guard off|on`, the
digest). It never bans or kicks.

**Known limits.** A seed split over two messages, non-English BIP-39 word lists and seeds inside documents are not read;
a bare 64-hex from a member (a txid with no words around it) is still deleted, because it may be a key. Scammers who only
DM members and never post are invisible to the bot: keep "Admins never DM first" pinned and consider hiding the member list.

**Both runners.** `createChatGuardFromEnv()` is called by `bot.mjs` (bot-only, state in `PROBOT_DATA_DIR`) and by
`crew/server.mjs` (Crew Pass, the same `PROBOT_GUARD_*` names, state in `CREW_DATA_DIR`). The guard rides on the front
door (`createPublicCommands({ chatGuard })` → `front.chatGuard`), and the Crew Pass bot hands its group updates to the
front door's handler, so the group sees no change at the hand-over. With the guard on, the runner also asks Telegram for
`edited_message` and `chat_member` updates (joins in big groups often come only as `chat_member`), and runs the guard's
clock every 5 s (the batched welcome and warnings, the owner digest, removing its own warnings, the end of `/guard off`,
saving the state file).

| Env | Default | |
|---|---|---|
| `PROBOT_GUARD_CHATS` | none (off) | group chat ids, comma-separated (negative numbers only; a user id is refused) |
| `PROBOT_GUARD_STAFF` | none | the team's Telegram user ids, and channel ids (`-100…`): staff-like names allowed, never answered or link-checked, a 64-hex gets a note instead of a delete |
| `PROBOT_GUARD_RESTRICT` | off | `1` = mute a strong staff-like new member (24 h at most) until an admin taps Approve. Recommended only after a warn-only week |
| `PROBOT_GUARD_LINKS` | `new` | `new` (members who joined < `PROBOT_GUARD_NEW_HOURS` ago, and channels), `new-strict` (their links are deleted unless official), `all`, or `off` |
| `PROBOT_GUARD_NEW_HOURS` | `24` | 1 to 720 |
| `PROBOT_GUARD_DENY` | none | extra domains whose links are deleted (and their subdomains) |
| `PROBOT_GUARD_WELCOME` / `PROBOT_GUARD_CA` / `PROBOT_GUARD_NAMES` | on | `0` turns that check off |
| `CREW_OWNER_ID` | none | the owner's numeric Telegram id: notices (the owner must have pressed Start in the bot) |

## Rules

- No prices, no "buy", no promise of returns in the public commands. The token is described by its uses only (the test
  scans every reply). The opt-in buy feed above is the exception: market numbers only, only in its configured groups.
- Never first: the only `sendMessage` call answers an update, in that update's chat (in groups, as a reply). No
  broadcasts, no DMs, no greeting when added to a group. The exceptions are the buy feed, which posts only to the group
  chats listed in `PROBOT_BUY_CHATS` (through the same single call site), and the chat guard, which acts only in the group
  chats listed in `PROBOT_GUARD_CHATS` (its own gate) and may notify `CREW_OWNER_ID` (staff-like names, `/guard off`).
- Languages: every answer is in the language of the user it answers (Telegram's `from.language_code`: zh* -> Simplified
  Chinese, ko* -> Korean, anything else -> English; in groups, the sender's), read from the update and never stored.
  Texts: `i18n.mjs` and `i18n/` (docs/telegram/BOT.md "Languages"); the menu is set in all three languages at start.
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
| `PROBOT_BUY_BATCH_PER_MIN` | `18` | messages a minute per chat; above it the rest wait for the next minute |
| `PROBOT_BUY_BATCH` | off | `1`: above the limit, the waiting buys go out as one batched message instead of waiting |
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
