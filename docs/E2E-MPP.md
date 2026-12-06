# E2E · MPP preview

Status: **preview.** e2e against a local reference server: **done** (2026-12-06) · live run against a third-party MPP merchant on
a testnet: **owner step, not yet run.** The MPP preview ([MPP.md](MPP.md)) stays off by default (`LEEWAY_MPP=preview`) and stays a
preview after both.

## 1. Local run against a reference server (done)

```
cd server
npm run test:mpp-e2e          # offline, about 6 s, part of npm test
npm run test:mpp-e2e-anvil    # the same scenarios on an anvil fork of Base Sepolia (opt-in, see below)
```

`server/test/mpp-e2e/` holds three test-only pieces and a runner:

| File | What it is |
|---|---|
| `reference-server.mjs` | A small MPP merchant, **test-only, not `mppx` and not for production**, written from the current drafts (sources below). It issues `WWW-Authenticate: Payment` challenges with the core draft's HMAC-SHA256 id binding, and checks a credential the way the drafts say: the field the challenge selected, the echo and the binding, single use, `expires`, then for an EIP-3009 `authorization` payload `to` = recipient, `value` = amount, the challenge-bound nonce (`usdc` draft; `evm` as `mppx` computes it), `validBefore` / `validAfter`, the `did:pkh` source and the signature against the token's EIP-712 domain read from the chain. It simulates `transferWithAuthorization`, submits it with its own key (it pays the gas), waits for the receipt and the `Transfer` log, then serves the content with a `Payment-Receipt` (`Cache-Control: private`). Errors are 402 with a fresh challenge, `Cache-Control: no-store` and an RFC 9457 body (`invalid-challenge`, `payment-expired`, `malformed-credential`, `verification-failed`, ...). It shares no code with Leeway's `src/mpp.js`: its own JCS, binding, nonces and signature check |
| `local-chain.mjs` | Default chain: a JSON-RPC stub (not an EVM) holding Circle USDC at its pinned Base Sepolia address, with FiatTokenV2_2's EIP-3009 rules (not yet valid, expired, nonce used, signature, balance) for `eth_call` and for the merchant's signed transaction, and receipts with `AuthorizationUsed` and `Transfer` |
| `leeway-preload.mjs` | Loaded into the Leeway process: Base Sepolia RPC = the local chain; only loopback hosts are reachable (GoPlus gets a canned "not flagged" answer); everything else is refused |
| `run.mjs` | Starts the chain, the reference server and the real Leeway MCP server over stdio (`LEEWAY_MPP=preview`, throwaway keys, every store in a temp dir), plays the scenarios as an agent would (MCP tool calls), approves through the CLI (`leeway-mcp approve <id>`) like an owner, and checks every outcome against the merchant's log, the ledger and the chain |

The loop for every scenario: agent tool call (`x402_quote` / `x402_pay`) → 402 with a Payment challenge → Leeway's checks and policy
(limits, approvals, idempotency, ledger) → credential → the reference server verifies and settles on the local chain → content and
receipt → Leeway reads the settlement from the chain and records the spend.

With `--anvil` (`ANVIL_BIN`, `PATH` or `~/.foundry/bin`; `E2E_FORK_RPC`, default `https://sepolia.base.org`), settlement runs on an
anvil fork of Base Sepolia instead: the **deployed Circle USDC contract** checks every authorization Leeway signed. The fork reads
public chain state from that RPC; every transaction stays on the local fork (test USDC minted there through the impersonated
`masterMinter`). Without anvil or the RPC it skips (exit 0), or fails with `--require`. It is not in `npm test` because it needs anvil
and a network read.

Limits used: micro-allowance $0.10, per-transaction limit $1, hard cap $2, daily $10, `LEEWAY_REQUIRE_APPROVAL=false`.

### Result (2026-12-06)

Both modes: 11 of 11 scenarios passed. Stub: about 6 s. Anvil fork (anvil 1.10.1, Base Sepolia block 68350321): about 23 s.

| Scenario | Expected | Observed |
|---|---|---|
| Within limits, `usdc` method, $0.05 | quote payable; paid; merchant verifies and settles; content served; receipt `reference` = the settlement transaction; ledger `tool: mpp` | paid, `settlement: confirmed_onchain`, receipt reference = the merchant's transaction, ledger `mpp/usdc` $0.05 |
| Within limits, `evm` method, $0.03 | paid with the `mppx` challengeHash nonce | paid, `confirmed_onchain`, ledger method `evm` |
| Over the per-call cap ($5 > hard cap $2; $0.30 > `max_usd` $0.20) | blocked before signing; no credential reaches the merchant; no ledger spend; balance unchanged | `policy denied (exceeds hard cap of $2)`; `... $0.3 is above max_usd $0.2`; 0 credentials sent |
| Approval required ($1.50 > per-transaction limit $1), with an `idempotency_key` | parked, nothing sent; key replay returns the same `approval_id`; owner approves; the retry pays once (fresh challenge, same amount, recipient, asset, network); key replay returns the recorded outcome; the approval is single use | `pending_approval` twice with one id; CLI `approved`; retry paid $1.50, `approved_by` = the approval; replay `paid` with the same receipt reference and `idempotency.state: replayed`; reuse `blocked: approval ... was already used`; 1 credential, 1 ledger spend |
| Replayed challenge (the merchant re-issues an id it was already paid for) | first paid; second refused before signing | second `blocked: challenge ... was already settled on base-sepolia (its EIP-3009 nonce is used)`; 1 credential |
| Replayed credential (the scenario-1 credential sent to the reference server again) | 402 `invalid-challenge`, fresh challenge, `no-store`, no receipt, no second settlement | as expected |
| Malformed challenge (duplicate auth-param; `request` not JCS-canonical) | refused before signing | `malformed challenge: duplicate parameter "realm"`; `request is not JCS-canonical JSON` |
| Expired challenge (30 s ago; within 10 s; no `expires`) | refused before signing | `challenge expired at ...`; `challenge expires at ..., within 10 s`; `challenge has no expires` |
| Expired challenge at the reference server (a valid credential after `expires`) | 402 `payment-expired`, no settlement | as expected |
| Unsupported method (`tempo`, `stripe`) | refused as [MPP.md](MPP.md) says; quote row unpayable | `method "tempo" is not supported ... (Tempo is not a Leeway chain yet)`; `"stripe" ... (no Stripe or Link credential on the agent side)` |
| Ledger, receipts and chain agree | `verify_ledger` ok; spends = settlements; the payee received exactly what the ledger charged; `spend_report` groups it under `mpp` | ok; 4 spends = 4 settlements = $1.60 = payee balance = the agent's decrease; the Leeway process broadcast nothing |

### Found and fixed by the run

1. **An idempotent replay of an MPP payment lost its receipt.** `compactOutcome` (idempotency.js) kept only the x402 receipt shape,
   so a replay under the key said `paid` without the settlement `reference`, the challenge, the method or the settlement read, and the
   record expired after 24 hours instead of the 7 days a record naming a transaction keeps. Fixed, with tests in `test/idempotency.js`.
2. **A challenge expiring within 10 s was reported as "expired at <a future time>".** The reason now says `expires at <time>, within
   10 s`; an expired one says `expired at`. Both are still refused before signing (`test/mpp.js`).

### What the local run proves, and what it does not

It proves that Leeway, as shipped behind `LEEWAY_MPP=preview`, runs the whole loop through its real MCP server: it reads challenges
from, and is verified by, an implementation that shares no code with it, refuses the ones the docs say it refuses before anything is signed, applies limits, approvals and
idempotency keys as documented, produces credentials that a strict verifier accepts and (with `--anvil`) that the deployed Circle USDC
contract executes, and keeps a ledger that matches the chain.

It does **not** prove:

- interoperability with a **live third-party MPP server** or with `mppx`: the reference server is ours, written from the same reading
  of the drafts, so a misreading shared by both (for example the `evm` nonce, where the draft text and `mppx` disagree) is not caught;
- anything about a public network: no TLS (plain http on localhost, which Leeway allows for loopback only), no mempool, no
  finality, no RPC failures; the default chain is a stub, not an EVM;
- the merchant side of a dual-protocol (x402 + MPP) route, Tempo or Stripe methods, sessions, or request bodies (`digest`).

Spec sources (re-read 2026-12-06; `tempoxyz/mpp-specs` main at commit `981eec3c16` of 2026-12-04, unchanged since MPP.md was written):

| Source | Used for |
|---|---|
| [specs/core/draft-httpauth-payment-01.md](https://github.com/tempoxyz/mpp-specs/blob/981eec3c16/specs/core/draft-httpauth-payment-01.md) | challenge params, HMAC id binding, credential field, `invalid-challenge` / `payment-expired` / `malformed-credential` / `verification-failed`, `Cache-Control`, receipts only on 2xx |
| [specs/intents/draft-payment-intent-charge-00.md](https://github.com/tempoxyz/mpp-specs/blob/981eec3c16/specs/intents/draft-payment-intent-charge-00.md) | server checks (id outstanding, not expired, proof, amount, recipient), single use, no partial access |
| [specs/methods/usdc/draft-usdc-charge-00.md](https://github.com/tempoxyz/mpp-specs/blob/981eec3c16/specs/methods/usdc/draft-usdc-charge-00.md) | `methodDetails` (evm profile), nonce, verification order, server-submitted settlement, receipt fields, replay key |
| [specs/methods/evm/draft-evm-charge-00.md](https://github.com/tempoxyz/mpp-specs/blob/981eec3c16/specs/methods/evm/draft-evm-charge-00.md) | flat `methodDetails`, `transferWithAuthorization(v, r, s)` after an `eth_call`, `Transfer` log check, receipt fields |
| [`mppx`](https://www.npmjs.com/package/mppx) 0.22.7 (latest on 2026-12-06), `src/evm/Types.ts` `challengeHash` (commit `b224b234eb`) | the `evm` nonce as live merchants compute it |

## 2. Live run on a testnet (owner step, not yet run)

The bar for announcing the preview is one real charge against a merchant started from `mppx` on a Circle USDC testnet, recorded
here, like [E2E-0.8.md](E2E-0.8.md) did for on-chain limits. Everything below runs on testnet funds only. A local dry run first:
`npm run test:mpp-e2e-anvil` on the same machine.

### What you need

- Node.js 20 or newer, this repository at the `feat/mpp-e2e` commit (or later), `npm ci` in `server/`.
- An agent wallet with Base Sepolia (or Polygon Amoy) USDC and a little gas: `npx leeway-mcp init-wallet`, then USDC from
  [Circle's faucet](https://faucet.circle.com) to the agent address.
- A second key for the **merchant** (the `mppx` server pays the gas when it submits the EIP-3009 authorization): fund it with testnet
  ETH / POL, and give it an RPC URL for the same chain.
- `mppx` (`npm i mppx viem` in a scratch folder; record the version). The relevant pieces: `mppx/server` `Mppx.create`, the `usdc`
  or `evm` method's `charge(...)`, and the SDK's `challenge` options (notably `expires`: Leeway refuses a challenge without one).

### Merchant (scratch folder, not in this repository)

Write a 40-line `server.mjs` with `mppx`: one route (`/paid`) guarded by a `usdc` charge (`methodDetails.type = "evm"`,
`evm.chainId = 84532`, `decimals: 6`, `credentialTypes: ["authorization"]`), amount `10000` (0.01 USDC), `currency` = Circle USDC on
Base Sepolia `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, `recipient` = the merchant address, **`expires` two minutes ahead**, and a
`Payment-Receipt` on success (mppx issues one). Serve it over https: a local reverse proxy with a self-signed certificate plus
`NODE_EXTRA_CA_CERTS` for the Leeway process, or plain http on `localhost` (Leeway allows plain http for loopback only). Start it,
then from the scratch folder run `npx mppx validate http://localhost:<port>/paid` and keep its output.

Repeat once with the `evm` method (flat `methodDetails`, `credentialTypes: ["authorization"]`) if time allows: this is the method whose
nonce derivation differs between the draft text and `mppx` (MPP.md), so a live acceptance is the proof that Leeway's choice is right.
The local run cannot prove this (section 1).

### Leeway

```
LEEWAY_MPP=preview
LEEWAY_EXECUTION=on
LEEWAY_EXECUTION_CHAINS=base-sepolia
LEEWAY_MICRO_ALLOWANCE_USD=0.1          # the 0.01 charge passes without a prompt
LEEWAY_LEDGER=<fresh file>              # a fresh ledger for the run
```

From an MCP client (or `npx @modelcontextprotocol/inspector node src/index.js`):

1. `x402_quote` on the merchant URL: expect one row with `protocol: "mpp"`, `method`, `payable: true`, `amount_usd: 0.01`,
   `chain: "base-sepolia"`, and `settles.protocol === "mpp"`. Record the row.
2. `x402_pay` on the same URL with an `idempotency_key`: expect `status: "paid"`, `protocol: "mpp"`, `settlement: "confirmed_onchain"`
   (or `unconfirmed` with the note if the merchant's transaction is still pending; call `verify_ledger` and look up the receipt
   `reference` on the explorer), the receipt and the content. Record the full result (redact nothing but the URL's query if it carries
   a key). Call it again with the same key and arguments: expect the recorded outcome (`idempotency.state: "replayed"`, the same
   receipt `reference`) and nothing new in the merchant log.
3. Call `x402_pay` again on the same URL without a key: expect either a fresh challenge paid once more (new id) or, if the merchant
   re-issues the same challenge, `blocked` with "already settled" or "already signed". Record which.
4. `spend_report` grouped by tool must show `mpp`; `verify_ledger` must be `ok: true`; `radar_alerts` should show `first_counterparty`
   for the merchant host and no `re_signed_nonce`.
5. Negative check: restart the merchant **without** `expires` and call `x402_pay`: expect `blocked` with the "no expires … mppx merchants
   set no expires by default" reason and nothing signed (the merchant log shows no credential).

### Record

Fill in and commit:

| Item | Value |
|---|---|
| Date, operator | |
| `mppx` version, Node version, Leeway commit | |
| Chain, USDC contract, merchant address, agent address | |
| Method(s) run (`usdc`, `evm`) | |
| Transaction hash of the settlement (from the receipt `reference`, checked on the explorer) | |
| `x402_quote` row and `x402_pay` result (JSON) | |
| Outcome of step 2 (replay), step 3 and step 5 | |
| Anything that did not match MPP.md or the local run | |

Then change "pending a live run" in CHANGELOG.md, README.md and MPP.md to "live run recorded in docs/E2E-MPP.md (<date>)", and the
ROADMAP rows to "live run: recorded". The feature stays a preview until the owner decides otherwise.
