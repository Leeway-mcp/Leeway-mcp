# E2E · one live MPP charge on a testnet (to be run by the owner)

Status: **not yet run.** The MPP preview ([MPP.md](MPP.md)) is tested offline against a mock merchant that follows the drafts and the
`mppx` source. Before the preview is announced, one real charge against a merchant started from `mppx` on a Circle USDC testnet must be
made and recorded here, like [E2E-0.8.md](E2E-0.8.md) did for on-chain limits. Everything below runs on testnet funds only.

## What you need

- Node.js 20 or newer, this repository at the `feat/mpp` commit (or later), `npm ci` in `server/`.
- An agent wallet with Base Sepolia (or Polygon Amoy) USDC and a little gas: `npx leeway-mcp init-wallet`, then USDC from
  [Circle's faucet](https://faucet.circle.com) to the agent address.
- A second key for the **merchant** (the `mppx` server pays the gas when it submits the EIP-3009 authorization): fund it with testnet
  ETH / POL, and give it an RPC URL for the same chain.
- `mppx` (`npm i mppx viem` in a scratch folder; the version used is recorded below). The relevant pieces: `mppx/server` `Mppx.create`,
  the `usdc` or `evm` method's `charge(...)`, and the SDK's `challenge` options (notably `expires`: Leeway refuses a challenge without one).

## Merchant (scratch folder, not in this repository)

Write a 40-line `server.mjs` with `mppx`: one route (`/paid`) guarded by a `usdc` charge (`methodDetails.type = "evm"`,
`evm.chainId = 84532`, `decimals: 6`, `credentialTypes: ["authorization"]`), amount `10000` (0.01 USDC), `currency` = Circle USDC on
Base Sepolia `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, `recipient` = the merchant address, **`expires` two minutes ahead**, and a
`Payment-Receipt` on success (mppx issues one). Serve it over https: a local reverse proxy with a self-signed certificate plus
`NODE_EXTRA_CA_CERTS` for the Leeway process, or plain http on `localhost` (Leeway allows plain http for loopback only). Start it,
then from the scratch folder run `npx mppx validate http://localhost:<port>/paid` and keep its output.

Repeat once with the `evm` method (flat `methodDetails`, `credentialTypes: ["authorization"]`) if time allows: this is the method whose
nonce derivation differs between the draft text and `mppx` (MPP.md), so a live acceptance is the proof that Leeway's choice is right.

## Leeway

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
2. `x402_pay` on the same URL: expect `status: "paid"`, `protocol: "mpp"`, `settlement: "confirmed_onchain"` (or `unconfirmed` with the
   note if the merchant's transaction is still pending; call `verify_ledger` and look up the receipt `reference` on the explorer), the
   receipt and the content. Record the full result (redact nothing but the URL's query if it carries a key).
3. Call `x402_pay` again on the same URL right away: expect either a fresh challenge paid once more (new id) or, if the merchant re-issues
   the same challenge, `blocked` with "already settled" or "already signed". Record which.
4. `spending_report` grouped by tool must show `mpp`; `verify_ledger` must be `ok: true`; `radar_alerts` should show `first_counterparty`
   for the merchant host and no `re_signed_nonce`.
5. Negative check: restart the merchant **without** `expires` and call `x402_pay`: expect `blocked` with the "no expires … mppx merchants
   set no expires by default" reason and nothing signed (the merchant log shows no credential).

## Record

Fill in and commit:

| Item | Value |
|---|---|
| Date, operator | |
| `mppx` version, Node version, Leeway commit | |
| Chain, USDC contract, merchant address, agent address | |
| Method(s) run (`usdc`, `evm`) | |
| Transaction hash of the settlement (from the receipt `reference`, checked on the explorer) | |
| `x402_quote` row and `x402_pay` result (JSON) | |
| Outcome of step 3 and step 5 | |
| Anything that did not match MPP.md | |

Then change "pending a live run" in CHANGELOG.md, README.md and MPP.md to "live run recorded in docs/E2E-MPP.md (<date>)".
