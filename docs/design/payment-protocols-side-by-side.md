# Agent payment sessions and mandates, side by side

Roadmap item: "Docs in market language: a side-by-side of how budget sessions relate to sessions and mandates in other payment protocols" ([../ROADMAP.md](../ROADMAP.md), "Next"). The plain-English entry point, which also covers Stripe, Visa Intelligent Commerce, Verifiable Intent, ERC-7715/7710 and the Safe modules, is [../MARKET.md](../MARKET.md) (sources read 2026-12-06).
Date: 2026-12-05. Every source was read on 2026-12-05; where a source states its own date, it is given in the Sources list. What is said about Leeway is limited to what the repository documents describe ([../../README.md](../../README.md), [../INTENTS.md](../INTENTS.md), [../POLICY.md](../POLICY.md), [../THREAT_MODEL.md](../THREAT_MODEL.md), [../ONCHAIN_LIMITS.md](../ONCHAIN_LIMITS.md)). This is a vocabulary map, not a ranking.

**Re-checked 2026-12-06** for the site page [leeway.icu/compare.html](https://leeway.icu/compare.html) (site/compare.html), which is the maintained version of these tables. Changes found: the x402 `upto` EVM scheme now also defines an EIP-3009 path (`x402UptoERC3009Proxy` receives the maximum, pays the actual amount and refunds the rest); the MPP core draft requires binding the challenge id to its parameters and recommends HMAC-SHA256 (it does not mandate HMAC); the Stripe "default 5 minutes" expiry is no longer on the cited Stripe page and was dropped; [MC2] refused automated fetches again, so the Web Bot Auth and verification-code details were dropped from the page; Leeway 1.0 ships the MPP `charge` preview (`LEEWAY_MPP=preview`, off by default, pending a live run), so the MPP rows are no longer design only. The Datatracker entry for the core draft (draft-ryan-httpauth-payment-01) still shows state Expired.

## 1. The word "session" means four different things

| Who says "session" | What it is | What it is not |
|---|---|---|
| Leeway, "budget session" | An owner-signed pre-approval: "up to $B in total, at most $P per payment, to these merchant hosts, until T, optionally at most N payments", checked by the Leeway server before it signs each x402 payment | Not an on-chain object, not a payment channel, not money set aside |
| MPP, `session` intent | A payment channel: the buyer deposits stablecoins into an escrow contract and signs cumulative vouchers per request; the seller settles on chain and the unspent deposit is refunded on close | Not a spending policy: the only bound is the deposit (plus client-side SDK options) |
| x402, `batch-settlement` scheme | Also an escrow deposit with off-chain vouchers (EVM); Leeway refuses it | Same as above |
| Browserbase and similar merchants | A product unit ("pay per session" of a headless browser) | Unrelated to the two above |

And "mandate": Leeway's intent mandate (one scoped intent the owner approves once) and AP2's Checkout and Payment Mandates (signed credentials that travel with a purchase) share the idea of a signed, bounded authorization but are enforced in very different places.

## 2. Side by side: who signs, what is bounded

| Concept | Who signs or approves | Amount | Time | Merchant or recipient | Count or other scope | Source |
|---|---|---|---|---|---|---|
| **Leeway budget session** (x402 only) | The owner, from the CLI or the Telegram owner chat; Ed25519-signed when an owner key is set. No MCP tool can start, extend or end one | Total budget and a per-payment cap, in USD; all sessions together capped per UTC day (`LEEWAY_SESSION_DAILY_CAP_USD`); budgets never above `LEEWAY_GRANT_MAX_USD` | Expiry, at most `LEEWAY_SESSION_MAX_HOURS` (default 24, max 720) | Exact hosts (`api.example.com`, `host:port`) or `*.suffix` on a label boundary; https only; wildcards over public suffixes refused | Optional maximum number of payments; the agent it is bound to in multi-agent mode; only `x402_pay` | [L1], [L4] |
| **Leeway intent mandate** | The agent proposes (`propose_intent`), the owner approves once (Telegram button bound to the scope hash, or CLI with passphrase); owner-signed when a key is set | `max_total_usd` (at most `LEEWAY_INTENT_MAX_USD`, never above the hard cap) and `max_per_tx_usd`; all mandates together capped per day | `valid_hours` from approval, at most `LEEWAY_INTENT_MAX_HOURS` (24, max 720) | `counterparties`: exact hosts (x402) or recipient addresses (transfer); `contract` + `methods` (contract-call) | `max_transactions`; action type; chain; assets; `schemes` (`exact`/`upto`); `max_slippage_bps`; exact allowance pins | [L2] |
| **Leeway spend grant** | The owner (CLI, Telegram "Approve + grant") | Total and per-spend USD | Hours, at most `LEEWAY_GRANT_MAX_HOURS` | One counterparty (address, merchant or `kyberswap`); swap grants scoped to one sold token on one chain | Never covers token allowances or tokenized-stock buys | [L1] |
| **x402 v2 `exact`** | The buyer's wallet signs one EIP-3009 `transferWithAuthorization` (`from`, `to`, `value`, `validAfter`, `validBefore`, `nonce`) | Exactly `value`; `amount` in the requirements is in atomic units | `validBefore` (Leeway: at most 300 s) | `payTo` of the chosen option | One authorization, one nonce; one `(scheme, network)` pair | [X1] |
| **x402 v2 `upto`** | The buyer's wallet signs a Permit2 `permitWitnessTransferFrom` to the `x402UptoPermit2Proxy` (`0x4020…0002`); the witness names `to`, `facilitator`, `validAfter` | `permitted.amount` is "the maximum amount the client is willing to pay"; the facilitator settles the actual amount, reported in the SettleResponse `amount` | `validAfter` to `deadline` | `payTo` and the named facilitator | One Permit2 nonce, settled once | [X2] |
| **x402 facilitator** | Not a signer of the buyer's funds: a service the merchant chooses that runs `/verify` and `/settle` | – | – | – | Decides which `(scheme, network)` pairs it supports (`/supported`) | [X1] |
| **MPP `charge`** | The buyer signs a method-specific proof: a Tempo TIP-20 transfer with a challenge-bound memo, an EIP-3009 authorization with a challenge-derived nonce (`usdc`), a Permit2 permit (`evm`), or presents a Stripe Shared Payment Token | Exactly `request.amount` (base units) | Challenge `expires` (SHOULD be present); Stripe default 5 minutes | `request.recipient`; `realm` names the protection space | One challenge `id`, bound by HMAC to the challenge parameters; "A payment proof MUST be usable exactly once" | [M1], [M2], [M3], [M4] |
| **MPP `session`** (Tempo) | The buyer signs the channel-opening transaction (deposit) and then EIP-712 vouchers `Voucher(bytes32 channelId, uint… cumulativeAmount)` | The deposit is the ceiling (`cumulativeAmount <= deposit`); `amount` in the challenge is the price per unit, not a total; client SDK options `maxDeposit`, `maxAmount`, `currencies`, `expectedRecipients` | None on chain: "Channels have no expiry; they stay open until explicitly closed"; the payer can `requestClose` and `withdraw` after a grace period ("at least 15 minutes") | The channel payee (`recipient`) and `escrowContract` | Cumulative vouchers, `minVoucherDelta`; optional `authorizedSigner` delegation | [M5], [M6] |
| **MPP Stripe SPT** | The buyer's Stripe or Link account issues a single-use `spt_` token with `usage_limits` (`currency`, `max_amount`, `expires_at`) for `seller_details.networkId`; the seller charges a `PaymentIntent` with it | `max_amount` | `expires_at` | The seller's Stripe Business Network profile | Single use; minimum 0.50 USD for cards | [M4], [M7] |
| **Coinbase Spend Permission** | The account owner signs one EIP-712 `SpendPermission(account, spender, token, allowance, period, start, end, salt, extraData)`; the spender submits it with `approveWithSignature`, or the account calls `approve` | `allowance` of one `token` per `period` (smallest units), reset each period | `start` to `end`, rolling `period` | One `spender` address, which also receives the funds | Any number of `spend` calls within the allowance; ERC-721 refused | [C1], [C2], [L5] |
| **Google AP2 v0.2 mandates** | Merchant signs the Checkout JWT; the user (on a Trusted Surface) signs closed Checkout and Payment Mandates in the human-present flow; in the autonomous flow the user signs an open mandate carrying the agent key in `cnf`, and the agent signs the closed ones | Constraints are an extension point ("each must define a `type`, a schema with selectively disclosable fields, and an evaluation algorithm"); v0.1 had `IntentMandate` with `natural_language_description`, `merchants`, `skus`, `intent_expiry` and no price field | Open mandates "should set `exp` to the shortest time that still lets the agent finish the task" | Bound to one Checkout by `checkout_hash`; v0.1 `merchants` list | One open mandate at a time until a rejection receipt arrives | [A1], [A2] |
| **Visa Trusted Agent Protocol** | The agent signs each HTTP request (RFC 9421 message signatures) with a key from an Agent Registry; the merchant verifies | No amount bound in the public material | Signatures carry timestamps, "valid only for a single use" | The merchant that receives the signed request | Agent recognition, agent intent (browse or pay), consumer recognition, optional payment data; "Does the agent carry valid instructions from the user" is asked but not specified | [V1], [V2], [V3] |
| **Mastercard Agent Pay** | Registered and verified agents transact with Agentic Tokens (dynamic credentials); merchants verify agent traffic with Web Bot Auth (RFC 9421) | "Programmable transaction-level controls" are named; no public field set | Not in the public material | The merchant at checkout (Dynamic Token Verification Code through standard fields) | "Consumers will have complete control over what the agent is allowed to purchase" is stated; the mechanism is not published | [MC1], [MC2] |

## 3. Side by side: where enforced, how revoked, what Leeway adds

| Concept | Where enforced | Revocation | What Leeway adds on top (as documented today) |
|---|---|---|---|
| **Leeway budget session** | Off chain, by the Leeway server before signing (threat model L1); re-checked and reserved under the cross-process ledger lock right before signing; stops when the ledger fails its chain or went backwards | `leeway-mcp session end`, owner only; the end is written to the ledger and a running server never revives an ended session | It is the thing itself: a session never overrides a deny, never waives velocity limits or unknown reputation, never covers anything but `x402_pay`; every covered payment is in the hash-chained ledger with the session id |
| **Leeway intent mandate** | Same server, same lock; the policy file and the radar pause run after it and can only tighten | `leeway-mcp intent end`, owner only, recorded in the ledger | Field-by-field scope check against the simulation of each transaction; `upto` counted at its maximum; a tightened limit applies at once (`over_limit`) |
| **x402 `exact` / `upto`** | On chain by the token (EIP-3009 nonce, `validBefore`) or Permit2 (nonce, deadline, witness); settled by the facilitator | None after signing; the authorization simply expires | Policy, sessions, grants, mandates, reputation of `payTo`, pinned USDC per chain, no redirects, 300 s window, random nonce, `upto` charged at its maximum everywhere, a signed-but-failed payment still counted; `batch-settlement` refused |
| **MPP `charge`** | Challenge binding and replay by the merchant's server; settlement by the token contract (EIP-3009 nonce) or the Tempo chain (memo, accepted-transfer record) or Stripe (single-use SPT) | None after signing; the challenge `expires` | Design only ([mpp.md](mpp.md)): the same gate as x402, pinned USDC through EIP-3009 first, `expires` required, delegation fields never signed, sessions refused in the first stages |
| **MPP `session`** | On chain by the channel escrow (`cumulativeAmount <= deposit`, payee-only `settle`/`close`, payer `requestClose` + grace period); vouchers verified by the seller | The payer requests a close and withdraws after the grace period; the seller can still settle accepted usage in the meantime | Design only: if ever allowed, the deposit is charged in full and the refund is information only |
| **Coinbase Spend Permission** | On chain by `SpendPermissionManager` (`0xf852…67Ad`; refuses above the allowance, outside the window, after revocation); audited by Spearbit/Cantina in 2024, SpendRouter in 2026 | `revoke` by the account (a user operation), `revokeAsSpender` by the spender | Leeway 0.8 (opt-in, end-to-end run pending): the owner's wallet signs one permission, the agent key is only the `spender`, all off-chain policy keeps running on top; `upto` is never funded by the permission |
| **Google AP2** | By the merchant (Checkout Mandate, `checkout_hash`), the credential provider and network (Payment Mandate), and the merchant's payment processor; every receipt is re-verifiable in a dispute | Not covered in the v0.2 page; open mandates expire | Nothing yet. INTENTS.md maps a Leeway mandate to the user-signed open mandate (the constraints) with the Leeway server as the verifier of each transaction |
| **Visa Trusted Agent Protocol** | By the merchant (or its CDN) verifying the RFC 9421 signature against the Agent Registry key | Not published | Nothing: Leeway has no card rail and no agent registry; the protocols are complementary (identity of the agent versus limits on what it spends) |
| **Mastercard Agent Pay** | By the Mastercard network (agent registration, tokens) and the merchant (Web Bot Auth, verification code) | Not published | Nothing, as above |

## 4. Reading the tables honestly

- **Enforcement location is the main difference.** Leeway's sessions and mandates are enforced by the server process, so they hold only as long as the agent cannot bypass the server (threat model L1, L2). Spend Permissions and MPP channels are enforced by a contract and hold even if the server is compromised, but they bound less: a Spend Permission caps "how much per period to one spender" and nothing about where the spender sends the money; a channel caps "how much this seller can take" and nothing about which sellers get channels. Leeway's documented position is to put the per-period amount on chain (0.8) and keep everything finer than that off chain.
- **Leeway is narrower in scope and broader in conditions.** It covers one agent wallet (or, through the Firewall, one wallet's RPC traffic) and only crypto rails (x402 today, MPP by design). Inside that scope it conditions on things the other designs do not: a USD budget across tokens, a transaction count, exact merchant hosts, exact contract methods, slippage, allowance pins, counterparty reputation, velocity, and a simulation of each transaction.
- **MPP sessions and x402 `batch-settlement` are the same shape**, an escrow sized by the seller plus off-chain vouchers, and Leeway refuses that shape today because the deposit leaves the wallet before any per-request check can run. The design in [mpp.md](mpp.md) keeps that refusal and names the only safe alternative (charge the deposit in full).
- **AP2, Visa and Mastercard are checkout protocols**, about who the agent is and whether the user authorized a purchase, not about per-request HTTP payments. The public Visa and Mastercard material names consumer control but publishes no field set for it; this table does not guess one.
- **Nothing here says which design is better.** It says who signs, what is bounded, where the check runs, and how it ends.

## Sources

Leeway (repository, `origin/main` at 732d9b9, read 2026-12-05):

- [L1] README, "Budget sessions (x402)", "Spend grants", "x402 payments": https://github.com/Leeway-mcp/Leeway-mcp/blob/main/README.md
- [L2] docs/INTENTS.md (incl. its prior-art table with AP2 v0.1, ERC-7715/7710 and Spend Permissions, sources read 2026-12-04): https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/INTENTS.md
- [L3] docs/THREAT_MODEL.md, rows S6, S8, S8b, S8c and limitations L1, L2, L5: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/THREAT_MODEL.md
- [L4] docs/POLICY.md (policy file runs last, tighten only): https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/POLICY.md
- [L5] docs/design/0.8-onchain-limits.md (Spend Permission facts verified on chain 2026-12-03/04) and docs/ONCHAIN_LIMITS.md

x402:

- [X1] x402 specification v2 (v2.0 dated 2025-12-09), PaymentRequirements, PaymentPayload, facilitator endpoints: https://raw.githubusercontent.com/x402-foundation/x402/main/specs/x402-specification-v2.md
- [X2] x402 `upto` scheme, EVM (Permit2 witness, proxy `0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002`): https://raw.githubusercontent.com/x402-foundation/x402/main/specs/schemes/upto/scheme_upto_evm.md

MPP:

- [M1] Core draft, repository copy (Datatracker: draft-ryan-httpauth-payment-01, 2026-03-17, individual draft, state Expired): https://raw.githubusercontent.com/tempoxyz/mpp-specs/main/specs/core/draft-httpauth-payment-01.md · https://datatracker.ietf.org/doc/draft-ryan-httpauth-payment/
- [M2] usdc charge draft (challenge-derived EIP-3009 nonce): https://raw.githubusercontent.com/tempoxyz/mpp-specs/main/specs/methods/usdc/draft-usdc-charge-00.md
- [M3] tempo charge draft (attribution memo, accepted-transfer record): https://raw.githubusercontent.com/tempoxyz/mpp-specs/main/specs/methods/tempo/draft-tempo-charge-00.md
- [M4] stripe charge draft (SPT, `usage_limits`): https://raw.githubusercontent.com/tempoxyz/mpp-specs/main/specs/methods/stripe/draft-stripe-charge-00.md
- [M5] tempo session draft (vouchers, escrow semantics, grace period): https://raw.githubusercontent.com/tempoxyz/mpp-specs/main/specs/methods/tempo/draft-tempo-session-00.md
- [M6] mpp.dev, Tempo session and "Pay for sessions" (`maxDeposit`, `maxAmount`, `expectedRecipients`, 900 s): https://mpp.dev/payment-methods/tempo/session · https://mpp.dev/guides/pay-for-sessions
- [M7] Stripe docs, MPP (minimums, API version 2026-07-29.preview) and Stripe blog (2026-03-18): https://docs.stripe.com/payments/machine/mpp · https://stripe.com/blog/machine-payments-protocol

Coinbase Spend Permissions:

- [C1] coinbase/spend-permissions README (manager `0xf85210B21cC50302F477BA56686d2019dC9b67Ad`, audits 2024-10-29, 2024-11, 2024-12-10; SpendRouter 2026-03-18, 2026-03-21): https://raw.githubusercontent.com/coinbase/spend-permissions/main/README.md
- [C2] Coinbase Developer Platform, Spend Permissions (fields, `revokeSpendPermission`, supported networks): https://docs.cdp.coinbase.com/wallet-api/v2/evm-features/spend-permissions

Google AP2:

- [A1] Agent Payments Protocol specification v0.2 (open/closed Checkout and Payment Mandates, SD-JWT, `cnf`, Human Present / Human Not Present): https://ap2-protocol.org/ap2/specification/
- [A2] AP2 v0.1.0 `mandate.py` (IntentMandate fields), as cited in INTENTS.md: https://github.com/google-agentic-commerce/AP2/blob/v0.1.0/src/ap2/types/mandate.py

Visa:

- [V1] Visa press release, "Visa Introduces Trusted Agent Protocol", 2025-10-14: https://usa.visa.com/about-visa/newsroom/press-releases.releaseId.21716.html
- [V2] visa/trusted-agent-protocol repository (RFC 9421 signatures, Agent Registry, browse vs pay): https://github.com/visa/trusted-agent-protocol
- [V3] Visa Developer, Trusted Agent Protocol overview ("Available for use by: Merchants, Independent developers"; merchant specifications linked separately): https://developer.visa.com/capabilities/trusted-agent-protocol/overview

Mastercard:

- [MC1] Mastercard press release, "Mastercard unveils Agent Pay", 2025-04-29 (Agentic Tokens, registration, "complete control" statement): https://newsroom.mastercard.com/news/press/2025/april/mastercard-unveils-agent-pay-pioneering-agentic-payments-technology-to-power-commerce-in-the-age-of-ai
- [MC2] Mastercard, "Agentic commerce framework" (Agent Pay Acceptance Framework, Web Bot Auth / RFC 9421 with Cloudflare, Dynamic Token Verification Code; the page refused automated fetches on 2026-12-05, details taken from search excerpts; the developer documentation on developer.mastercard.com was not reachable): https://www.mastercard.com/us/en/news-and-trends/stories/2025/agentic-commerce-framework.html
