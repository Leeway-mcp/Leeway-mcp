# Intent mandates

Approving every payment by hand does not scale, and a broad grant ("up to $50 to anyone for a day") gives away far more than the agent needs. An **intent mandate** sits in between: the agent describes one intent precisely, the owner approves that intent once, and the server then checks that every transaction it covers matches the approved scope field by field. A transaction outside the scope is not blocked by the mandate. It goes through the normal approval flow, as if no mandate existed.

```
agent ── propose_intent ──► pending request ──► owner: Telegram button (bound to the scope hash) or `leeway-mcp intent approve <id>`
                                                     │ owner-signed when an owner key is set
                                                     ▼
                                     mandate_created in the hash-chained ledger
                                                     │
agent ── send_transaction / execute_swap / x402_pay ─┤ needs approval? → exact scope match? → reserve under the ledger lock → sign
                                                     │                                        → mandate_used in the ledger
                                                     └─ anything outside the scope → normal approval flow (reason in mandate_refused)
```

## The agent's side

Three tools. `propose_intent` is in the `payments` and `full` profiles. `list_intents` and `intent_status` only read, so they are in every profile, `readonly` included. No tool approves, widens or ends a mandate.

`propose_intent` takes:

| Field | Applies to | Meaning |
|---|---|---|
| `action` | all | `swap`, `transfer`, `x402` or `contract-call` |
| `chain` | all | the chain the transactions run on (`x402`: a network `x402_pay` settles on: Base, Base Sepolia, Polygon, Polygon Amoy, Ethereum, Sepolia, Arbitrum, Avalanche in USDC, Robinhood Chain in USDG, `exact` only) |
| `assets` | all | tokens that may leave the wallet: `native`, a curated symbol (`USDC`) or a 0x address. For a swap, the tokens that may be sold. For `x402`, always USDC (Circle's, at its pinned address on the chain). For `contract-call`, it may be empty, which means no value may leave |
| `buy_assets` | swap | tokens that may be bought (required) |
| `max_slippage_bps` | swap | highest slippage allowed (required, 1 to 300) |
| `counterparties` | transfer, x402 | `transfer`: recipient addresses; `x402`: exact merchant hosts (`api.example.com`, `api.example.com:8443`), never wildcards |
| `schemes` | x402 | the x402 schemes covered: `exact` (default) and/or `upto`. An `upto` payment is charged its authorised maximum against the mandate |
| `protocols` | x402 | MPP preview ([MPP.md](MPP.md), argument shown only with `LEEWAY_MPP=preview`): the wire protocols covered, `x402` and/or `mpp`. Without it a mandate covers both: an MPP `charge` to one of its merchants is an EIP-3009 authorization for the exact price, bounded like an x402 `exact` payment |
| `contract`, `methods` | contract-call | the contract and the 4-byte selectors that may be called (required) |
| `allowances` | contract-call | exact allowance pins `{token, spender, amount_atomic}`. Without a pin, no allowance is covered. Unlimited amounts are refused |
| `max_total_usd` | all | budget for the whole mandate. At most `LEEWAY_INTENT_MAX_USD` (default: the daily limit) and never above the hard cap |
| `max_per_tx_usd` | all | the most any one transaction may move. At most `max_total_usd` |
| `valid_hours` | all | how long the mandate is valid, counted from the owner's approval. At most `LEEWAY_INTENT_MAX_HOURS` (24) |
| `max_transactions` | all | the most transactions it may cover (1 to 1000) |
| `purpose` | all | one sentence for the owner, at most 280 characters. It is shown as text written by the agent |

The result is a pending request with an id (`M` + 16 hex characters), the canonical scope and its SHA-256 `scope_hash`. A pending request covers nothing. It expires after `LEEWAY_APPROVAL_TTL_MIN` (15 minutes), and at most 10 can wait at once.

## The owner's side

- **Telegram.** The message lists every field of the scope with full addresses, the budget, the per-transaction cap, the count, the validity, what is never waived, and the first 16 hex characters of the scope hash. *Approve mandate* carries a tag bound to the request id and the hash of the stored scope. The press is refused if the scope was edited after the message was sent, if the request was already decided or expired, or if the press comes from another chat. *Deny* needs no tag.
- **CLI.** `leeway-mcp intent show <id>` prints the scope. `leeway-mcp intent approve <id>` prints it again, then asks for the owner passphrase when an owner key is configured. The passphrase is only read from a terminal. `intent deny <id>`, `intent list` and `intent end <id>` complete the set. Ending a mandate is owner-only and works from the CLI only.
- **Owner key.** With an owner key, a mandate counts only if it carries the owner's Ed25519 signature or the server's Telegram attestation over `{id, scopeHash, validFrom, validUntil}`. The signature is checked on every use. Editing `intents.json` to mark a request approved, or approving through the CLI without the passphrase, has no effect.

The validity window starts at the approval. The approval is written to the ledger first, as a `mandate_created` entry that carries the scope hash and the end. A mandate whose ledger entry is missing, or names another hash or another end, has status `unrecorded` and covers nothing.

## What "matches exactly" means

A mandate is considered only when the transaction would otherwise need a human. Micro-payments the policy already allows are not charged to it. Then **every** check below must pass:

- **All actions:** the same chain; the USD value is priced and at most `max_per_tx_usd`; the mandate is active (approved, signed when required, recorded in the ledger, inside its window, not ended); the value fits in what is left of `max_total_usd` after recorded and in-flight spends; at least one of `max_transactions` is left.
- **x402:** the canonical host of the paid URL (`https`, no credentials, default port unless named) is one of the named merchants, the asset is the pinned USDC, and the scheme is one the mandate names (`exact` unless the owner approved `upto`; `upto` counts at its maximum).
- **swap:** the sold token is in `assets`, the bought token is in `buy_assets`, and the slippage is at most `max_slippage_bps`. Every quote check except the policy line passes (price impact, gas share, token risk, simulation, allowances, router). The route simulated with tracing, and the token bought is not a tokenized stock.
- **transfer:** a plain native transfer, or a plain ERC-20 `transfer(address,uint256)`, to a named recipient, of a named asset. No other asset leaves the wallet and no allowance is granted.
- **contract-call:** the pinned contract, a pinned method, and only assets in `assets` leave the wallet. Every allowance the simulation sees is a plain ERC-20 or Permit2 allowance whose token, spender and amount equal a pin exactly. Operator rights, NFT approvals and approvals of other owners are never covered.

When nothing covers the transaction, it returns `pending_approval` as before, plus `mandate_refused` with the reason each candidate mandate gave (for example `$2.6 is above the mandate's $2.5 per transaction`).

## What a mandate never waives

A mandate can only stand in for the approvals asked by the owner-approval rule (`LEEWAY_REQUIRE_APPROVAL`), the per-transaction limit and the remaining daily budget. For a `contract-call` mandate, it also stands in for the strict contract-call rule on its pinned contract and methods, and for an allowance only when the pin matches exactly. It never covers:

- a deny: deny lists (on the counterparty and on every party that receives value), flagged counterparties, the allowlist, the hard cap
- velocity limits (`LEEWAY_MAX_TX_PER_HOUR`, `LEEWAY_MAX_MICRO_PER_HOUR`) and counterparty budgets (`LEEWAY_COUNTERPARTY_LIMITS`)
- unknown reputation (fail closed), unpriced value, an untraced simulation, simulation warnings
- authority changes (ownership, admin rights, roles, upgrades, account owners, modules, guards), and calls to an allowlisted smart account that are not decoded execution calls
- tokenized-stock buys (equity guardrails)

## Sessions, grants and the ledger

- **One permission per spend.** Budget sessions and spend grants are checked first, exactly as before. A mandate is considered only when neither covers the spend. The spend is recorded once, with exactly one of `grant`, `session` or `mandate` (`record()` refuses two), so nothing is counted twice. A spend under a mandate does not use a grant's room, and the reverse is true too.
- **Policy layers.** A mandate is part of the first layer (environment limits, grants, sessions, mandates). The policy file (`LEEWAY_POLICY_FILE`, docs/POLICY.md) and the spend radar pause (`LEEWAY_RADAR_PAUSE_ON`, docs/RADAR.md) run after it and can only tighten: a rule or pause that turns the mandate's `allow` into `needs_approval` or `deny` drops the mandate coverage, and the normal approval flow runs (`mandate_refused` says why).
- **Daily cap.** `LEEWAY_INTENT_DAILY_CAP_USD` (default: the daily limit) bounds what all mandates cover together in one UTC day.
- **Shared limits still apply.** A mandate spend counts toward today's spend, the hourly velocity counters and counterparty totals, like any other spend. The rules a mandate never waives are checked again at reservation time.
- **Budget from the ledger.** A covered spend is reserved right before signing, under the cross-process ledger lock, after the policy re-evaluates it. The reservation counts against the mandate's budget and count until the spend is recorded (`kind: "mandate_used"`, `mandate: "<id>"`) or released (failed broadcast). Parallel calls in one process or across processes cannot overspend. Spent USD and transaction counts are always summed from the ledger.
- **Rewinds.** `mandate_created`, `mandate_used` and `mandate_ended` are ordinary hash-chained entries. A ledger that fails its chain or went backwards (detected through the head marker and this process's memory, as for budget sessions) stops every mandate, and no new mandate can be approved. An emptied ledger without a head marker while `intents.json` lists approved mandates counts as a rewind. Ending a mandate is recorded in the ledger, and a running server never revives a mandate it saw ended, whatever `intents.json` says later.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `LEEWAY_INTENTS` | `intents.json` next to the ledger log | Store of intent requests and mandates (follows the other state paths in the config file) |
| `LEEWAY_INTENT_MAX_HOURS` | `24` | Longest validity window (at most 720) |
| `LEEWAY_INTENT_MAX_USD` | daily limit | Largest `max_total_usd` (never above the hard cap) |
| `LEEWAY_INTENT_DAILY_CAP_USD` | daily limit | Everything intent mandates cover in one UTC day, all mandates together (spent and in flight). Above it, the spend goes to the owner |

An untrusted config file can only lower these limits. Limits tightened after a mandate was approved apply at once: a mandate above the current caps has status `over_limit` and covers nothing.

## Prior art and vocabulary

Leeway mandates are enforced by the MCP server, off-chain, against the simulation of each transaction. The table maps them to the closest fields of related designs. A dash means the design has no equivalent field. It does not mean the design is weaker overall, because several of these designs enforce their limits on-chain, which Leeway does not do yet (see the threat model, L1).

| Leeway mandate | AP2 IntentMandate (v0.1) [1] | ERC-7715 request + ERC-7710 / MetaMask caveat enforcers [3][4][5] | Coinbase Spend Permission [6] |
|---|---|---|---|
| `purpose` | `natural_language_description` (confirmed by the user) | none (the wallet displays the request) | `extraData` (free-form) |
| `counterparties` (merchants, recipients) | `merchants` (none = any merchant) | `to` (the session account); `AllowedTargetsEnforcer`, `RedeemerEnforcer` | `spender` (one address) |
| `contract` + `methods` | none | `AllowedTargetsEnforcer` + `AllowedMethodsEnforcer` (also `AllowedCalldataEnforcer`, `ExactCalldataEnforcer`) | none |
| `assets`, `buy_assets` | `skus` (products, not tokens) | permission `type` (e.g. `erc20-token-allowance`); `ERC20TransferAmountEnforcer` | `token` |
| `max_total_usd` | none (prices come with the cart) | token-unit caps (`ERC20TransferAmountEnforcer`, `NativeTokenTransferAmountEnforcer`, period and streaming enforcers) | `allowance` per `period` (token units) |
| `max_per_tx_usd` | none | `ValueLteEnforcer` (native value per call) | none |
| `max_transactions` | none | `LimitedCallsEnforcer` | none |
| `valid_hours` | `intent_expiry` | `rules: [{type: "expiry"}]`; `TimestampEnforcer` | `start`, `end` |
| `max_slippage_bps` | none | none | none |
| exact allowance pins | none | none (an allowance permission is itself the grant) | none |
| owner approval | user signs the mandate; `user_cart_confirmation_required` must be true if the user did not sign it | the wallet MUST display the request; the user approves or rejects it | the account owner signs, then the account approves on-chain |
| where it is enforced | merchant, credential provider and network verify signed mandates | on-chain, by the Delegation Manager and its caveat enforcers | on-chain, by the SpendPermissionManager contract |
| ending it | expiry | `wallet_revokeExecutionPermission` | revoke (a user operation) |

Notes:

- **AP2.** Version 0.1 has three mandates: the IntentMandate (the user's intent; with `user_cart_confirmation_required` false, the agent may buy once the purchase conditions are met), the CartMandate (cart contents signed by the merchant with a JWT) and the PaymentMandate [1]. Version 0.2 of the specification reorganises this into open and closed Checkout and Payment Mandates secured as SD-JWTs. In autonomous ("human not present") mode, the user approves a set of constraints and the closed mandates are signed by an agent key, whose public key the open mandate carries as a `cnf` claim [2]. A Leeway mandate plays the role of the user-signed open mandate (the constraints), and the Leeway server plays the role of the verifier for every transaction.
- **ERC-7715** (draft, created 2024-05-24) names the request method `wallet_requestExecutionPermissions` (earlier drafts used `wallet_grantPermissions`). A request carries `chainId`, an optional `from`, `to`, a `permission` (`type`, `isAdjustmentAllowed`, `data`) and optional `rules`, of which `expiry` is the one defined. The wallet may return modified values, plus a `context` and the `delegationManager` used to redeem them under ERC-7710 [3]. ERC-7710 (draft) defines `redeemDelegations(bytes[] _permissionContexts, bytes32[] _modes, bytes[] _executionCallData)` on a Delegation Manager, with delegators, delegates and redeemers [4].
- **MetaMask.** The Delegation Framework (now documented as the MetaMask Smart Accounts Kit) expresses limits as caveats checked on-chain by enforcer contracts. The names used above are files in its `src/enforcers` directory [5].
- **Coinbase Spend Permissions** let a spender take up to `allowance` of one `token` per recurring `period` between `start` and `end`, enforced on-chain by the SpendPermissionManager (`0xf85210B21cC50302F477BA56686d2019dC9b67Ad` on supported networks) [6].

Leeway's mandate is narrower than each of these in some places (exact methods, slippage and allowance pins, a transaction count, a USD budget across tokens, and a simulation of every transaction) and weaker in one important place: it is enforced by the server process, not on-chain. Anyone with the agent key, or control of the server, can bypass it (threat model L1 and L2).

### Sources

1. Google Agentic Commerce, AP2 v0.1.0, `src/ap2/types/mandate.py`: https://github.com/google-agentic-commerce/AP2/blob/v0.1.0/src/ap2/types/mandate.py
2. Agent Payments Protocol specification (v0.2): https://ap2-protocol.org/ap2/specification/
3. ERC-7715, Request Permissions from Wallets: https://eips.ethereum.org/EIPS/eip-7715
4. ERC-7710, Smart Contract Delegation: https://eips.ethereum.org/EIPS/eip-7710
5. MetaMask Delegation Framework, caveat enforcers: https://github.com/MetaMask/delegation-framework/tree/main/src/enforcers
6. Coinbase Developer Platform, Spend Permissions: https://docs.cdp.coinbase.com/wallet-api/v2/evm-features/spend-permissions

Sources were read on 2026-12-04. The ERCs are drafts and may change.

## Owner-signed mandates (preview)

_Since 1.9.0 (built as 1.6.0; 1.6.0 to 1.8.0 were not published on their own)._ An intent mandate starts with the agent's proposal. A **portable mandate** starts with the owner: `leeway-mcp mandate issue` signs a budget per period, named payees, rails, chains and an expiry with the owner key, and the ledger registers it. It covers a payment that would otherwise wait for the owner only when the payment fits it exactly, under the same rules as above (nothing a mandate never waives is waived), and the spend entry records the mandate's digest. Intent mandates are tried first. The document can be shown to a merchant or an auditor as it is (`leeway-mcp mandate verify`, or the verify page). Off unless `LEEWAY_MANDATES=preview`; format and semantics: [specs/leeway-mandate-v1.md](specs/leeway-mandate-v1.md); an example document: [examples/mandates/](../examples/mandates/). Portable mandates do not cover MCP spend firewall (upstream) tool calls.

## Limits of this design

- **Server-side, like every other Leeway limit.** See threat model L1 and L2. A mandate is only as strong as the boundary around the server's files. With an owner key, a forged approval in `intents.json` covers nothing. Without one, any process running as the server's OS user could write an approval and a matching ledger entry, exactly as it could approve a request.
- **USD values come from price feeds.** The budget is checked in USD at the time of the transaction (threat model L5).
- **The purpose is the agent's text.** The owner should judge the scope, not the purpose. The message says which is which.
- **Deleting the claims file** while spends are in flight frees their reservation early. This is the same limitation as for grants and sessions.
