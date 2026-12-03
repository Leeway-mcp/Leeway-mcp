# Leeway holder rewards

Open-source (MIT) engine that turns public chain data into a $LEEWAY reward distribution that anyone can re-run and get **byte-identical** output.

- Token: `0x5be29ba60b02e87e50c50b7a75b28cba204ab986` (LEEWAY, 18 decimals) on Robinhood Chain (chain ID 4663)
- Input: only the token's `Transfer` logs, block timestamps and `eth_getCode`, all from a public RPC
- Output: `out/epoch-<id>/rewards.json` + `rewards.csv`, hash-chained from epoch to epoch

```
community/rewards/
  config.json   token, epochs, pool, thresholds, exclusions   (owner-edited)
  indexer.mjs   Transfer logs + timestamps, cached in cache/ (gitignored)
  compute.mjs   balances -> TWAB -> exclusions -> cap -> exact rounding -> rewards.json
  verify.mjs    re-check a file: manifest, sum, hash chain, optional full recompute
  pay.mjs       owner-run payout for any file in the shared payout schema (dry run by default)
  fixture.mjs   in-memory chain for offline runs and tests
  test/         node rewards/test/rewards.test.mjs  (or npm test in community/)
```

Requires Node 18+. `cd community && npm install` (only dependency: `viem`).

## How an epoch is computed

**1. Balances.** Every `Transfer(from, to, value)` from `deployBlock` to the epoch's end block is replayed in order (block, then log index). The zero address is the mint source and burn sink, so it never holds a balance: the sum of all balances always equals `totalSupply()` (the live test checks this against the real chain).

**2. Time-weighted average balance (TWAB).** An epoch is a window `[start, end)` in UTC seconds. A transfer in a block with timestamp `t` changes the balance from second `t` onwards. For each wallet:

```
balanceSeconds = sum over each interval of (balance during interval × interval length in seconds)
TWAB           = balanceSeconds / (end - start)          (integer division, in wei)
```

Holding 1,000 tokens for the whole window gives a TWAB of 1,000. Holding 1,000 for half of it gives 500. Buying 1 second before the end gives almost nothing. Selling mid-epoch keeps credit for the time you held.

**3. Exclusions.** A wallet is not paid when:
- it is listed in `exclude` (zero address, burn address, the token contract, the Pons curve/pool, team wallets). Each entry has a `reason`, published in the output;
- `excludeContracts` is true and the address has bytecode at the epoch end block. **Smart-contract wallets (Safes, vaults, routers, pools) are excluded unless allowlisted in `includeContracts`.** EIP-7702 delegated EOAs (code `0xef0100…`) are normal wallets with a private key and count as EOAs, unless `treatDelegatedAsContract` is set to true. About 40% of current holders are delegated EOAs.
- its TWAB is below `minTwabTokens`.

**4. Weights and the cap.** A wallet's weight is its balanceSeconds (TWAB × duration, so exactly proportional to TWAB, with no precision lost to division). The per-wallet cap is `pool × maxShareBps / 10000` (500 bps = 5%). The cap is applied iteratively:

1. give every uncapped wallet its pro-rata share of what is left for uncapped wallets;
2. any wallet whose share is above the cap is fixed at the cap;
3. capping frees pool for the others, which can push more wallets over: repeat until nobody new crosses.

If there are too few eligible wallets for the cap to be met (for example 10 wallets at 5% each = 50% < 100%), the pool is split equally and `meta.params.capInfeasible` is set to true.

**5. Exact rounding.** Amounts are in wei. Each uncapped wallet gets `floor(weight × remainingPool / totalWeight)`. The few wei left over go one each to the wallets with the largest remainders. Ties go to the lower address. The recipients therefore always sum to the pool **exactly** (a pool of 7 wei across 3 equal holders pays 3, 2, 2). All math uses BigInt. There are no floats anywhere.

**6. Output.** Recipients are sorted by address. The file uses the shared payout schema:

```json
{ "kind": "rewards", "id": "1", "token": "0x…", "chainId": 4663, "decimals": 18,
  "total": "<wei>", "recipients": [ { "address": "0x…", "amount": "<wei>", "twab": "<wei>", "shareBps": 123 } ],
  "meta": { "epoch": {…window, blocks…}, "params": {…}, "excluded": [{ "address", "reason", "twab" }],
            "belowMin": […], "twab": { "0x…": "<wei>" }, "codeCheck": {…}, "source": { "logsDigest": "…" } },
  "prevManifest": "<64 hex>", "manifest": "<64 hex>" }
```

`manifest = sha256(canonical JSON of the file without "manifest")`. Canonical means keys sorted recursively and no whitespace, the same scheme as the proof ledger in `server/src/policy.js`. `prevManifest` is the previous epoch's manifest (64 zeros for epoch 1), so the epochs form a hash chain: editing any past epoch breaks every later link. `meta.source.logsDigest` is a hash of every transfer used, so two people can tell immediately whether they read the same chain data.

## Running it

```bash
cd community
node rewards/indexer.mjs                       # sync logs into rewards/cache/ (optional, compute does it)
node rewards/compute.mjs --epoch 1             # -> rewards/out/epoch-1/rewards.json + rewards.csv
node rewards/compute.mjs --epoch 1 --export-site   # also writes site/rewards/epoch-1.json + latest.json
node rewards/compute.mjs --epoch 1 --offline-fixture my-fixture.json   # synthetic chain, no network
```

Other flags: `--config`, `--rpc`, `--out`, `--cache`, `--prev-manifest`, `--site-dir`, `--generated-at`, `--code-from`.

- Compute refuses to run before `end` plus a confirmation margin (`confirmations`, 1200 blocks ≈ 2 minutes at ~0.1 s blocks). The indexer never caches anything above `head - confirmations`, so a reorg can't leave stale logs in the cache.
- Epoch N needs `out/epoch-<N-1>/rewards.json` for its `prevManifest`. Compute epochs in order.
- The site export is a slim copy for the website (`holders` keyed by lowercase address). It carries `generatedAt`, so it is **not** covered by the manifest. The canonical artifact is `rewards.json`.

### Important: the public RPC keeps only ~10 minutes of state

`https://rpc.mainnet.chain.robinhood.com` serves logs and block headers for any block, but `eth_getCode`/`eth_call` only for roughly the last 5,000–10,000 blocks. Contract classification ideally happens at the epoch end block. If the RPC has pruned that block, compute classifies at the current confirmed head instead and records the block it used in `meta.codeCheck` (`block` vs `endBlock`, plus every non-EOA address and its kind). To check at the exact end block:
- run compute within ~10 minutes after `end + confirmations`, or
- pass an archive RPC with `--rpc`.

A verifier re-running later reuses `meta.codeCheck` from the published file (`verify --recompute` does this automatically, `compute --code-from <file>` by hand), so the bytes still match. Anyone with an archive node can check the classification independently.

## Verify an epoch yourself

```bash
git clone https://github.com/Leeway-mcp/Leeway-mcp && cd Leeway-mcp/community && npm install
# put the published files at rewards/out/epoch-<id>/rewards.json (all epochs, for the chain)
node rewards/verify.mjs rewards/out/epoch-2/rewards.json               # manifest, sum, hash chain to genesis
node rewards/verify.mjs rewards/out/epoch-2/rewards.json --recompute   # + re-derive everything from the chain
```

`--recompute` indexes the chain from scratch (with your own cache), recomputes the epoch with the same `config.json`, and requires byte-identical output. If anything differs, it prints the differing recipients and keeps the recomputed copy so you can diff it.

## Paying out (owner only)

`pay.mjs` works with **any** file in the shared schema (`kind: "rewards"` or `"contest"`).

```bash
node rewards/pay.mjs rewards/out/epoch-1/rewards.json --from 0xTreasury    # dry run: nothing is sent
LEEWAY_TREASURY_KEY=… node rewards/pay.mjs rewards/out/epoch-1/rewards.json --send --max-recipients 3
node rewards/pay.mjs rewards/out/epoch-1/rewards.json --send --key-file /secure/treasury.key
```

The dry run (the default) prints the manifest check, recipient count, total, treasury token and ETH balance, and a gas estimate.

`--send` refuses unless all of these hold:
- a key is given (env `LEEWAY_TREASURY_KEY` or `--key-file`). The key is never printed, logged or written;
- the RPC chainId equals the file's `chainId`;
- the manifest re-verifies;
- the treasury token balance covers what is left to pay;
- you type the first 8 characters of the manifest at the prompt.

It sends one ERC-20 `transfer` per recipient and waits for each receipt. Every tx is **signed locally first**. Its hash and nonce are appended to `pay-journal.jsonl` (next to the input file) **before** broadcast, and the result after the receipt. Each journal line holds `{address, amount, txHash, status, at}` plus `nonce` and `manifest`.

On restart:
- recipients with a confirmed tx are skipped;
- a `pending` tx is looked up by hash, and if it was mined it is marked confirmed;
- if the tx vanished it is re-sent with the **same nonce**, so the old and new tx can never both land;
- if that nonce has been used by something else, the runner stops and asks you to look.

A crash at any moment never pays anyone twice. A reverted transfer stops the run.

Safe procedure:
1. `verify.mjs` the file, ideally with `--recompute`.
2. Dry run.
3. Fund the treasury with the tokens plus ETH for gas.
4. `--send --max-recipients 3` and check those txs on the explorer.
5. `--send` for the rest.
6. Commit `rewards.json`, `rewards.csv` and `pay-journal.jsonl` so the payout txs are public too.

## What the owner must decide

Everything in `config.json` marked PLACEHOLDER is an example, not a commitment:

- **Epochs**: start and end (UTC, whole seconds), cadence, and `poolTokens` per epoch.
- **Where the pool comes from**: the treasury wallet that pays.
- **`minTwabTokens`** (dust threshold) and **`maxShareBps`** (per-wallet cap).
- **Exclusions**:
  - confirm the auto-detected Pons curve/pool `0x8366a39cc670b4001a1121b8f6a443a643e40951` (see below);
  - add team, treasury and market-maker wallets with reasons;
  - decide what happens after graduation: any new DEX pool is a contract, so it is excluded automatically, but listing it explicitly documents it.
- **Contract wallets**: which smart-contract wallets (for example a holder's Safe) to allowlist in `includeContracts`.
- **`treatDelegatedAsContract`**: whether EIP-7702 delegated EOAs count as wallets (default: yes, they do).
- **RPC**: whether to run compute right after epoch end on the public RPC, or use an archive RPC.

### How the Pons curve/pool was identified

In the launch transaction (block 129188988):
- the full 1,000,000,000 supply was minted to `0x1342…4ced`, the Pons factory;
- it was passed to `0xf444…c03e` (a contract whose `factory()` returns the Pons factory);
- it was then deposited into `0x8366…0951`.

`0x8366…0951` is a contract, it has been the largest holder ever since (~30–34% of supply), and it is on one side of most transfers (538 of the first 749). That pattern matches a bonding curve that sells to buyers. It does not expose Uniswap-style `token0()`/`token1()`. Its `owner()` is `0x2bad8182c09f50c8318d769245bea52c32be46cd`. Since it is a contract it would be excluded by `excludeContracts` anyway; it is also listed explicitly so the reason shows in the output. The owner should confirm it from Pons documentation.
