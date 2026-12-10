# Leeway activity quests

A season leaderboard: the top wallets (top 3 by default, any number the owner sets) win $LEEWAY. Points come **only from actions anyone can check**: being in the Telegram channel, answering the season survey once, and contributing on GitHub (public API). Nothing else counts, and nothing is invented.

**Holding $LEEWAY is not a points source and not a condition to rank.** The owner's rule is no holder payouts, no staking, no yield and no "hold to earn" of any kind. `lib.mjs` refuses a config that has `points.hold`, `minHoldTokens` or any point source other than `telegram`, `survey` and `github`, `verify` fails a leaderboard that carries a balance input or a hold score, and `server/scripts/check-site-claims.mjs` (via `no-hold-points-claims.mjs`) fails CI on site or season wording that ties points to holding.

It runs inside the existing community bot (`contest/bot.mjs`), not as a second bot.

```
community/quests/
  config.json          seasons, prizes, points (PLACEHOLDERS: the owner decides)
  survey.json          the season survey (PLACEHOLDER questions)
  lib.mjs              config checks (no hold source), scoring, ranking, GitHub client + link proof, site export, payout file
  bot-module.mjs       /link /github /survey /points /quests /stop /resume, owner /season /announce_survey
  season.mjs           live | close | verify
  test/quests.test.mjs
  data/                gitignored: participants.json, answers.json, events.jsonl, close-snapshot-<season>.json
  out/season-<id>/     leaderboard.json (with manifest) + payout.json   (public, commit them)
site/leaderboard/      season-<id>.json, latest.json, index.json        (public, for the leaderboard page)
```

Tests: `cd community && npm install && npm run test:quests` (offline: fake Telegram, fake GitHub, synthetic chain).

---

## Rules (publishable; values in brackets come from `config.json`)

**Leeway activity season [id]**, [start] → [end] (UTC).

1. **Prizes.** Rank 1 gets [prize 1] $LEEWAY, rank 2 [prize 2], rank 3 [prize 3] (token `0x5be29ba60b02e87e50c50b7a75b28cba204ab986`, Robinhood Chain, chain ID 4663). Tokens are sent to the linked wallet after the season closes and the results are published.
2. **How to take part.** Open the Leeway bot in Telegram and send `/link 0xYourWallet`: the wallet that receives a prize if you place. The bot gives you a short message to sign with that wallet (see "Wallet proof" below). A linked wallet is required to rank; its balance does not count for anything. Then, optionally, `/github yourname` and `/survey`. Check your points any time with `/points`.
3. **Points.** Only these count:
   - **Telegram:** [telegram] points if you are a member of @leewaymcp **when the season ends** (checked by the bot then).
   - **Survey:** [survey] points for completing the season survey once.
   - **GitHub** (repository Leeway-mcp/Leeway-mcp, after you link your account): [star] points if you starred the repository before the season ended; [confirmedIssue] points per issue you opened during the season that the maintainers labelled `confirmed` or `bug-accepted` (at most [maxConfirmedIssues]); [mergedPr] points per pull request merged during the season (at most [maxMergedPrs]).
4. **Not counted:** holding, buying or trading $LEEWAY (balances are never read), installing the Guard extension (it sends nothing to any server, by design, and we will never add tracking to it), likes, retweets, follows, or anything else we cannot verify.
5. **GitHub floor.** To appear on the leaderboard you need at least [minGithubPoints] GitHub points (a star from a linked account counts). Telegram and survey points alone cannot take a prize, so a pile of fresh Telegram accounts cannot farm the board.
6. **One person, one entry.** A wallet can be linked to only one Telegram account, and a GitHub account to only one Telegram account. GitHub accounts must be at least [minAccountAgeDays] days old. Team, treasury, burn and pool wallets can never rank. Multiple accounts run by one person, or any other abuse, are disqualified before the results are published.
7. **Ties** go to the participant whose earliest qualifying action (wallet link, survey completion, or counted GitHub action) came first; if that is equal too, to the lower wallet address.
8. **Privacy.** Your Telegram id and username and your survey answers are never published. The public leaderboard shows wallet addresses, points and the breakdown per source. Your GitHub name is shown only if you choose it (`/github yourname public`).
9. **Messages.** The bot sends at most one message per survey to people who started it, and none after `/stop`. The team never DMs you first and never asks for a seed phrase, a private key or a payment.
10. **Changes.** The organizer may change or cancel a season if something outside its control stops it from running fairly, and will announce it publicly. Winners are responsible for any taxes. Void where prohibited.

### Wallet proof (exact wording, keep the leaderboard page aligned)

Linking must be proven, otherwise someone could link another person's address and later dispute who the prize belongs to. `/link 0xYourWallet` makes the bot reply with a one-time plain-text message of exactly this form:

```
Leeway Season s1: I own 0xYourChecksummedWallet · code 7F3K2Q · telegram 123456789
```

The user signs it in any wallet as an EIP-191 `personal_sign` message ("Sign message" in MetaMask, Rabby, Rainbow, or https://etherscan.io/verifiedSignatures) and sends `/link 0xYourWallet 0xSignature`. The bot checks the signature offline with viem `verifyMessage`. The message binds the season, the wallet, a one-time code (6 characters, expires after 24 hours, consumed on success) and the user's Telegram id, so a signature cannot be replayed for another code, another Telegram account or another season.

Every signature request in the bot shows this text:

> This is a message signature, not a transaction: it is free and it cannot move funds. We never ask for a seed phrase or private key.

and: "Regular wallets only for now (smart-contract wallets such as Safe cannot be linked yet). The code expires in 24 hours and works once."

**Smart-contract wallets (EIP-1271 / ERC-6492) are not supported yet.** EIP-7702 delegated EOAs work, because they still sign with their own key. Supporting contract wallets would need an on-chain `isValidSignature` call; the owner can decide to add that later.

`wallet.proof` can be set to `"none"` (first come, first served, like the giveaway). Keeping `signature` is recommended: it proves the prize wallet belongs to the person who earned the points.

### GitHub link proof

`/github yourname` gives a one-time code like `leeway-3f9a0c12bd`. Put it in your GitHub profile bio or in a public gist (description, file name, or the content of a small file), then send `/github yourname` again (add `public` to show your name on the leaderboard). The bot checks the public GitHub API, records your numeric GitHub id (so a rename cannot be linked twice), and you can remove the code afterwards. Someone else's account fails, because their profile does not contain your code.

---

## How points are computed (the method)

All amounts are BigInt wei; all points are integers. `season.mjs close` does:

1. **Freeze the inputs** from the bot's private data into `data/close-snapshot-<season>.json`: every Telegram user with a wallet linked before the end, their survey completion time (if within the season) and their verified GitHub account. Then it re-checks channel membership for each of them with `getChatMember` (any API error aborts and writes nothing), and fetches from the public GitHub API: stargazers with `starred_at` (paginated), issues with each confirmed label (opened in the window, pull requests excluded, de-duplicated), and closed pull requests merged in the window. Re-running `close` reuses this snapshot, so it is byte-identical; `--refresh` takes a new one.
2. **End block.** The only chain read: the last block before `end`, at least `confirmations` deep (`seasonEndBlock`). It goes into the payout file so `rewards/pay.mjs` knows from which block to scan treasury transfers. No balance, transfer log or holder list is read.
3. **Exclusions**: zero, the token, `excludedAddresses` (dEaD, Pons pool) and `community/rewards/config.json` (`exclude[]` and `treasury`). Excluded wallets and wallets below `minGithubPoints` are counted but never listed. Wallets with 0 points are not ranked.
4. **Score** = telegram + survey + github (`scoreEntry` in `lib.mjs`). **Rank** by points desc, then `qualifiedAt` asc, then lowercase address asc.
5. **Output** `out/season-<id>/leaderboard.json`: every ranked wallet with its rank, points, breakdown, `qualifiedAt` and its inputs (`telegramMember`, `surveyCompleted`, GitHub counts; GitHub name, star time and issue/PR numbers only for public accounts), the parameters and the season end block. `manifest = sha256(canonical JSON without "manifest")`, the same scheme as the rewards engine; `prevManifest` chains to the previous season's file.
6. **Payout** `out/season-<id>/payout.json` for the winners (see below) and the site export.

### Verify a season yourself

```bash
git clone https://github.com/Leeway-mcp/Leeway-mcp && cd Leeway-mcp/community && npm install
node quests/season.mjs verify quests/out/season-s1/leaderboard.json --payout quests/out/season-s1/payout.json
```

This checks the manifest, that the parameters equal `config.json`, that no balance input or hold points appear anywhere, that every score recomputes from its inputs, that the order follows the tie-break rule, that no excluded or below-floor wallet ranks, and that the payout pays exactly the configured prize per rank. Compare `manifest` with the one on the site.

**Honest limits.** GitHub points are reproducible from the public API for public accounts (issue and PR numbers are listed); for hidden accounts only the counts are published, which the account owner can check against their own GitHub activity. Telegram membership and survey completion come from the bot (Telegram ids and answers are private by design); they are fixed small amounts per participant, logged in a hash-chained `events.jsonl`, and the owner can show the snapshot to an independent auditor.

---

## Owner runbook

**Environment** (in addition to the contest bot's `CONTEST_BOT_TOKEN`, `CONTEST_OWNER_CHAT_ID`):

| var | what |
|---|---|
| `QUESTS_CONFIG`, `QUESTS_SURVEY` | other config / survey files (default `quests/config.json`, `quests/survey.json`) |
| `QUESTS_DATA_DIR` | private data dir (default `quests/data`) |
| `QUESTS_SITE_DIR` | where `/points` reads standings (default `site/leaderboard`, `none` disables) |
| `QUESTS_DISABLED=1` | run the bot without the quests module |
| `QUESTS_BOT_TOKEN` | token for `season.mjs` membership checks (falls back to `CONTEST_BOT_TOKEN`) |
| `GITHUB_TOKEN` | optional, read-only, only raises the GitHub rate limit (60/hour without it) |

The bot must be an admin of @leewaymcp for `getChatMember`.

1. Decide everything under "What the owner must decide", edit `config.json` and `survey.json`, publish the rules above and the signature wording.
2. Start the bot as before: `node contest/bot.mjs`. It loads the quests module automatically when `quests/config.json` exists.
3. During the season: `/season` shows counts. `/announce_survey` sends the one survey notice (see below). Publish provisional standings from time to time: `node quests/season.mjs live --season s1` (writes `site/leaderboard/` with `status: "live"`, `manifest: null`; without a bot token telegram points show as 0 in that snapshot).
4. After `end` + confirmations: `node quests/season.mjs close --season s1`. Run it within ~10 minutes of the end if you want the snapshot exactly at the end; GitHub and Telegram are read when you run it.
5. Remove abusive participants **before** close by editing `data/participants.json` (keep a note why); after close, publish and do not change.
6. `node quests/season.mjs verify quests/out/season-s1/leaderboard.json --payout quests/out/season-s1/payout.json` must print `OK`. Commit `out/season-s1/` and `site/leaderboard/`, announce the manifest.
7. Pay with the hardened runner (dry run first, then `--send --expect-manifest <payout manifest>`):
   `node rewards/pay.mjs quests/out/season-s1/payout.json`. Commit `rewards/payouts/quests-s1.jsonl`.

**Survey notices never spam.** `/announce_survey` messages only users who started the bot, have not sent `/stop`, have not completed the survey and were not notified for this survey before. Each user is marked before the send (a crash can skip someone, never double-message), sends are paced at `announce.messagesPerSecond` (default 20/s, under Telegram's ~30/s), `retry after` answers are honoured, and users who blocked the bot are marked and skipped. Running it twice sends nothing new.

### Payout file (`out/season-<id>/payout.json`)

```json
{ "kind": "quests", "id": "s1", "token": "0x5Be2…B986", "chainId": 4663, "decimals": 18, "total": "<wei>",
  "recipients": [ { "address": "0x…", "amount": "<wei>", "rank": 1 } ],
  "meta": { "season": "s1", "window": { "start": "…", "end": "…" }, "seasonEndBlock": 0,
            "ranks": [1, 2, 3], "prizesWei": ["<wei>", "…"], "leaderboardManifest": "<64 hex>" },
  "prevManifest": "000…0", "manifest": "<64 hex>" }
```

`rewards/pay.mjs` re-derives every amount from `quests/config.json` for that season (never from the file): recipients must be in rank order with `meta.ranks = [1..n]`, each must get exactly its rank's prize, `total` must equal the sum, plus all the usual protections (hard-coded token/chain/decimals, `--expect-manifest`, exclusions, journal per kind+id, on-chain scan of treasury transfers from `meta.seasonEndBlock`).

### Site files (`site/leaderboard/`)

`season-<id>.json` and `latest.json` (latest = the last season in config order that has been exported):

```json
{ "season": "s1", "window": { "start": "ISO", "end": "ISO" }, "status": "live|closed",
  "generatedAt": "ISO", "manifest": "<64 hex>|null",
  "prizes": [ { "rank": 1, "tokens": "100000" } ],
  "points": { "telegram": 50, "survey": 100,
              "github": { "star": 25, "confirmedIssue": 100, "mergedPr": 200 } },
  "leaderboard": [ { "rank": 1, "wallet": "0xChecksummed", "points": 0,
                     "breakdown": { "telegram": 0, "survey": 0, "github": 0 },
                     "github": "login (ONLY when the user opted in; key absent otherwise)" } ],
  "participants": 0 }
```

`participants` is the number of ranked wallets. `index.json`: `{ "seasons": [ { "season", "window", "status", "participants", "manifest", "file" } ] }`. Never contains Telegram data or survey answers.

---

## What the owner must decide

Everything marked PLACEHOLDER in `config.json` and `survey.json`:

- **Season window** (UTC, whole seconds) and how many seasons.
- **Prizes per rank** (top 3, top 10, …) in whole tokens, and the treasury that pays (`rewards/config.json` `treasury`, still a TODO there).
- **Point values**: telegram, survey, GitHub star / confirmed issue / merged PR and their caps. With the defaults a contributor with 2 confirmed issues and a merged PR scores 400 from GitHub; telegram and survey add at most 150. Holding is not a source and cannot be added (the config loader refuses it).
- **`minGithubPoints`**: the anti-sybil floor that replaced the old minimum hold. Default 25 (one star from a linked account at least `minAccountAgeDays` old). Without it, many fresh Telegram accounts could farm telegram + survey points and win prizes by tie-break.
- **`github.minAccountAgeDays`**, the confirmed label names, and whether stars made before the season count (currently: any star that exists at close and was made before the end counts).
- **Wallet proof**: keep `signature` (recommended). Decide whether smart-contract wallets should be supported later.
- **The survey questions**, and a new survey id per season.
- Whether to publish provisional standings, and how often.
