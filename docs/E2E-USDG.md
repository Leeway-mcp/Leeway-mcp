# E2E · x402 in USDG on Robinhood Chain (the live payment)

Status: **part of 1.9.0, the first npm release that carries USDG; not on npm yet.** Offline end to end against a recording of Robinhood Chain mainnet: **done** (`test/x402-usdg-e2e.js` and `scripts/e2e-usdg-live.mjs --mock`, both in `run-tests.mjs`). Read-only run against mainnet (`--live` of the test): **passed on 2026-12-21**, nothing broadcast. One live payment, with a development build: **done on 2026-12-21** (below): $0.008623 (8623 base units) to the merchant's pre-trade check, from a throwaway wallet under a $0.02 budget session, by `scripts/e2e-usdg-live.mjs --live` on `2b9c9a52` (all 15 checks passed), settled by the merchant's facilitator in Robinhood Chain block 143,520,070 (transaction `0x09b9cad89a1403beb72bc48217872b6930ae079cab6c5eed90cb98450fcead9c`, also on the site's [on-chain receipts page](https://leeway.icu/receipts.html)).

## The merchant's rules for Robinhood Chain, and where Leeway meets them

A merchant on Robinhood Chain (an x402 pre-trade check, the merchant this guide pays) sent these on 2026-12-21:

| The merchant's rule | Leeway | Checked by |
|---|---|---|
| USDG `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`, 6 decimals | the pin in `server/src/data.js` (`X402_USDC.robinhood`): that address, "Global Dollar" version "1", 6 decimals; name, decimals and `DOMAIN_SEPARATOR()` are read from the contract before every signature | `test/x402-usdg.js`, `test/x402-usdg-e2e.js` (also against mainnet with `--live`) |
| x402 v2 only: `PAYMENT-SIGNATURE`, not `X-PAYMENT` | USDG is paid in x402 v2 only (`x402Versions: [2]`). A USDG option in an x402 v1 body is refused before anything is signed: Leeway would answer a v1 body with `X-PAYMENT`. The merchant's 402 carries both a v2 header (Base USDC and USDG) and a v1 body (Base USDC only); Leeway reads the header and answers with `PAYMENT-SIGNATURE` | `test/x402-usdg.js` (v1 body refused, the merchant's two-part 402 paid with `PAYMENT-SIGNATURE`), `test/x402-usdg-e2e.js`, the stand-in merchant of `--mock` |
| Sign the exact amount of the `eip155:4663` accepts entry | the authorization's `value` is the entry's `amount` as an integer of base units, never converted through USD (USD is used for the limits only). 8623 is signed as 8623, 5001 as 5001 | `test/x402-usdg-e2e.js` |
| `validBefore` at most 600 s ahead | `validBefore` is now + the entry's `maxTimeoutSeconds`, at least 10 s and at most 300 s (80 s for this merchant); `validAfter` is now − 30 s. Same rule for USDC | `test/x402-usdg-e2e.js` (the merchant's 80 s; a 3600 s `maxTimeoutSeconds` still gives at most 300 s) |

The merchant asked to be sent the transaction hash once it is out.

## What the end-to-end test shows

`node test/x402-usdg-e2e.js` (offline, in `run-tests.mjs`) pays the merchant's captured 402 (`server/test/fixtures/x402-usdg/merchant-402.json`, identifying details replaced with neutral stand-ins) through `x402_pay`'s own code to an in-process merchant that does what a facilitator does:

- every signature is recovered with the contract's own `DOMAIN_SEPARATOR()` and `TRANSFER_WITH_AUTHORIZATION_TYPEHASH()`: the EIP-712 digest is built from those two words, not from a domain object;
- a payment Leeway signed was executed by Robinhood Chain mainnet in `eth_simulateV1`, with the payer's balance set to $0.10 by a state override: `Transfer` to the merchant's pay_to for exactly 8623, `AuthorizationUsed`, the nonce spent, the balances moved by exactly the price. Without the balance the contract answers `InsufficientFunds()`; with one unit more, `InvalidSignature()`. That run is recorded in `server/test/fixtures/x402-usdg/robinhood-chain.json` (block 143383297) and checked offline;
- which option is paid: the merchant lists Base USDC ($0.005623) first and USDG ($0.008623) second. With `base` and `robinhood` enabled, Base USDC is paid (the merchant's order decides, the order of `LEEWAY_EXECUTION_CHAINS` does not); with `robinhood` only, USDG;
- limits in USD: the $0.008623 USDG payment is above a $0.006 micro-allowance and goes to the owner ("Pay $0.008623 USDG to <merchant host>"); a $0.01 session covers one and not a second; 60000 units ($0.06) is above a $0.05 per-transaction limit; 2000000 units ($2) is above a $1 hard cap and denied;
- the ledger records `asset: "USDG"`, `chain: "robinhood"`, the USDG token address and the base units (`USDC` and `base` for the Base payment), and verifies.

`node test/x402-usdg-e2e.js --live` does the same with read-only calls to `https://rpc.mainnet.chain.robinhood.com` (any method that is not a read is refused before it is sent) and executes each new payment in `eth_simulateV1` on the current chain state. It also fails if `DOMAIN_SEPARATOR()`, the typehash or the EIP-1967 implementation (`0x68184C449E1a8f34fA18d289737129FD27B66f8F` on 2026-12-21) changed: run it before the live payment. `--live --record` rewrites the recording. No anvil or hardhat is needed: the node's `eth_simulateV1` with a state override is the fork.

## The live payment (owner step)

One payment of **$0.008623 in USDG** to the merchant's pre-trade check (symbol NVDA; its URL is given in `E2E_USDG_URL`, there is no default), from a **throwaway wallet**, by the real Leeway MCP server, through `scripts/e2e-usdg-live.mjs`. The script is in the repository, not in the npm package: run it from a checkout of the branch, in the `server` folder, after `npm ci`.

The wallet needs USDG only, no ETH: Leeway signs an EIP-3009 authorization and the merchant's facilitator submits it and pays the gas.

### 1. Rehearse (no money, nothing signed for real)

```bash
npm run e2e:usdg-mock                        # offline: a stand-in merchant and the recorded chain, 16 checks
node test/x402-usdg-e2e.js --live            # read-only against mainnet: the contract is still what was pinned
```

### 2. A throwaway wallet

Make a new key in a file only you can read, outside the repository. This prints the address only:

```bash
node -e "const {generatePrivateKey,privateKeyToAccount}=require('viem/accounts');const k=generatePrivateKey();require('fs').writeFileSync(process.argv[1],JSON.stringify({privateKey:k}),{mode:0o600});console.log(privateKeyToAccount(k).address)" /path/to/usdg-throwaway.json
```

Send **about $0.10 of USDG on Robinhood Chain** (contract `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`) to that address from your own wallet. Check it arrived: `https://robinhoodchain.blockscout.com/address/<address>`. The script refuses a wallet holding more than $1 of USDG.

### 3. Preflight (read-only, nothing signed)

```bash
E2E_USDG_URL='<the merchant URL, https, with ?symbol=NVDA>' E2E_USDG_KEY_FILE=/path/to/usdg-throwaway.json node scripts/e2e-usdg-live.mjs --preflight
```

PowerShell: `$env:E2E_USDG_URL='<the merchant URL>'; $env:E2E_USDG_KEY_FILE='C:\path\usdg-throwaway.json'; node scripts/e2e-usdg-live.mjs --preflight`

`E2E_USDG_URL` is required for `--preflight` and `--live` (https only; the script refuses to start without it).

It checks the chain id (4663), that USDG still reports "Global Dollar", 6 decimals and the recorded `DOMAIN_SEPARATOR()`, the wallet's balance, and the merchant's live 402 (an unpaid GET: x402 v2 header, exact USDG on `eip155:4663`, at most $0.01).

### 4. Pay

```bash
E2E_USDG_URL='<the merchant URL>' E2E_USDG_KEY_FILE=/path/to/usdg-throwaway.json node scripts/e2e-usdg-live.mjs --live
```

What the run does, in this order:

1. The preflight checks again. A wallet with less USDG than the price stops the run here: **nothing is signed**.
2. A new owner key **for this run only**, in the evidence folder (`state/owner-key.json`): `owner-key init` asks you for a new passphrase twice. It is made before the server's first start, so the owner is "confirmed (first start)" (1.9.0).
3. The real Leeway MCP server starts over stdio with every store in the evidence folder: execution on `robinhood` only, the micro-allowance $0, approval required and no approval channel, $0.01 per transaction, $0.05 a day and hard cap. Only a session can pay.
4. `session start` asks for the passphrase again: $0.02 budget, the merchant's host (from `E2E_USDG_URL`) only, at most $0.01 and **one** payment, 1 hour.
5. `x402_quote`, then `x402_pay` with `max_usd` 0.01. Expected: `paid`, USDG on robinhood, $0.008623, `approved_by: session:<id>`.
6. The transaction hash from the merchant's `PAYMENT-RESPONSE` is read on chain (up to 3 minutes): status 1, `Transfer(wallet → 0x3c7022c492bAD845106430dB43D1A3fBFB88f3eB, 8623)` and `AuthorizationUsed(wallet, nonce)` from USDG, and the wallet's balance down by exactly 8623 units.
7. `verify_ledger` and `leeway-mcp ledger verify` on the evidence folder; the ledger must hold exactly one x402 spend, asset USDG on robinhood, 8623 units.

The default evidence folder is `server/e2e-usdg-<time>` (in `server/.gitignore`; `E2E_USDG_OUT` sets another). Exit codes: 0 every check passed, 1 a check failed, 2 refused (wrong chain, USDG changed, wallet not funded or holding more than $1, the 402 not as expected).

### 5. What to check, and what to send back

- The transaction: the script prints `https://robinhoodchain.blockscout.com/tx/<hash>`. On Blockscout: status success, a call to the USDG contract (`transferWithAuthorization`) sent by the merchant's facilitator, a token transfer of **0.008623 USDG** from your throwaway wallet to `0x3c7022c492bAD845106430dB43D1A3fBFB88f3eB`. Send the hash to the merchant, as they asked.
- The ledger: `ledger-verify.txt` says `ledger OK`; `evidence.json` → `ledger_spends` has one entry with `asset: "USDG"`, `chain: "robinhood"`, `amountRaw: "8623"`, `valueUsd: 0.008623`.
- Send back `evidence.json`, `verify-ledger.json`, `ledger-verify.txt` and `leeway-stderr.log`. Not `state/` (it holds the run's owner key file) and never the wallet key file. The script writes no key into the evidence; `evidence.json` holds the wallet address only.

## Rollback

- **No USDG in the wallet (or less than the price):** the script stops before the server starts. Nothing is signed, nothing is recorded. Fund the wallet, or stop here.
- **The USDG contract changed** (preflight: `DOMAIN_SEPARATOR` not the recorded one; or the test's `--live` reports a new implementation): nothing is signed. Leeway itself refuses too (it reads the domain before every signature). Do not pay; the pin needs a review.
- **The merchant refuses the payment** (`payment_failed`, or `paid` without a transaction hash): an authorization was signed and sent, so Leeway records it against the limits. It can be settled only until its `validBefore`, 80 s after it was made (the merchant's `maxTimeoutSeconds`); after that it is void. Check the wallet's page on Blockscout: if the USDG did not move, nothing was paid. Do not run `--live` again with the same evidence folder: start over with a new one after reading `leeway-stderr.log`.
- **Anything else:** the most that can leave the wallet is what is in it (about $0.10). The session allows one payment of at most $0.01 and expires after 1 hour; nothing outside the evidence folder is touched (your own `~/.leeway-mcp` and MCP client configs are not used). Delete the key file when done, or sweep the remaining USDG first with your own wallet software (a plain USDG transfer through Leeway needs a human by design).

## Not covered

- Payments through an MCP client (Claude, Cursor): the same server and the same `x402_pay`, but not this script.
- `upto` in USDG (refused: exact only), USDG outside `x402_pay` (a plain transfer needs a human), MPP on Robinhood Chain (no MPP network for chain 4663).
- Other merchants on Robinhood Chain (a paid-data API's captured 402 is in `test/x402-usdg.js`, not paid live).
