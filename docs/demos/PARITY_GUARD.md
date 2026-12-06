# Parity Guard demo: refusing a tokenized-stock buy that costs more than the share

A two-minute, reproducible run of the equity guard that `execute_swap` applies before it would buy a tokenized
share on Robinhood Chain. It runs **offline by default** on recorded fixtures, prints plain text, and never builds,
signs or sends a transaction. The same run is part of `npm test` (`server/test/parity-guard-demo.js`), so the
output in [`expected-output.txt`](../../examples/demos/parity-guard/expected-output.txt) is what the current code
really prints.

```bash
node examples/demos/parity-guard/demo.mjs          # offline: recorded fixtures, network calls are refused
node examples/demos/parity-guard/demo.mjs --live   # read-only public RPC + Yahoo + KyberSwap, no keys
```

Requirements: Node.js 18 or newer and this repository checked out (the demo imports `server/src/equities.js`; it
needs no `npm install`).

## What it shows

The token is `RHAAPL` (Apple • Robinhood Token, contract `0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9`), priced
from the issuer's Chainlink feed "Robinhood AAPL / USD" read on chain. One token is `uiMultiplier()` shares, so the
guard compares `feed / (reference × uiMultiplier) − 1` with the band (`LEEWAY_EQ_PARITY_BAND_PCT`, default ±0.5 %).
The buy is a recorded KyberSwap quote, 0.01 WETH → 0.037 RHAAPL (about $12.95), the value `execute_swap` passes
on as `value_in_usd`.

| # | Scenario | Guard | Why |
|---|---|---|---|
| 1 | Friday 15:30 ET, feed 26 minutes old, Yahoo reference $345.87 | **allow** | parity −0.232 %, inside ±0.5 %; trade cap, position cap, market hours and leverage pass. The demo stops where `execute_swap` would go on to simulation, the spending policy and the owner's approval |
| 2 | Same feed, the share gapped down to $335.00 (a labelled **synthetic** what-if) | **deny** | `RHAAPL trades 3.005% above AAPL (band 0.5%): paying more than the real share`. `execute_swap` returns `{ status: "blocked", reason: "equity guardrails" }` and records `policy_denied` |
| 3 | The same feed round read again on Monday 10:00 ET, 66 h 56 min after its update | **deny** | `NO_PRICE: feed is stale: updated 240984s ago, max 86400s (heartbeat 86400s); fails closed, no price means no trade`. A Robinhood token with no usable price is denied, not sent to a human |

Scenario 3 is the fail-closed rule: the issuer feed is the only price of a Robinhood token, so a feed older than its
24 h heartbeat (or a paused token, a changed beacon, a missing reference price, an unreachable RPC) means **deny**,
never a guess and never an approval prompt. `LEEWAY_EQ_FEED_MAX_AGE_S` can only tighten this.

## Fixtures

Everything in [`examples/demos/parity-guard/fixtures/`](../../examples/demos/parity-guard/fixtures/) was recorded
read-only on 2026-12-05 and is replayed at fixed clocks; the token, feed and router addresses are the real ones.

| File | What | Recorded how |
|---|---|---|
| `chainlink-feed.json` | Beacon slot, `uiMultiplier()`, `paused()`, `oraclePaused()`, feed `decimals()` and `latestRoundData()` of the five registry tokens at block 130864989 | `eth_getStorageAt` + `eth_call` on `https://rpc.mainnet.chain.robinhood.com` |
| `reference-quotes.json` | Yahoo Finance quotes (`recorded`) and the one **synthetic** `gap_down` price for scenario 2, marked `"synthetic": true` | the server's `referenceQuote()` |
| `dex-quote.json` | KyberSwap route 0.01 WETH → RHAAPL on Robinhood Chain | the aggregator's `/routes` endpoint, the same one `swap_quote` uses |

Offline, the demo replaces `fetch` with a function that throws, and the test additionally disables every socket
in the child process: a gap in the fixtures cannot be papered over by a live call.

`--live` reads the token and feed from Robinhood Chain, the reference from Yahoo and a fresh KyberSwap quote, then
derives the two what-if scenarios from the live values (reference −3.14 %; the clock moved 25 h and into the next
regular session). Outside US market hours scenario 1 ends in `deny` on `market_hours`; the printed checks say so.

## What it does not show

- No swap is executed, with or without `--live`. Buying on Robinhood Chain needs `LEEWAY_EXECUTION_CHAINS=robinhood`,
  a funded agent wallet, and passes the normal spending policy, limits and approvals after this guard.
- The guard protects against **overpaying for a tokenized share**. It does not make stock tokens available where
  they are not (they are not offered to US residents), and a Robinhood token is a tokenized share with its own rules
  (pause flag, role-gated mint/burn, chain-level transaction screening), not the share itself.

Related: the equity tools in the [README](../../README.md#tools), the research notes in
[`docs/research/robinhood-chain-equities.md`](../research/robinhood-chain-equities.md), and the registry check
`npm run robinhood-stocks` (prints a diff against the issuer's on-chain factory, never edits the list).
