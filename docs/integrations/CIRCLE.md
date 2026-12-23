# Circle Agent Stack with Leeway (preview)

Status: **preview, ships in 1.9.0** (built as 1.7.0, which was not published on its own). Everything on this page is off unless the MCP client's environment sets `LEEWAY_CIRCLE=preview`. A config file can only set it to `off`. Gateway nanopayments on Arc testnet were run live by the owner on 2026-12-20 ([E2E-CIRCLE.md](../E2E-CIRCLE.md#live-run-on-2026-12-20): 16 of 16 after the validity fix); the `circle` signer and Circle's hosted facilitator have not been run against Circle's live services yet. The tests run offline against mocked endpoints and a local stand-in for Arc testnet; the first live run is an owner-run script on Arc testnet ([E2E-CIRCLE.md](../E2E-CIRCLE.md)), and the owner's release gate applies.

Leeway is the control layer in front of the agent's wallet. Before anything is signed, it decides the limits, the policy file, budget sessions, grants, owner approvals, reservations and the hash-chained ledger. Circle provides the rails and, optionally, the wallet that signs:

| Circle piece | What it does | What Leeway does with it |
|---|---|---|
| USDC | the settlement asset | pinned per chain; its EIP-712 domain is read from the contract before every signature |
| Arc | Circle's L1, USDC as gas | `arc` (5042) and `arc-testnet` (5042002) become known chains under the preview |
| Gateway Nanopayments | batched x402 settlement from a Gateway balance, sub-cent prices | pays Gateway x402 options under every Leeway limit, counted to the micro-dollar |
| Circle facilitator (hosted x402) | verifies and settles x402 `exact` / `upto` for sellers | nothing new: Leeway already pays `exact` (EIP-3009) and `upto` (Permit2, reserved at the maximum) the way that facilitator settles them |
| Developer-controlled wallets | Circle holds the key (MPC), the developer's API key and entity secret authorize signing | `LEEWAY_SIGNER=circle`: Leeway decides, Circle signs typed data |
| Agent Wallets / Circle CLI | the agent's own wallet, run through the `circle` CLI | not integrated (see open questions) |

Leeway is not a wallet, a facilitator or a settlement service. It does not hold or move a Gateway balance.

## Turning it on

```json
{
  "mcpServers": {
    "leeway": {
      "command": "npx",
      "args": ["-y", "leeway-mcp"],
      "env": {
        "LEEWAY_CIRCLE": "preview",
        "LEEWAY_EXECUTION_CHAINS": "arc-testnet,base-sepolia"
      }
    }
  }
}
```

`LEEWAY_CIRCLE` accepts `off` (default) or `preview`. Any other value is a configuration error and counts as `off`.

**Upgrade every Leeway process that shares the ledger to 1.9.0 or later (or a 1.8.0 build) before you turn it on, a 1.6.0 or 1.7.0 build included** (other MCP clients, the firewall, containers, pinned `npx` versions). A Gateway payment is a ledger reservation first (step 3 below). After a crash, a 1.6.0 process releases a lapsed `x402-gateway` hold as expired instead of recording it as a spend (step 5), and once it is released 1.7.0 never books it: a Gateway authorization that may have been sent would not be counted. A process older than 1.6.0 does not count the reservation at all.

## Arc

| | Arc testnet | Arc mainnet |
|---|---|---|
| Leeway chain | `arc-testnet` | `arc` |
| Chain id / CAIP-2 | 5042002 / `eip155:5042002` | 5042 / `eip155:5042` |
| RPC | `https://rpc.testnet.arc.io` | `https://rpc.mainnet.arc.io` |
| USDC (ERC-20 interface, 6 decimals) | `0x3600000000000000000000000000000000000000` | same |

Sources: https://docs.arc.io/arc/references/rpc-endpoints.md and https://docs.arc.io/arc/references/contract-addresses.md. The USDC EIP-712 domain (`"USDC"`, version `"2"`) comes from the `/supported` example in https://developers.circle.com/openapi/facilitator-service.yaml. As for every pinned token, Leeway reads `name()`, `version()` and `decimals()` from the contract before signing. If any differs, it refuses and signs nothing.

Gas on Arc is paid in USDC. The native balance has 18 decimals; the ERC-20 interface has 6. Leeway values Arc gas at the USDC price.

## Gateway Nanopayments (batched x402)

A Gateway option is an x402 v2 option with `scheme: "exact"` and `extra.name: "GatewayWalletBatched"`. Leeway pays it like this:

1. **Checks.** The option must have:
   - `extra.version` equal to `"1"` (USDC). Version `"2"` and any `salt` are refused; those are EURC and cirBTC.
   - `extra.verifyingContract` equal to the pinned GatewayWallet of that chain.
   - a positive amount.
   - no `assetTransferMethod`, no `splits`, and a `paymentFlow` that is either absent or `authorization`.

   Gateway options in x402 v1 are refused.
2. **Reads from the chain.** The GatewayWallet must have code, and `availableBalance(USDC, agent)` must cover the price. If the balance is too low and the merchant also offers a plain option Leeway pays, that option is used instead and `gateway_skipped` says why. Otherwise the payment is blocked and nothing is signed. `x402_quote` runs the same check, so it names the option `x402_pay` will settle. A `pay_to` equal to the agent's own address is refused, because Gateway refuses `self_transfer`.
3. **Decision.** The decision is the same as for any x402 payment: limits, counterparty budgets, the policy file, budget sessions, grants, owner approvals and the radar pause. The amount is charged exactly; Gateway's `amount_mismatch` rule means the signed value is the settled value.
   - Intent mandates and portable mandates do **not** cover a Gateway payment: above the limits, the owner decides, even when a mandate names the payee.
   - An owner approval for a Gateway payment names the rail, the GatewayWallet and the authorization's validity in seconds (the days the approval request shows), so it does not cover a plain `exact` payment of the same amount to the same payee, nor the same payment with a longer validity, and it is used once.
   - On-chain limits (`LEEWAY_ONCHAIN_LIMITS`) do not fund a Gateway payment, so with them on the owner decides, as for `upto`.
   - **Reservation.** Whatever lets the payment through holds its price as a ledger reservation (`reservation_opened`, protocol `x402-gateway`) under the ledger lock, before anything is signed, as 1.6.0 does for `upto` payments and MPP charges. It counts against every limit in every process that shares the ledger. The hold lasts 24 hours, the longest the ledger allows. A hold that reaches its 24 hours with no recorded outcome is recorded as a spend of its price (dated when it was opened), never released: see step 5.
4. **Signature.** EIP-3009 `TransferWithAuthorization` is signed under the domain `{ name "GatewayWalletBatched", version "1", chainId, verifyingContract: pinned GatewayWallet }`, with a random 32-byte nonce. The authorization is for exactly the price and goes to `pay_to`.
   - Gateway requires `validBefore` to be at least 7 days ahead: `/v1/x402/supported` advertises `extra.minValiditySeconds: 604800` for Arc testnet, and `settle` refused 4-day authorizations with `authorization_validity_too_short` in the live run of 2026-12-20 (Circle's EIP-3009 signing guide still says 3 days). The minimum is 7 days, or the option's own `extra.minValiditySeconds` when larger. Leeway signs for the merchant's `maxTimeoutSeconds` when it lies between the minimum plus 1 minute and plus 10 minutes (the SDK asks 604,900 seconds), otherwise for the minimum plus 10 minutes. An option that asks for more than 8 days, or whose `minValiditySeconds` is not a whole number of seconds, is refused before anything is signed.
   - This is the one long-lived authorization Leeway signs. Its price is already held by the reservation when it is signed.
5. **Ledger.** The spend is recorded **before** the request that carries `PAYMENT-SIGNATURE` is sent (write-ahead), with the memo `x402 gateway <merchant> authorization sent, valid until … (recorded before sending)`, and settles the reservation. The merchant's answer only decides what `x402_pay` returns (`paid` or `payment_failed`, the receipt); it never writes a second entry. The result carries `rail: "circle-gateway"`, `authorization_valid_until` and `recorded: "before_sending"`.
   - If the ledger cannot be written at that point, the authorization is not sent, and the reservation is released. If that release cannot be written either, the process writes it with its next ledger write; if the process stops first, the hold, which could not be released, is recorded as spent once its 24 hours are over (nothing was sent: an over-count, never an under-count).
   - If the signer refuses and nothing was sent, the reservation is released.
   - If the signer's outcome is unknown, the payment is recorded as spent, with the full date until which the authorization is valid. This is the 1.6.0 rule: an error after sending is an unknown outcome, counted as spent.
   - If the process stops after the decision and before the spend was recorded (for example while Circle signs), the reservation keeps counting, and once its 24 hours are over it is recorded as a final spend with the memo `x402-gateway reservation … lapsed with no recorded outcome`, dated when it was decided: when it was opened, or, if the decision waited for the ledger lock across 00:00 UTC, at the decision time recorded with it (`decidedAt`), so it lands on the day whose decisions counted it. Any ledger write of any Leeway process records it (a payment of any kind, a refusal, an owner command), and so do the server's start, `leeway-mcp ledger export` and `leeway-mcp verified issue`, before they read the ledger. `my_budget`, `spending_report` and `ledger_export` are read-only: until the next write they list it as held with an `until` in the past; the limits count it either way. A stop before anything was signed is counted the same way: the ledger cannot tell the two apart.
   - If an owner approval let the payment through, `reservation_opened` names it, and the lapsed hold's spend keeps it (`approvedBy: approval:<id>`) when the ledger proves it: the approval was used by the same agent, for that counterparty and amount, and no other spend carries it. Otherwise the spend is booked like a policy, grant, session or mandate payment.

`x402_quote` marks Gateway rows with `rail: "circle-gateway"` and explains the rail in `settles`. It reads the Gateway balance like `x402_pay`: when the balance cannot pay, `settles` names the plain option instead (with `gateway_skipped`), or nothing when there is none.

Recipient screening covers what the authorization names (pay-to, asset, the pinned GatewayWallet) and, as in 1.6.0, an `extra.facilitatorAddress` on any option, even where it is not signed.

The deposit into Gateway (an on-chain `deposit` to the GatewayWallet) is outside Leeway. The owner makes it once from the agent's wallet, or from any wallet with `depositFor`.

Pinned GatewayWallet addresses (https://developers.circle.com/gateway/references/contract-addresses.md):

| Network | GatewayWallet | Leeway chains |
|---|---|---|
| EVM testnets | `0x0077777d7EBA4688BDeF3E311b846F25870A19B9` | arc-testnet, base-sepolia, sepolia, polygon-amoy |
| EVM mainnets | `0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE` | arc, base, ethereum, arbitrum, optimism, polygon, avalanche |

Other sources:
- https://developers.circle.com/gateway-nanopayments.md
- https://developers.circle.com/gateway-nanopayments/howtos/eip-3009-signing.md
- https://developers.circle.com/sdks/gateway-nanopayments-sdk.md
- https://developers.circle.com/gateway/references/supported-blockchains.md
- https://developers.circle.com/gateway/references/contract-interfaces-and-events.md

### Counting sub-cent amounts

Nanopayments add up in steps of one micro-dollar (USDC has 6 decimals). In floating point, `0.0002 + 0.0001` is above `0.0003`. Until this branch, that made Leeway refuse a payment that fit a budget exactly. It never allowed an overspend. Now:

- The daily limit, the per-agent daily limit, the micro-allowance check and counterparty budgets compare in integer micro-dollars whenever every term is a whole number of micro-dollars. `fitsBudget` in `server/src/policy.js` does this. A positive amount counts as at least one micro-dollar there, so an amount too small to round to one (below $1e-12) never counts as $0 against a spent budget.
- Any other value keeps the plain comparison, so the check is never looser than before.
- Sessions, grants and policy-file budgets already compared rounded values.

## The circle signer (developer-controlled wallets)

`LEEWAY_SIGNER=circle` (needs `LEEWAY_CIRCLE=preview`) lets a Circle developer-controlled wallet sign. Leeway decides; Circle signs.

| Setting | Required | |
|---|---|---|
| `LEEWAY_CIRCLE_API_KEY` | yes | the API key, `PREFIX:ID:SECRET`; secret, never logged |
| `LEEWAY_CIRCLE_ENTITY_SECRET` | yes | 64 hex characters; secret, never logged |
| `LEEWAY_CIRCLE_WALLET_ID` | yes | the wallet's UUID |
| `LEEWAY_CIRCLE_WALLET_ADDRESS` | no, but set it | pins the address; a wallet at another address is refused. Without it, the address the API reports for the wallet becomes the payer |
| `LEEWAY_CIRCLE_ENTITY_PUBLIC_KEY` | no | pins the entity RSA public key (PEM; one line with `\n` works). Without it, the key is read once from Circle |
| `LEEWAY_CIRCLE_API_URL` | no | default `https://api.circle.com` |

All of these are environment-only. A config file cannot set them, and nothing is stored in a file.

How it works:
- **Requests.** The signer makes three:
  - `GET /v1/w3s/wallets/{id}` once. The wallet must be an `EOA` in state `LIVE`.
  - `GET /v1/w3s/config/entity/publicKey` once, unless the key is pinned.
  - `POST /v1/w3s/developer/sign/typedData` for each signature.
- **Entity secret.** Every signing request carries a fresh `entitySecretCiphertext`: the 32 raw bytes of the entity secret, encrypted with RSA-OAEP (SHA-256 for both the OAEP hash and MGF1), then base64. Circle requires a new ciphertext per request.
- **Signature check.** Every signature must recover to the wallet address. If it does not, it is refused and nothing is used.
- **Wallet read once.** The wallet (type, state, address) is read once per process. A wallet frozen later is caught by Circle's own refusal of the signing request (an HTTP 4xx: nothing was signed). Restart the server after changing the wallet.
- **Typed data only.** The signer covers x402 `exact` and `upto`, Gateway and MPP. Transactions are refused locally, so transfers, swaps and contract calls need another signer.
- **Chains.**
  - A wallet on a single-chain blockchain (for example `ARC-TESTNET` or `BASE-SEPOLIA`) signs for that chain only.
  - A wallet on `EVM` signs for the mainnets Leeway maps to a Circle blockchain; a wallet on `EVM-TESTNET` signs for the testnets.
  - Typed data whose domain names a different chain id is refused.
- **Failing closed.** A wallet that is not an `EOA` in state `LIVE`, a chain it does not serve, or a refused wallet or entity-key read stops the signer before any signing request. Once a signing request was sent, only an HTTP 4xx answer from Circle counts as "nothing was signed", and the payment's reservation or claim is released. A timeout, a reset, a failed connection, a 5xx, a 3xx (redirects are not followed; the error says "Circle answered HTTP 3xx (redirects are not followed)"), and a success answer without a usable signature (none, not hex, or one that does not recover to the wallet) are "outcome unknown: Circle may have signed", and the payment is recorded as spent.
- **`leeway-mcp doctor`.** Reads the wallet and the entity key and signs nothing.

Sources:
- https://developers.circle.com/openapi/developer-controlled-wallets.yaml (`signTypedData`, `getWallet`, `Blockchain`, `EntitySecretCiphertext`, `BearerAuth`)
- https://developers.circle.com/wallets/dev-controlled/entity-secret-management.md

## Circle facilitator, `upto`

Circle's hosted facilitator settles `exact` with EIP-3009 and `upto` with Permit2 `PermitWitnessTransferFrom`. Its `upto` goes through the x402 Permit2 proxy `0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002`, which Leeway already pins. A merchant that settles through Circle's facilitator therefore needs nothing new from Leeway:
- `exact` is charged at the price.
- `upto` is reserved at its maximum. The reservation is released down to what the chain proves was settled (the 1.6.0 reservation ledger).

Sources:
- https://developers.circle.com/x402-facilitators/x402.md
- https://developers.circle.com/openapi/facilitator-service.yaml

## Circle endpoints, and which ones Leeway calls

| Endpoint | Who calls it | Leeway |
|---|---|---|
| Gateway API: `https://gateway-api-testnet.circle.com`, `https://gateway-api.circle.com`, paths `/v1/x402/verify`, `/v1/x402/settle`, `/v1/x402/supported`, `/v1/x402/transfers` and `/v1/x402/transfers/{id}` (transfer status: received, batched, confirmed, completed, failed) | the seller, to settle Gateway payments | not called by the server. The owner-run Arc testnet script's test seller calls the testnet API |
| Circle facilitator: `https://api.circle.com/v1/facilitator/x402/` `verify`, `settle`, `supported`, `status/{paymentId}` (Bearer API key; keyless trial on Arc testnet) | the seller | not called |
| Developer-controlled wallets: `https://api.circle.com/v1/w3s/...` | the `circle` signer | called only with `LEEWAY_SIGNER=circle` |
| Arc RPC (`rpc.testnet.arc.io`, `rpc.mainnet.arc.io`) | Leeway | reads (USDC domain, GatewayWallet code, `availableBalance`); transactions only where `LEEWAY_EXECUTION_CHAINS` allows |

## Live check on Arc testnet

`server/scripts/e2e-arc-testnet.mjs` is an owner-run check: with a funded Arc testnet wallet it deposits test USDC into the GatewayWallet, has the real Leeway server pay a local test seller through `x402_pay` under fixed limits ($0.003 spent), and writes the evidence (transaction hashes, Gateway transfer statuses, a ledger export). It refuses Arc mainnet and every other chain. `--mock` runs the same flow offline. Steps: [E2E-CIRCLE.md](../E2E-CIRCLE.md).

## Policy example

`examples/policies/circle-nanopayments/` is an example policy for this setup. It is an example rather than one of the shipped templates, because it names the Arc chains, which exist only under the preview.
- It allows x402 only, on Arc and Base, to the listed API hosts.
- A call above one cent asks the owner.
- The data API has its own budget of $0.50 a day.
- The overall ceiling is $2 a day.
- Any payment of $1 or more is refused.

Its cases include budgets met exactly by sub-cent payments.

## Open questions (not guessed; each is refused or left out)

1. **Agent Wallets (Circle CLI).**
   - The `--output json` shape of `circle wallet sign typed-data` is not documented.
   - It is not documented whether an agent wallet is an EOA, and Gateway accepts EOA signatures only.

   Leeway has no `circle-cli` signer until both are known.
2. **Cross-chain typed data on single-chain wallets.** The docs do not say whether `sign/typedData` accepts a domain `chainId` that differs from a single-chain wallet's blockchain. Leeway refuses that case locally. `EVM` and `EVM-TESTNET` wallets are used across chains.
3. **The Arc USDC EIP-712 domain** (`"USDC"`, `"2"`) comes from the facilitator's `/supported` example, not from the chain. Leeway reads the domain from the contract before signing and refuses on any difference.
4. **Network naming in the Gateway API.**
   - The Gateway nanopayments OpenAPI shows `network: "base-sepolia"` in one example.
   - The SDK requires CAIP-2 (`eip155:84532`).

   Leeway takes CAIP-2 ids, plus the x402 v1 names of the chains it already paid on (`base-sepolia`, `base`, `polygon-amoy` and the rest). Its tests use CAIP-2. A Gateway option on Arc must use `eip155:5042002` or `eip155:5042`; a bare name such as `arc-testnet` is not mapped, so the option is not paid.
5. **`availableBalance` excludes in-flight transfers.** It can be higher than what Gateway will really settle. Leeway uses it only to refuse; the limits decide what may be spent.
6. **Provider-side limits.** Leeway does not read spending policies on the Circle side (Agent Wallet limits, Circle Compliance). They are a second layer, not a replacement.
7. **Live behaviour.** None of the following has been tried against Circle's live services:
   - the HTTP statuses of Circle's signing errors;
   - its rate limits;
   - whether a 5xx can leave a signature behind (treated as an unknown outcome and counted as spent, see "Failing closed");
   The owner's live run on Arc testnet on 2026-12-20 ([E2E-CIRCLE.md](../E2E-CIRCLE.md#live-run-on-2026-12-20)) answered the Gateway part: `/v1/x402/supported` lists a GatewayWalletBatched kind for `eip155:5042002` with the pinned GatewayWallet, version "1" and `minValiditySeconds` 604800; `settle` returns a transfer id (a UUID), not a transaction hash, as `transaction`; Gateway counted a deposit within the run's wait; Arc testnet USDC reports the pinned domain. It did not use the `circle` signer or the hosted facilitator.
8. **Reservation length.** A Gateway authorization is valid for at least 7 days, the reservation for at most 24 hours. The budget effect is closed: the spend is recorded before the authorization is sent, and a Gateway reservation that lapses with no recorded outcome is recorded as a spend, never released, so a stopped process returns no room to the daily limit, a session, grant or mandate, or the policy file's weekly and monthly budgets. What stays open: the ledger entry of such a lapsed hold cannot say whether the authorization was ever signed or settled, and a stop before signing is counted as spent too.
9. **Mandates.** Intent and portable mandates do not cover Gateway payments yet. Whether they should, and under which rail name, is the owner's call.
10. **Exports and RPC.** Ledger exports have no rail column (the `x402 gateway` memo is in the ledger only), and Arc has no `LEEWAY_RPC_<CHAIN>` override yet: Leeway reads Arc through the public RPC above.
