# Leeway bounties

Selected GitHub issues pay a fixed amount of $LEEWAY to the author of the pull request that resolves them. The amount is set in a public registry before work starts, the winner is checked against proofs (GitHub account + wallet signature), and every payment is a Robinhood Chain transaction anyone can look up. Nothing is decided in DMs and nothing is paid from a number written in an issue.

It plugs into what already exists: the community bot (`contest/bot.mjs`, command `/bounties`), the quests bot data (GitHub proof and wallet signature proof) and the hardened payout runner (`rewards/pay.mjs`, new kind `"bounty"`).

```
community/bounties/
  bounties.json         registry: which issues are bounties, how much each pays, public title (PLACEHOLDER examples: never shown or paid)
  awards.json           public record of every award: winner GitHub id + login, wallet, PR, award block, replaced winners, payment tx
  lib.mjs               registry validation, GitHub → status, payout file, pay.mjs checks, site export
  bounties.mjs          owner CLI: list | sync | award | payout | export
  bot-module.mjs        /bounties in the community bot
  test/bounties.test.mjs
  program.json          Break Leeway (bug bounty): tier amounts in $LEEWAY / USDC, pool, payout wallet (all null until launch)
  security-awards.json  public record of every Break Leeway award: report, tier, currency, amount, wallet, payment tx
  security.mjs          owner CLI for security bounties: show | award | payout | verify (never sends anything)
  test/security.test.mjs
  data/                 gitignored: state.json (sync cache), events.jsonl (hash-chained), payouts/bounty-<id>.json, payouts/security-<id>.json
site/bounties/latest.json   public export for site/bounties.html
site/bounties/demo/         clearly labelled demo data (bounties.html?demo=1)
```

Tests: `cd community && npm install && npm run test:bounties` (offline: fake GitHub, fake Telegram, fake chain).

---

## Rules (publishable)

1. **What a bounty is.** A GitHub issue on [Leeway-mcp/Leeway-mcp](https://github.com/Leeway-mcp/Leeway-mcp) that has the `bounty` label **and** is listed in the public registry [`community/bounties/bounties.json`](bounties.json) with its amount in $LEEWAY (token `0x5be29ba60b02e87e50c50b7a75b28cba204ab986`, Robinhood Chain, chain ID 4663). An amount written in the issue, a comment or a message does not count. A labelled issue that is not in the registry is not a bounty.
2. **Status.** `open` (nobody assigned), `claimed` (a maintainer assigned someone), `in-review` (an open pull request says `Fixes #N`, or a winner is chosen and the payment is pending), `paid` (the payment transaction is published), `closed` (cancelled or closed without a winner).
3. **Claiming.** Comment on the issue; a maintainer assigns it so two people do not do the same work. Claims can be released if there is no progress.
4. **Winning.** The bounty goes to the author of the pull request that resolves the issue and is merged by a maintainer. For work that is not a pull request (for example a reproduction or a translation delivered another way) the maintainers say so in the issue first.
5. **Getting paid.** Before the payout, link in the community bot: `/github yourname` (a one-time code in your public GitHub bio or a public gist proves the account is yours) and `/link 0xYourWallet` (you sign a short text message with that wallet). This is a message signature, not a transaction: it is free and it cannot move funds. We never ask for a seed phrase or private key. The payment goes to that wallet only, for the registry amount only, from the treasury.
6. **Verifiable.** The site lists every bounty with its issue, registry title, amount, status, the winner's wallet (shortened), the winner's GitHub name only if they chose to show it (`/github public`), and the payment transaction. Every award (winner GitHub account id and login, wallet, pull request, block) is also recorded in the public [`awards.json`](awards.json), so anyone can rebuild the expected payout; the merged pull request's author is public on GitHub anyway.
7. **Not eligible.** Team, treasury, pool and burn addresses, and any address in `community/rewards/config.json` exclusions. Duplicate, plagiarised or abusive work is not paid.
8. **Small print.** Bounties are discretionary payments for specific work from the team's token allocation. They are not an investment return, interest or yield, and nothing here is a promise of future bounties or of any token value. A bounty can be cancelled before work is merged. Not available where prohibited by law; you are responsible for your taxes. The team never DMs first and never asks for a payment, a transaction or a seed phrase.

---

## Owner runbook

### 1. Create a bounty
1. Open (or pick) the GitHub issue and add the `bounty` label. Do **not** put the amount in the issue as the source of truth (you may mention it, but the registry wins).
2. Add an entry to `bounties.json`: `{ "id": "short-kebab-id", "issue": 123, "tokens": "5000", "title": "Short public title" }`. The title shown on the site and in the bot comes from here, never from the GitHub issue (anyone can edit the title of an issue they opened). Amounts are whole tokens and must stay under `maxBountyTokens`. Remove the PLACEHOLDER example entries before the first real bounty.
3. Commit the registry change (the public record of the amount), then publish:

```bash
cd community
node bounties/bounties.mjs sync          # reads labelled issues + open PRs (GitHub public API, read-only), writes site/bounties/latest.json
node bounties/bounties.mjs list          # owner view: status, winner, payment
```

`sync` never writes to GitHub. `GITHUB_TOKEN` is optional (higher rate limit). Labelled issues missing from the registry are reported and ignored.

### 2. Cancel a bounty
Set `"cancelled": true` on its registry entry (keep the entry for the record), commit, `sync`.

### 3. Choose the winner (after the PR is merged)
```bash
node bounties/bounties.mjs award <id> --github <login> --pr <merged PR number>
#   or --no-pr for work that is not a pull request; --replace to change the winner before payment
```
It refuses unless: the bounty is in the registry, labelled, not cancelled, not a placeholder, not paid; the login resolves (`GET /users/<login>`) to a numeric GitHub id that is linked in the bot (bio/gist proof) **and** the same Telegram user has a wallet linked with a **signature** (`/link`); that wallet is not excluded; the PR exists, is merged and was opened by that same id. It records the GitHub id + login, the wallet, the PR and the current Robinhood Chain block (read-only RPC; the start of pay's on-chain double-pay scan) in **`awards.json`** and the hash-chained `data/events.jsonl`. **Commit `awards.json` right after every award.**

`--replace` keeps the previous winners in `history` and the first award block. It scans the treasury's transfers since the first award and refuses if any earlier winner already received the bounty amount without a journal recording it (record that payment instead). It needs `config.treasury` and the RPC; without them it refuses.

### 4. Pay
```bash
node bounties/bounties.mjs payout <id>                  # data/payouts/bounty-<id>.json + its manifest
node rewards/pay.mjs bounties/data/payouts/bounty-<id>.json                       # dry run: all checks, sends nothing
node rewards/pay.mjs bounties/data/payouts/bounty-<id>.json --send --expect-manifest <manifest> --key-file ~/.leeway/treasury.key
node bounties/bounties.mjs sync                          # marks it paid from the pay journal, publishes the tx
```
Several bounties can go in one file (`payout id1,id2`), except two bounties won by the same wallet (one file each).

What `pay.mjs` checks for kind `"bounty"`, before any network call: `bounties.json` and `awards.json` have **no uncommitted changes** (git status; then the expected manifest can be rebuilt from git on any machine); token/chain/decimals are $LEEWAY; each amount equals the **registry** amount for that bounty id; the recipient equals the awarded wallet **and** is the wallet that the winning GitHub account's Telegram user proved with a signature (current bot data: if the winner changed wallets after the award, re-award); `meta.awardedBlock` is not later than the first award; the bounty is not cancelled, not a placeholder, not already paid, and not present (pending or confirmed) in any other `rewards/payouts/bounty-*.jsonl`; no recipient is excluded (rewards config **and** the registry's `excludedAddresses` / `exclusionsFile`). The dry run and the confirmation prompt print every recipient: bounty, issue, full address, GitHub login and id. Check them against `awards.json` before typing the manifest prefix.

Then on chain (same as every kind): an exclusive lock `rewards/payouts/.pay.lock` for the whole `--send` run; chain id, decimals, signer = treasury; a scan of treasury transfers since `meta.awardedBlock` in which a transfer already recorded by any journal belongs to that payout only, an exact but unrecorded match **stops the run** until you check it and pass `--accept-chain-match <tx>`, a different amount refuses, and an earlier (replaced) winner who received the bounty amount refuses; right before each transfer the scan and the journals are read again and the treasury must have no pending transaction (latest nonce = pending nonce). Journal: `rewards/payouts/bounty-<file id>.jsonl`, each line carries the bounty id.

Pay's bounty checks read `bounties/bounties.json`, `bounties/awards.json` and `quests/data/participants.json` by default; override with `--bounties-config`, `--bounties-awards`, `--quests-data`.

**Mandatory: commit the pay journals.** After every `--send`, commit `rewards/payouts/bounty-*.jsonl` together with `awards.json` (updated by `sync`). The journals prove which transfer paid which bounty; with them in git, a lost checkout cannot lead to a second payment or a mis-attributed one.

### 5. Publish
`sync` (or the offline `export`) marks paid bounties in `awards.json` from the journals and rewrites `site/bounties/latest.json`. Commit `awards.json`, the journals and the site file together. Deploy as usual.

---

## Public JSON: `site/bounties/latest.json`

```json
{
  "generatedAt": "2027-01-05T00:00:00.000Z",
  "repo": "Leeway-mcp/Leeway-mcp", "label": "bounty",
  "token": "0x5Be29Ba60B02e87E50c50b7A75b28Cba204AB986", "chainId": 4663,
  "counts": { "open": 2, "claimed": 1, "in-review": 1, "paid": 1, "closed": 1 },
  "openTokens": "35000", "paidTokens": "5000",
  "bounties": [
    { "id": "docs-ru", "issue": 11, "url": "https://github.com/Leeway-mcp/Leeway-mcp/issues/11", "title": "Translate the docs",
      "tokens": "5000", "status": "paid", "winner": { "wallet": "0x1234…abcd", "github": "alice" }, "paidTx": "0x…64 hex" }
  ]
}
```
`title` comes from the registry. `winner` is `null` until a winner is chosen; `winner.github` only appears when the winner chose `/github public`; `paidTx` is `null` until paid. Never in this file: Telegram ids, GitHub ids, full wallets, GitHub issue titles, unlisted or PLACEHOLDER bounties. (`awards.json` is public too and does hold the winner's wallet, GitHub id and login; see the owner decisions.)

## Public JSON: `bounties/awards.json`

```json
{ "_README": "…", "bounties": { "docs-ru": {
  "issue": 11, "githubId": 501, "githubLogin": "alice", "wallet": "0x…", "pr": 42, "awardedAt": "…", "awardedBlock": 130000000,
  "firstAwardBlock": 130000000, "history": [{ "githubId": 1, "githubLogin": "…", "wallet": "0x…", "pr": null, "awardedAt": "…", "awardedBlock": 1 }],
  "paid": null } } }
```
`paid` becomes `{ "txHash", "block", "at" }` once the journal confirms the payment.

## Payout file (shared schema, kind `"bounty"`)

```json
{
  "kind": "bounty", "id": "docs-ru", "token": "0x5Be2…B986", "chainId": 4663, "decimals": 18, "total": "5000000000000000000000",
  "recipients": [{ "address": "0x…", "amount": "5000000000000000000000", "bounty": "docs-ru" }],
  "meta": { "repo": "Leeway-mcp/Leeway-mcp", "awardedBlock": 130000000,
            "bounties": [{ "id": "docs-ru", "issue": 11, "tokens": "5000", "githubId": 501, "pr": 42, "awardedAt": "…" }] },
  "prevManifest": "000…0", "manifest": "<sha256 of the canonical file without manifest>"
}
```
Batch files have `id: "batch-<12 hex>"` and one recipient per bounty. The file stays in the private `data/payouts/` (it holds GitHub ids); the payment itself is public on chain and on the site.

---

## Break Leeway: security bounties

Bounty type `security`, with severity tiers `critical`, `high`, `medium`, `low`. Public page: [site/break-leeway.html](../../site/break-leeway.html) (leeway.icu/break-leeway.html); policy: [SECURITY.md](../../SECURITY.md). Reports come in privately (GitHub private advisory or security@leeway.icu), never through GitHub issues, so this type does not use the issue registry, the bot proofs or `pay.mjs`.

**The owner always sends the payment.** `security.mjs` holds no key and sends nothing: it records the award, prepares the payout list, and after the owner's transfer checks the receipt on Robinhood Chain and records the tx.

`program.json` is the only source of amounts:
- `tiers.<tier>.LEEWAY` / `tiers.<tier>.USDC`: whole tokens as strings, `null` = not announced. A tier can have one or both currencies; the owner picks the currency per award.
- `pool.LEEWAY` / `pool.USDC`: total set aside, `null` = not announced.
- `payoutWallet`: the only address payments are accepted from. Loading refuses any amount while it is `null`.
- `currencies.USDC.token`: the USDC contract on Robinhood Chain; loading refuses a USDC amount while it is `null`.
- `pledges.enabled`: stays `false` until a real pledge mechanism exists (the site then says "coming at launch").

`server/scripts/check-site-claims.mjs` (CI) fails if the page shows an amount that differs from `program.json`, shows any amount while `payoutWallet` is unset, or puts a number in a placeholder. To show amounts on the page, replace the text of each `data-reward="<tier|pool>"` element with e.g. `50,000 $LEEWAY` or `50,000 $LEEWAY or 1,000 USDC` (same values as `program.json`, full numbers, no "50K"), and the `data-payout-wallet` element with the address.

```bash
cd community
node bounties/security.mjs show
node bounties/security.mjs award sec-2027-01 --report GHSA-xxxx-xxxx-xxxx --tier high --currency LEEWAY --wallet 0x… [--researcher @name] [--fixed-in 0.7.5]
git add bounties/security-awards.json && git commit -m "Break Leeway award sec-2027-01"
node bounties/security.mjs payout sec-2027-01          # bounties/data/payouts/security-sec-2027-01.json: from, token, to, base units
#   → send that exact transfer yourself, from the payout wallet
node bounties/security.mjs verify sec-2027-01 --tx 0x…  # receipt: success, chain 4663, Transfer(payoutWallet → wallet, exact amount, right token)
git add bounties/security-awards.json && git commit -m "Break Leeway award sec-2027-01 paid"
```

`award` refuses: a tier/currency without an amount, no payout wallet, a report id already awarded (one report per issue; duplicates get credit only and no entry), an excluded wallet (registry exclusions, rewards exclusions + treasury, the payout wallet, zero, dEaD, the tokens). `payout` re-derives every amount from `program.json` and refuses if it changed since the award. `verify` refuses a failed tx, another chain, another token, another sender or recipient, a different amount, an award already paid, and a tx already used for another award. Add the researcher to the Hall of Fame on the page by hand, in the wording of the CHANGELOG.

Tests: `npm run test:security-bounty` (also part of `npm run test:bounties`; offline, fake RPC).

**Round 1 is a ranked contest**, separate from the per-report awards above: points for verified findings, a public leaderboard, and prizes for the top 3 by points, paid from one owner-signed manifest. See [`../bounty/README.md`](../bounty/README.md) and [docs/BREAK_LEEWAY.md](../../docs/BREAK_LEEWAY.md). Its prizes live in `../bounty/program.json`, not in this folder's `program.json`.

---

## Owner decisions

- [ ] Real bounties: which issues, how much each (replace the three PLACEHOLDER examples in `bounties.json`).
- [ ] `maxBountyTokens` (hard cap per bounty; PLACEHOLDER 250,000).
- [ ] Budget: total $LEEWAY set aside for bounties and from which wallet (the treasury in `rewards/config.json`, which pay requires as the signer).
- [ ] Claim policy: how long a claim lasts without progress before it is released.
- [ ] Non-PR work: which bounties may be awarded with `--no-pr`.
- [ ] Whether the payment tx link on the site is fine (it reveals the full winner wallet via the explorer; the page itself shows it shortened). Default: shown, because payments must be verifiable.
- [ ] `awards.json` is public and holds each winner's wallet and GitHub id + login (needed to rebuild the payout from git). Tell winners before awarding.
- [ ] Whether winners must also be in `@leewaymcp` (not enforced today).
- [x] `rewards/payouts/bounty-*.jsonl` journals are committed (mandatory, see the runbook; they hold wallet addresses and tx hashes, both public on chain).
- [ ] Break Leeway: tier amounts (`program.json` `tiers`, $LEEWAY and/or USDC), the pool (`pool`), the payout wallet (`payoutWallet`) and, for USDC, the USDC contract on Robinhood Chain (`currencies.USDC.token`). Then put the same numbers on `site/break-leeway.html`.
- [ ] Break Leeway: create and monitor `security@leeway.icu` (the page and SECURITY.md use it; support@ stays the fallback).
- [ ] Break Leeway: holder pledges. Design a real mechanism before setting `pledges.enabled`; until then the page says "coming at launch".
