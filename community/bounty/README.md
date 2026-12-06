# Break Leeway rounds

A time-boxed bug bounty round pays $LEEWAY for valid private vulnerability reports. The whole round is paid from **one manifest**: a JSON file in the shared payout schema (`kind: "security-round"`), hash-chained to the previous round, signed with the owner key, verifiable by anyone and paid with the existing runner `rewards/pay.mjs`. Design, rules, severity ladder and SLA: [docs/design/break-leeway-round.md](../../docs/design/break-leeway-round.md). Public page: [leeway.icu/break-leeway.html](https://leeway.icu/break-leeway.html).

Nothing here sets an amount, a date or a wallet. Amounts live in [`../bounties/program.json`](../bounties/program.json) (all `null` until the owner announces), dates live only in a committed, owner-signed round manifest, and the payout wallet must be the treasury of `../rewards/config.json`. The owner public key that signs manifests is pinned in `config.json` (`ownerPublicKey`, `null` until the owner sets it): until then verify, sign, publish, `pay.mjs` and the site claims check refuse every round.

```
community/bounty/
  config.json      ownerPublicKey (pinned signer of every manifest), maintainers (never paid), default scope line, disclosure days, SLA targets
  lib.mjs          build, static checks (shared with rewards/pay.mjs), hash chain, owner signature, site listing
  round.mjs        owner CLI: build | verify | sign | publish  (holds no key, sends nothing)
  rounds/          committed manifests: round-<n>.json + round-<n>.json.sig, written only by `sign` (none yet)
  data/            gitignored: the private input of a build (round-<n>.awards.json) and the unsigned output of `build`
  test/round.test.mjs
site/break-leeway/rounds.json   public listing written by publish
```

Tests: `cd community && npm install && npm run test:bounty-round` (offline).

## Owner runbook

1. **Set the program** (one commit): `tiers.<tier>.LEEWAY`, `pool.LEEWAY` and `payoutWallet` in `bounties/program.json`; `payoutWallet` must equal `rewards/config.json` `treasury`; `ownerPublicKey` in `bounty/config.json` (from `leeway-mcp owner-key show`). Put the same numbers on the page (`data-reward` slots). CI checks all of it.
2. **Triage** every in-window report privately. Write the input file, gitignored, `bounty/data/round-1.awards.json`:

```json
{ "round": { "id": "round-1", "start": "2027-01-01T00:00:00Z", "end": "2027-01-31T00:00:00Z" },
  "awards":  [ { "advisory": "GHSA-xxxx-xxxx-xxxx", "severity": "high", "handle": "@name", "wallet": "0x…" } ],
  "credits": [ { "advisory": "GHSA-xxxx-xxxx-xxxx", "handle": "@other", "note": "duplicate" } ] }
```

   The wallet comes from the private report. `handle` may be `"anonymous"`. The dates above are the example shape, not a decision.
3. **Build:** `node bounty/round.mjs build bounty/data/round-1.awards.json` → `bounty/data/round-1.json` (unsigned, gitignored; `build` never writes into `rounds/`). It refuses: a pre-launch program, a maintainer, an excluded wallet, two wallets for one handle, two handles for one wallet, a duplicated advisory, a tier without an amount, a credit note that is not plain text. Review the file.
4. **Sign:** `node bounty/round.mjs sign bounty/data/round-1.json --owner-key-file ~/.leeway-mcp/owner-key.json` (passphrase on the terminal). It re-verifies the manifest, refuses a key other than the pinned one, and moves the pair into `bounty/rounds/round-1.json` + `round-1.json.sig`. Commit both together.
5. **Verify** as anyone would: `node bounty/round.mjs verify bounty/rounds/round-1.json` (the pinned key; `--owner-pubkey` to pin your own); also `node rewards/verify.mjs bounty/rounds/round-1.json`.
6. **Pay:** dry run first, then one recipient, then the rest:

```bash
node rewards/pay.mjs bounty/rounds/round-1.json
node rewards/pay.mjs bounty/rounds/round-1.json --send --expect-manifest <manifest> --key-file ~/.leeway/treasury.key --max-recipients 1
node rewards/pay.mjs bounty/rounds/round-1.json --send --expect-manifest <manifest> --key-file ~/.leeway/treasury.key
```

   Commit `rewards/payouts/security-round-round-1.jsonl` (mandatory, as for every payout kind).
7. **Publish:** `node bounty/round.mjs publish` verifies every round in `rounds/` against the pinned key (and refuses to write anything if one fails) → `site/break-leeway/rounds.json`; update the page's Round section with the committed dates (CI checks them against the signed manifest) and the Hall of Fame in the CHANGELOG wording. Commit everything together.

## What `pay.mjs` checks for `security-round`

Before any network call: the file's token, chain and decimals are $LEEWAY on Robinhood Chain; `program.json` is launched and its `payoutWallet` is the treasury the runner signs with; `meta.tiers` and `meta.programManifest` equal the committed `program.json`; every award's amount equals the current tier amount (never the file's) and each recipient's amount is the sum of its awards; recipients are checksummed, unique, not excluded, not maintainers; handles and credit notes are plain text; advisories are unique; `meta.awardedBlock` is a positive block; the `.sig` next to the file verifies against the owner key pinned in `bounty/config.json` (or `--owner-pubkey`), on a dry run as on `--send`; without a pinned key the runner refuses. Then the usual lock, journal, nonce and on-chain scan from `meta.awardedBlock`.

## Owner decisions

See section 9 of the design document. Nothing is announced until `rounds/round-1.json` and its `.sig` are committed.
