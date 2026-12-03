# Leeway bounties

Selected GitHub issues pay a fixed amount of $LEEWAY to the author of the pull request that resolves them. The amount is set in a public registry before work starts, the winner is checked against proofs (GitHub account + wallet signature), and every payment is a Robinhood Chain transaction anyone can look up. Nothing is decided in DMs and nothing is paid from a number written in an issue.

It plugs into what already exists: the community bot (`contest/bot.mjs`, command `/bounties`), the quests bot data (GitHub proof and wallet signature proof) and the hardened payout runner (`rewards/pay.mjs`, new kind `"bounty"`).

```
community/bounties/
  bounties.json         registry: which issues are bounties and how much each pays (PLACEHOLDER examples: never shown or paid)
  lib.mjs               registry validation, GitHub → status, payout file, pay.mjs checks, site export
  bounties.mjs          owner CLI: list | sync | award | payout | export
  bot-module.mjs        /bounties in the community bot
  test/bounties.test.mjs
  data/                 gitignored: state.json (sync + awards), events.jsonl (hash-chained), payouts/bounty-<id>.json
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
6. **Verifiable.** The site lists every bounty with its issue, amount, status, the winner's wallet (shortened), the winner's GitHub name only if they chose to show it (`/github public`), and the payment transaction.
7. **Not eligible.** Team, treasury, pool and burn addresses, and any address in `community/rewards/config.json` exclusions. Duplicate, plagiarised or abusive work is not paid.
8. **Small print.** Bounties are discretionary payments for specific work from the team's token allocation. They are not an investment return, interest or yield, and nothing here is a promise of future bounties or of any token value. A bounty can be cancelled before work is merged. Not available where prohibited by law; you are responsible for your taxes. The team never DMs first and never asks for a payment, a transaction or a seed phrase.

---

## Owner runbook

### 1. Create a bounty
1. Open (or pick) the GitHub issue and add the `bounty` label. Do **not** put the amount in the issue as the source of truth (you may mention it, but the registry wins).
2. Add an entry to `bounties.json`: `{ "id": "short-kebab-id", "issue": 123, "tokens": "5000" }`. Amounts are whole tokens and must stay under `maxBountyTokens`. Remove the PLACEHOLDER example entries before the first real bounty.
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
It refuses unless: the bounty is in the registry, labelled, not cancelled, not a placeholder, not paid; the GitHub account is linked in the bot (bio/gist proof) **and** the same Telegram user has a wallet linked with a **signature** (`/link`); that wallet is not excluded; the PR exists, is merged and was opened by that GitHub account. It records the GitHub id, the wallet, the PR and the current Robinhood Chain block (read-only RPC; the start of pay's on-chain double-pay scan) in `data/state.json` and the hash-chained `data/events.jsonl`.

### 4. Pay
```bash
node bounties/bounties.mjs payout <id>                  # data/payouts/bounty-<id>.json + its manifest
node rewards/pay.mjs bounties/data/payouts/bounty-<id>.json                       # dry run: all checks, sends nothing
node rewards/pay.mjs bounties/data/payouts/bounty-<id>.json --send --expect-manifest <manifest> --key-file ~/.leeway/treasury.key
node bounties/bounties.mjs sync                          # marks it paid from the pay journal, publishes the tx
```
Several bounties can go in one file (`payout id1,id2`), except two bounties won by the same wallet (one file each).

What `pay.mjs` checks for kind `"bounty"`, before any network call: token/chain/decimals are $LEEWAY; each amount equals the **registry** amount for that bounty id; the recipient equals the awarded wallet **and** is the wallet that the winning GitHub account's Telegram user proved with a signature (current bot data: if the winner changed wallets after the award, re-award); `meta.awardedBlock` is not later than the award; the bounty is not cancelled, not a placeholder, not already paid, and not present (pending or confirmed) in any other `rewards/payouts/bounty-*.jsonl`; no recipient is excluded. Then on chain: chain id, decimals, signer = treasury, and a scan of treasury transfers since `meta.awardedBlock` (an exact earlier payment counts as done, a different amount refuses). Journal: `rewards/payouts/bounty-<file id>.jsonl`, each line carries the bounty id.

Pay's bounty checks read `bounties/bounties.json`, `bounties/data/state.json` and `quests/data/participants.json` by default; override with `--bounties-config`, `--bounties-data`, `--quests-data`.

### 5. Publish
`sync` (or the offline `export`) rewrites `site/bounties/latest.json`. Commit it with the site. Deploy as usual.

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
`winner` is `null` until a winner is chosen; `winner.github` only appears when the winner chose `/github public`; `paidTx` is `null` until paid. Never published: Telegram ids, GitHub ids, full wallets of unpaid winners, unlisted or PLACEHOLDER bounties.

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

## Owner decisions

- [ ] Real bounties: which issues, how much each (replace the three PLACEHOLDER examples in `bounties.json`).
- [ ] `maxBountyTokens` (hard cap per bounty; PLACEHOLDER 250,000).
- [ ] Budget: total $LEEWAY set aside for bounties and from which wallet (the treasury in `rewards/config.json`, which pay requires as the signer).
- [ ] Claim policy: how long a claim lasts without progress before it is released.
- [ ] Non-PR work: which bounties may be awarded with `--no-pr`.
- [ ] Whether the payment tx link on the site is fine (it reveals the full winner wallet via the explorer; the page itself shows it shortened). Default: shown, because payments must be verifiable.
- [ ] Whether winners must also be in `@leewaymcp` (not enforced today).
- [ ] Publish `rewards/payouts/bounty-*.jsonl` journals with the repo or keep them local (they contain wallet addresses and tx hashes, both public on chain).
