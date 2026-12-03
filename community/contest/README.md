# Leeway contest: first $LEEWAY tokens

A Telegram giveaway with a draw that anyone can reproduce from public data. It has three parts:

- `bot.mjs` collects entries over Telegram (private chats only).
- `draw.mjs` re-checks channel membership after close, freezes the list, commits to a future Robinhood Chain block, then draws and verifies.
- The payout manifest goes to `community/rewards/pay.mjs`.

Nothing here sends a transaction. The only dependency is viem, used for address checks.

```
community/contest/
  config.json         contest settings (dates, prize and winners are PLACEHOLDERS)
  lib.mjs             canonical JSON, SHA-256, atomic writes, hash-chained log, draw math
  bot.mjs             Telegram bot core (long polling, rate limit, dispatch); feature modules plug in
  commands.mjs        contest commands as a bot module (other modules: ../quests, ../bounties, ../holders, ../info, each in bot-module.mjs)
  draw.mjs            recheck | commit | draw | verify
  test/contest.test.mjs
  data/<id>/          gitignored: entries.json, state.json, events.jsonl, entries-public.json, commit.json, winners.json
site/contest/         public, written by the tools: status.json, entries-public.json, commit.json, winners.json
```

Tests: `cd community && npm install && npm run test:contest`

---

## Rules template (owner: review the legal wording before publishing)

> **PLACEHOLDERS:** the dates, number of winners and prize below come from `config.json`. The owner sets them.

**Leeway "first $LEEWAY tokens" giveaway**

1. **Organizer.** The Leeway open-source project (MIT), Telegram channel @leewaymcp.
2. **Dates.** Entries open **[opensAt, UTC]** and close **[closesAt, UTC]**. The organizer may close entries early and will announce it in @leewaymcp.
3. **Prize.** **[winners]** winners each get **[prizeTokens] $LEEWAY** (token `0x5be29ba60b02e87e50c50b7a75b28cba204ab986`, Robinhood Chain, chain ID 4663). The tokens are sent to the wallet entered. The prize has no cash value and cannot be exchanged or transferred.
4. **Eligibility.** You must be a member of @leewaymcp **when you enter and when entries close**. Membership is checked again for every entrant right after entries close, and anyone who has left is removed before the list is frozen. You must also be old enough, and allowed under the laws where you live, to take part in a free promotion and to receive crypto tokens. Team members are not eligible. Void where prohibited.
5. **How to enter.** Join @leewaymcp. Then send `/enter 0xYourWallet` to the contest bot in a private chat. The wallet must be one you control on Robinhood Chain. Do not use an exchange deposit address. Burn, pool and project addresses are refused. An entry counts when Telegram shows it was sent before the close time.
6. **One entry per person.** Each Telegram account may enter once, and a wallet can be registered by only one account. You can change your wallet until entries close, and your original entry time is kept. If we find several accounts run by one person, or other automated or fraudulent entries, we may disqualify them before the draw. Any such removal happens before the list is published and committed.
7. **No purchase necessary.** You do not need to buy, hold or trade anything to enter or to win.
8. **How winners are drawn.** The draw uses the public, verifiable method described below. Every entry has an equal chance, and a wallet can win only once.
9. **How winners are paid.** Winning wallets are published on leeway.icu and in @leewaymcp. Tokens are sent on-chain to those wallets within **[N] days** of the draw. The organizer pays the gas.
10. **Safety.** The team **never DMs you first**. We never ask for a seed phrase, a private key, a payment or a "verification" transaction. Anyone who does is a scammer.
11. **Privacy.** The bot stores your Telegram user id and username only to stop abuse. These are never published. The public list holds wallet addresses only.
12. **Taxes and changes.** Winners are responsible for any taxes. If something outside our control stops the contest from running fairly, the organizer may change or cancel it and will announce this publicly.

---

## Why the draw is provably fair

The idea is to commit first and reveal second. The randomness comes from a block that does not exist yet when we commit.

1. **Freeze.** When entries close, `draw.mjs commit` builds `entries-public.json`:
   `{ contest, closedAt, count, wallets }`, where `wallets` is a sorted, de-duplicated list of lowercase addresses. It contains no Telegram data.
2. **Commit.** First `listHash = SHA-256(canonical JSON of that file)`. Canonical JSON means keys sorted recursively and no whitespace, the same convention as the Leeway proof ledger in `server/src/policy.js`. Then the published commitment binds the list **and every draw parameter**:
   ```
   commitHash = SHA-256(canonical({ contest, listHash, drawBlock, confirmations, winners,
                                    prizeTokens, token, decimals, chainId }))
   ```
   All of these fields are in `commit.json`. `drawBlock` is a Robinhood Chain block about an hour in the future. Changing the block, the number of winners or the prize changes `commitHash`, so an announced hash can never be reused for a re-roll. The commit is also logged in `events.jsonl`.
3. **Announce.** The owner posts `commitHash`, `drawBlock` and the two files publicly **before `drawBlock` is produced**. From then on, nobody can add, remove or swap a wallet, or change the block, winners or prize, without changing `commitHash`.
4. **Draw.** Once `drawBlock` has `confirmations` blocks on top of it, the draw computes:
   - `seed = SHA-256( 32 bytes of commitHash ‖ 32 bytes of blockhash(drawBlock) )`
   - PRNG: SHA-256 counter mode. Block *i* is `SHA-256(seed ‖ uint64-big-endian(i))`. The output is read as big-endian uint32 values.
   - `below(n)`: rejection sampling. Draw `u`, reject it if `u ≥ ⌊2³²/n⌋·n`, otherwise return `u mod n`. This removes modulo bias.
   - Fisher–Yates over the sorted wallet list: for `i = n−1 … 1`, set `j = below(i+1)` and swap `a[i]` with `a[j]`.
   - The winners are the first `min(winners, n)` wallets. If there are fewer entries than winners, everyone wins.
5. **Verify.** Anyone can download `entries-public.json` and `commit.json` and run:
   ```
   cd community && npm install
   node contest/draw.mjs verify --entries entries-public.json --commit commit.json --public winners.json \
     --commit-hash <the hash the owner announced>
   ```
   This reads `blockhash(drawBlock)` from the public RPC and recomputes everything: `listHash`, `commitHash` from the bound parameters, the comparison against the announced hash, the seed and the winners. It exits non-zero on any mismatch. The method is short enough to re-implement in any language from the description above.

**Honest limits**

- **Centralized sequencer.** Robinhood Chain is an Arbitrum Orbit L2 with a centralized sequencer. A future block hash is hard to predict, and in practice nobody outside the sequencer can influence it. It is still **not trustless**: in theory, the sequencer operator could choose transaction ordering to grind a block hash. We rely on the operator not colluding with a contest entrant, which is a reasonable assumption for a small giveaway. A trustless draw would need a VRF or a multi-party commit-reveal.
- **The owner controls the list before the commit.** For example, the owner removes abusive accounts at this stage. Once the commit is announced, the list cannot change without detection. The commit refuses to run twice. `--force` exists only to fix a commit that was never announced, and it refuses once the old `drawBlock` exists. A forced commit gets a new `commitHash` and is logged as `forced` in `events.jsonl`. Anyone checking should make sure the announced `commitHash` was posted before `drawBlock`'s timestamp, and pass it to `verify --commit-hash`.
- **Channel membership is checked at entry and once more right after close** (`draw.mjs recheck`). It cannot be enforced after the commit.

### Block time and N

Measured on Robinhood Chain mainnet on 2026-12-03:

| sample | seconds per block |
|---|---|
| last 100,000 blocks | 0.1009 |
| last 1,000,000 blocks | 0.1037 |
| last 5,000,000 blocks | 0.1091 |

That is roughly 9.5 to 10 blocks per second, so one hour is about 36,000 blocks.

`commit` re-measures the rate at commit time over the last `draw.sampleBlocks` blocks (default 100,000) and sets `N = ceil(draw.delaySeconds / secondsPerBlock)`. The default `delaySeconds` is 3900, a 65-minute target that leaves a margin, which gives N ≈ 38,700 at 0.1 s per block. The sequencer produces a block at most every 100 ms or so, so the chain cannot run much faster than measured. If activity drops and blocks slow down, the draw just happens later.

You can set `draw.blocks` to use a fixed N instead. `draw.confirmations` defaults to 100, about 10 seconds.

---

## Owner runbook

**Environment**

| var | what |
|---|---|
| `CONTEST_BOT_TOKEN` | bot token from @BotFather (secret; the bot reads it from env only and never logs it) |
| `CONTEST_OWNER_CHAT_ID` | your numeric Telegram user id; enables /stats /close /export |
| `CONTEST_CONFIG` | optional path to another config file |
| `CONTEST_DATA_DIR` | optional data dir (default `contest/data/<id>`) |
| `CONTEST_SITE_DIR` | optional site dir for status.json (default `site/contest`, `none` disables) |

The bot must be an **admin of @leewaymcp**. Otherwise `getChatMember` cannot see members.

**Steps**

1. Set the dates, `winners` and `prizeTokens` in `config.json`. Publish the rules page (`rulesUrl`) and announce the contest.
2. `cd community && npm install`
3. Start the bot: `CONTEST_BOT_TOKEN=… CONTEST_OWNER_CHAT_ID=… node contest/bot.mjs`
4. While the contest runs, send `/stats` to the bot to see the number of entries.
5. Entries close automatically at `closesAt`. Send `/close` to close early (this also updates `site/contest/status.json`). Optionally run `/export` to preview the public list and its SHA-256.
6. Run `CONTEST_BOT_TOKEN=… node contest/draw.mjs recheck`. It calls `getChatMember` for every entrant and removes anyone who left the channel, plus any wallet on the exclusion list. Each removal is logged in `events.jsonl`. If any check errors, nothing changes; run it again. `commit` refuses until a recheck has run after close.
7. Optionally remove abusive entries from `data/<id>/entries.json`. Do this **before** the commit, and record why.
8. Run `node contest/draw.mjs commit`. This writes `entries-public.json` and `commit.json` to `data/<id>/`, copies them to `site/contest/`, adds `commitHash` and `drawBlock` to `site/contest/status.json`, and logs the commit.
9. **Announce now** in @leewaymcp and on X: `commitHash`, `drawBlock`, the estimated draw time, and links to the two files on the site. Do this before the draw block arrives.
10. After `drawBlock` plus the confirmations, run `node contest/draw.mjs draw`. This writes:
   - `data/<id>/winners.json`, the payout manifest
   - `site/contest/winners.json`, the public winners
   - `drawnAt` (the draw block's timestamp) in `site/contest/status.json`
11. Run `node contest/draw.mjs verify --commit-hash <announced>`. It must print `OK`. Then publish the site files and announce the winners.
12. Pay using the manifest: `node community/rewards/pay.mjs data/<id>/winners.json` (see that tool's README for dry-run and signing). Afterwards, post the transaction hashes.

**Payout manifest** (`data/<id>/winners.json`), the shared schema accepted by `community/rewards`:

```json
{ "kind": "contest", "id": "first-tokens", "token": "0x5Be2…B986", "chainId": 4663, "decimals": 18,
  "total": "<wei>", "recipients": [ { "address": "0xChecksummed", "amount": "<wei>" } ],
  "meta": { "commitHash": "…", "drawBlock": 0, "blockHash": "0x…", "seed": "…", "entries": 0,
            "winners": 0, "prizeWei": "<wei per winner>" },
  "prevManifest": "000…0", "manifest": "<sha256 of canonical JSON without manifest>" }
```

`pay.mjs` requires `meta.prizeWei`, `meta.winners` and `meta.drawBlock`. It refuses unless `total == prizeWei × recipients`, and it scans treasury Transfer logs starting at `meta.drawBlock`. Here `meta.winners` is the number of recipients, which is `min(winners, entries)`.

**Public site files** (`site/contest/`):

- `status.json`: written by the bot on start and on `/close`, by `commit` and by `draw`. Each writer merges into the existing file:
  ```json
  { "id": "first-tokens", "opensAt": "ISO", "closesAt": "ISO (effective, after an early /close)",
    "winners": 10, "prizeTokens": "10000", "botUrl": "https://t.me/<bot username from getMe>",
    "commitHash": "… (after commit)", "drawBlock": 0, "drawnAt": "ISO (after draw)" }
  ```
  `botUrl` falls back to `config.botUsername` when the bot has not started yet.
- `winners.json` (public winners):
  ```json
  { "contest": "first-tokens", "chainId": 4663, "token": "0x…", "commitHash": "…", "drawBlock": 0,
    "blockHash": "0x…", "seed": "…", "entries": 0, "prizeTokens": "10000", "prizeWei": "…",
    "winners": [ { "rank": 1, "address": "0xChecksummed" } ], "manifest": "…" }
  ```
- `entries-public.json` and `commit.json`: the committed inputs described above.

**Excluded addresses.** `config.excludedAddresses` covers 0x…dEaD and the Pons pool `0x8366…0951`. `config.exclusionsFile` (default `../rewards/config.json`) adds that file's `exclude[]` list and `treasury`. For any other file, it adds every 0x address found in it. The bot refuses these addresses, and `recheck` removes them.

**Audit log.** `data/<id>/events.jsonl` is append-only and hash-chained in the same style as the server ledger. Every line has `seq`, `prev` and `hash`, and logs enter, change, close and export events. The log holds Telegram ids, so keep it private. You can check it with `verifyEvents()` from `lib.mjs`.

## Deployment notes (do not deploy from here)

- The bot is a tiny always-on process: one long-poll request at a time, a few MB of RAM, no inbound port. Any small VPS, systemd unit or pm2 process works. Run only **one** instance per token, because Telegram rejects concurrent `getUpdates` calls.
- Keep `data/` on persistent disk and back it up. It is the only record of entries.
- Put the token in the service's environment, for example a systemd `EnvironmentFile` with mode 600. Never put it in the repo or in a command line that shows up in shell history.
- `draw.mjs` is run by hand from any machine that has a copy of `data/<id>`. It only reads from the public RPC.
