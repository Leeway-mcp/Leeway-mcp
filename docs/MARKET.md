# Leeway in market language: sessions, mandates and permissions side by side

Roadmap item: "Docs in market language" ([ROADMAP.md](ROADMAP.md), "More payment protocols"). Status: drafted, pending review.

Agent payment designs use the same few words for different things. A "session" can be a payment channel, a pre-approval or a product unit. A "mandate" can be a signed credential that travels with a purchase or a scope checked on the payer's side. This page maps the terms used by other payment protocols and wallet permission systems to the closest Leeway concept, and says what Leeway enforces, where, and what is different.

It is a vocabulary map, not a ranking. Every statement about Leeway points to a file in this repository. Every statement about another design points to a numbered source at the end of this page, all read on 2026-12-06. Where a source was unclear or could not be read, this page says so.

For the field-by-field version (who signs, amount, time, recipient, count, revocation) see [design/payment-protocols-side-by-side.md](design/payment-protocols-side-by-side.md) and the public page [site/compare.html](../site/compare.html).

## Leeway's own terms, in one line each

| Leeway term | What it is | Where it lives |
|---|---|---|
| **Budget session** | The owner approves once: "up to $B in total, at most $P per payment, to these merchant hosts, until T, optionally at most N payments". Covered x402 payments pass without a prompt; anything else still asks | [README](../README.md#budget-sessions-x402), `createSession` / `sessionHostOf` in [server/src/policy.js](../server/src/policy.js) |
| **Spend grant** | The owner approves once "up to $X to counterparty Y for N hours". A budget session is a spend grant scoped to x402 payments; in the CLI both are *grants* (`leeway-mcp grant`, `list_grants`) | [README](../README.md) ("Fewer taps with spend grants"), `createGrant` in [server/src/policy.js](../server/src/policy.js) |
| **Intent mandate** | The agent proposes one precise intent (action, chain, assets, recipients or merchant hosts or contract methods, budget, per-transaction cap, count, validity); the owner approves it once; each covered transaction must match the scope field by field | [INTENTS.md](INTENTS.md), [server/src/intents.js](../server/src/intents.js) |
| **Policy as code** | A reviewed `leeway.policy.json` of named rules that runs last and can only make decisions stricter | [POLICY.md](POLICY.md), [server/src/policyfile.js](../server/src/policyfile.js) |
| **Approval** | A parked request the owner (or an M-of-N team quorum) approves once; bound to the exact parameters, single use, with an expiry | [README](../README.md), [TEAM_APPROVALS.md](TEAM_APPROVALS.md), [server/src/approvals.js](../server/src/approvals.js) |
| **Ledger** | Every spend, grant, session and mandate event in an append-only, SHA-256 hash-chained log; `verify_ledger` checks it | [README](../README.md), `verifyLedger` in [server/src/policy.js](../server/src/policy.js), [LEDGER_EXPORT.md](LEDGER_EXPORT.md) |
| **On-chain limits** | Opt-in: a Coinbase Spend Permission the owner signs caps how much USDC the agent key can pull per period, enforced by a contract | [ONCHAIN_LIMITS.md](ONCHAIN_LIMITS.md), [server/src/onchainLimits.js](../server/src/onchainLimits.js) |
| **Leeway Firewall** | A local JSON-RPC proxy that runs the same checks in front of a wallet Leeway does not control; it forwards or refuses, never signs | [FIREWALL.md](FIREWALL.md), [server/src/firewall.js](../server/src/firewall.js) |

## The mapping table

"Server" means the Leeway server process checks it before anything is signed or forwarded. "On chain" means a contract checks it. "Their side" means the merchant, the network, the wallet provider or the card issuer checks it, not Leeway.

| Their term | Closest Leeway concept | What Leeway enforces, and where | What differs |
|---|---|---|---|
| **AP2** open mandate (autonomous, "human not present") [1] | Intent mandate | Server: scope checked field by field against a simulation of each transaction, then reserved under the ledger lock ([INTENTS.md](INTENTS.md)) | AP2's open mandate is a signed credential (SD-JWT) that merchants, credential providers and networks verify; it carries the agent's key in `cnf`. A Leeway mandate never leaves the payer's server. Leeway neither issues nor verifies AP2 mandates |
| **AP2** closed Checkout / Payment Mandate [1]; v0.1 Cart / Payment Mandate [2] | One approval of one exact request | Server: approval bound to the exact parameters, single use, expires ([server/src/approvals.js](../server/src/approvals.js)) | AP2 binds a payment to one checkout (`checkout_hash`) and travels to the merchant. A Leeway approval is internal to the payer |
| **AP2** v0.1 `IntentMandate` (`natural_language_description`, `merchants`, `skus`, `intent_expiry`) [2] | Intent mandate (`purpose`, `counterparties`, `valid_hours`) | Server, as above. The vocabulary is borrowed from AP2 v0.1 (comment at the top of [server/src/intents.js](../server/src/intents.js)) | AP2 v0.1 had no price field; a Leeway mandate always has a USD budget and a per-transaction cap |
| **x402** `exact` [3] | One `x402_pay` under the normal limits | Server: limits, reputation of `payTo`, pinned USDC per chain, at most 300 s validity, before the EIP-3009 authorization is signed ([README](../README.md#x402-payments)) | x402 settles one authorization. The x402 v2 spec lists "client-side budget management" and "session handling mechanisms" as out of scope [3]; budget sessions are Leeway's answer on the payer side |
| **x402** `upto` (client signs a maximum, server settles the actual amount) [4] | `x402_pay` with `upto`; `schemes: ["upto"]` on a mandate | Server: charged at its maximum against every limit, session, grant and mandate; budget is never given back after settlement ([README](../README.md#x402-payments), [server/src/execute.js](../server/src/execute.js)) | x402 settles the actual amount; Leeway counts the maximum |
| **x402** `batch-settlement` (escrow deposit plus cumulative vouchers) [5] | None | Refused (`BATCH_REFUSAL` in [server/src/execute.js](../server/src/execute.js)) | The deposit leaves the wallet before any per-request check can run |
| **x402** `auth-capture` (hold, then capture, void or refund) [6] | None | Refused by name before signing (`AUTH_CAPTURE_REFUSAL` in [server/src/execute.js](../server/src/execute.js), since Unreleased; before, it was only not paid) | The authorization moves the maximum into an escrow the merchant's operator captures later (THREAT_MODEL S6b) |
| **MPP** `charge` [7] | `x402_pay` with `protocol: mpp` (preview, `LEEWAY_MPP=preview`) | Server: the same gate as x402 for `usdc` and `evm` charges in Circle USDC; sessions, grants and mandates for the host cover it ([MPP.md](MPP.md), [server/src/mpp.js](../server/src/mpp.js)) | Off by default and not yet run against a live merchant. Tempo and Stripe methods are refused |
| **MPP** `session` (Tempo payment channel) [8][9][10] | None (Leeway's "budget session" is not a channel) | Refused ([MPP.md](MPP.md)) | An MPP session is a deposit in escrow with cumulative vouchers; the deposit is the ceiling, and channels do not expire. A Leeway budget session moves no money in advance |
| **Tempo** access key with spending limits [11] | On-chain limits (the closest idea) | None: Leeway has no Tempo support ([MPP.md](MPP.md), "Limits") | Tempo enforces per-token limits on a secondary key in the protocol; Leeway's on-chain limit uses a Coinbase Spend Permission on Base |
| **Stripe** Shared Payment Token, `usage_limits` (`currency`, `max_amount`, `expires_at`), scoped to one seller [12][13] | Spend grant to one counterparty, or one approval | None: Leeway holds no Stripe or Link credential; the MPP `stripe` method is refused ([MPP.md](MPP.md), [THREAT_MODEL.md](THREAT_MODEL.md) S37) | Stripe enforces the token; Leeway has no card or Stripe rail |
| **Stripe Link** spend request (amount, seller, context; the customer approves; optional per-period limit for a recurring card) [14] | An approval with the agent's stated reason; an intent mandate's `purpose` | None for card payments | Link returns a one-time card, an SPT or a Link Pay Token after the customer approves in Link. Leeway's approvals cover crypto spends only |
| **Stripe Issuing** for agents: `spending_controls` (`per_authorization` and interval limits, `allowed_categories`), real-time authorization webhook [15] | Environment limits (per-transaction, daily) plus the policy file; Leeway's gate before signing | None for cards | Stripe checks at card authorization; Leeway checks before a crypto signature. Leeway has no card rail |
| **Visa Intelligent Commerce** purchase instruction and mandate (`declineThreshold`, `effectiveUntilTime`, `recurringFrequency`, `preferredMerchantName`, MCC) [16][17] | Intent mandate (`max_total_usd`, `valid_hours`, `counterparties`) | None for cards | Visa checks credential requests against the mandate on its side. Leeway's mandate is checked by the payer's server and only for crypto spends |
| **Visa Trusted Agent Protocol** (RFC 9421 signed agent requests) [18] | None | None | It says who the agent is; it has no spending limit fields. Leeway has no agent registry |
| **Mastercard Agent Pay**: Agentic Tokens [19]; Verifiable Intent constraints (`amount_range`, `budget`, `allowed_merchants`, `allowed_payees`, `line_items`, recurrence) [20][21] | Intent mandate fields (per-transaction cap, total budget, counterparties) | None for cards | Verifiable Intent constraints are checked by verifiers (merchants or the payment network) [21]. Leeway checks on the payer's side, for crypto spends |
| **ERC-7715** permission request (`wallet_requestExecutionPermissions`, `expiry` rule) [22] | Intent mandate (requested by the agent, approved by the owner) | Server ([INTENTS.md](INTENTS.md)) | ERC-7715 asks a wallet to grant an on-chain permission. Leeway does not implement it; with on-chain limits the agent never asks for, signs or widens a permission ([ONCHAIN_LIMITS.md](ONCHAIN_LIMITS.md)) |
| **ERC-7710** delegation with caveats (MetaMask enforcers: allowed targets and methods, transfer amounts, call count, timestamps) [23][24] | Intent mandate scope (`contract` + `methods`, `max_transactions`, `valid_hours`) | Server | Caveats are checked on chain by enforcer contracts. A Leeway mandate is checked by the server and adds slippage, allowance pins, a USD budget across tokens and a simulation ([INTENTS.md](INTENTS.md)) |
| **Coinbase Spend Permission** (`allowance` of one `token` per `period`, `start` to `end`, one `spender`) [25][26] | On-chain limits (opt-in) | On chain by `SpendPermissionManager`, with every server check still running first. USDC on Base and Base Sepolia; the recipient is not enforced on chain ([ONCHAIN_LIMITS.md](ONCHAIN_LIMITS.md)) | Leeway's on-chain limits are built on this contract; it bounds the amount per period, Leeway's server bounds everything finer. End-to-end testnet run still pending ([ROADMAP.md](ROADMAP.md), 0.8) |
| **Safe** Allowance module ("spending limits": `amount` per delegate per token, `resetTimeMin`) [27] | `safe-allowance` signer (preview) | Server checks first; then the module enforces the allowance on chain ([SIGNERS.md](SIGNERS.md), [server/src/signers/safe-allowance.js](../server/src/signers/safe-allowance.js)) | The module caps the amount per token and reset period; Leeway adds recipients, reputation, simulation, approvals. Not yet run against live Safe services |
| **Zodiac Roles** role and allowances (`refill`, `maxRefill`, `period`; targets, functions, parameter conditions) [28][29] | `safe-roles` signer (preview) | Server checks first; then the Roles modifier enforces the role on chain ([SIGNERS.md](SIGNERS.md), [server/src/signers/safe-roles.js](../server/src/signers/safe-roles.js)) | Tested against a mocked modifier only. Leeway never administers roles |

## Protocol by protocol

### Google AP2 (Agent Payments Protocol)

AP2 v0.2 defines two mandate types, Checkout Mandate and Payment Mandate, each in an *open* form (the constraints the user approved) and a *closed* form (one concrete checkout or payment) [1]. With a human present, the user approves the closed mandates on a trusted surface. In the autonomous flow, the user signs an open mandate that "MUST include the agent's public key as a `cnf` claim", and the agent signs the closed mandates within its constraints [1]. Merchants, credential providers, networks and processors verify them. The v0.2 page defines constraints as an extension point (a `type`, a schema, an evaluation algorithm) rather than a fixed field list, recommends a short `exp`, and describes no revocation mechanism [1]. Version 0.1 had an `IntentMandate` with a description, merchants, SKUs, a refundability flag and an expiry, and no price field [2].

Leeway's intent mandate plays the role of the open mandate, and the Leeway server plays the verifier for each transaction ([INTENTS.md](INTENTS.md), "Prior art and vocabulary"). The difference is where it lives: an AP2 mandate is presented to other parties, a Leeway mandate is checked only on the payer's side.

### Coinbase x402

x402 v2 (dated 2025-12-09) defines how a 402 response states its price and how a client pays it; a facilitator verifies and settles [3]. The core spec puts client-side budgets and sessions out of scope [3]. Its schemes today: `exact` (one EIP-3009 authorization for the exact amount) [3], `upto` (the client authorizes "a maximum amount", the server settles what was used, through a Permit2 proxy or an EIP-3009 proxy that refunds the remainder) [4], `batch-settlement` (an escrow deposit drawn down with cumulative vouchers, withdrawal delay 15 minutes to 30 days) [5], and `auth-capture` (a hold that can be captured, voided or refunded, with capture and refund deadlines; version history v1.0 2026-05-13, v1.1 2026-08-18) [6].

Leeway pays `exact` and `upto` in Circle USDC, counts `upto` at its maximum, and refuses `batch-settlement`, `auth-capture` and every other scheme by name ([README](../README.md#x402-payments), [server/src/execute.js](../server/src/execute.js)). Budget sessions exist because x402 leaves budgets to the client.

### MPP (Machine Payments Protocol)

The MPP core draft is an HTTP authentication scheme (`WWW-Authenticate: Payment`). It defines no intents of its own and no client-side spending limit; it says "Clients MUST verify before authorizing payment" and that "A payment proof MUST be usable exactly once" [7]. A `charge` pays one challenge. The Tempo `session` intent is a payment channel: a deposit in escrow, EIP-712 vouchers carrying a cumulative amount, the deposit as the ceiling, no channel expiry, and a forced close after a grace period of at least 15 minutes (900 seconds on mpp.dev) [8][9]. The mpp.dev client options `maxDeposit`, `maxAmount`, `currencies` and `expectedRecipients` limit one channel; for a total budget the guide points to a Tempo access-key spending limit [10], which Tempo enforces in the protocol per token, with expiry and revocation [11].

Leeway's MPP support is a preview, off by default: `usdc` and `evm` charges pass the same gate as x402; sessions, Tempo and Stripe methods are refused ([MPP.md](MPP.md)).

### Stripe (Agentic Commerce Protocol, Shared Payment Tokens, Link, Issuing)

The Agentic Commerce Protocol was developed by Stripe and OpenAI under Apache 2.0; its home page names no spending-limit fields [30]. Stripe's building blocks for agents [12]:

- **Shared Payment Tokens.** The agent creates a token from the customer's payment method for one seller profile, with `usage_limits` (`currency`, `max_amount`, `expires_at`); the seller charges it; the agent can revoke it; it is deactivated when consumed, expired or revoked. The API version shown is a preview (`2026-09-30.preview`) [13]. The MPP `stripe` method carries such a token [31].
- **Link Agent Wallet.** The agent creates a spend request (amount, seller, at least 100 characters of context); the customer approves in Link within 30 minutes; Link returns a one-time card, an SPT or a Link Pay Token. A recurring card has a spending limit per period. Account-level limits are reported as `per_transaction`, `daily` and `thirty_day` [14].
- **Issuing for agents.** Virtual cards with `spending_controls` (limits per authorization or per interval, allowed merchant categories), single-use cards, and real-time authorization webhooks answered within 2 seconds. Access is by application [15].

Leeway has none of these rails. It holds no Stripe credential and refuses the MPP `stripe` method ([THREAT_MODEL.md](THREAT_MODEL.md) S37). The concepts line up (an SPT is close to a one-counterparty spend grant; Issuing spend controls are close to Leeway's per-transaction and daily limits; Link's spend request is close to a Leeway approval), but they are enforced by Stripe at authorization, not by Leeway.

### Visa Intelligent Commerce and Trusted Agent Protocol

Visa Intelligent Commerce uses tokenized card credentials and "consumer-approved purchase instructions" [16]. A purchase instruction holds up to 10 mandates, each with a `declineThreshold` (amount and currency), an `effectiveUntilTime`, optional recurrence and optional merchant constraints. Visa's concepts page describes each credential request being checked against the mandate, including a running total across the instruction and the preferred merchant name. Instructions cannot be edited, only cancelled and recreated; US instructions default to a 30-day window [17]. Production access needs Visa onboarding and certification [16]. The Trusted Agent Protocol is separate: agents sign requests with RFC 9421 signatures and a key from an agent registry; it has no spending-limit fields [18].

Leeway has no card rail and no agent registry. A Visa mandate and a Leeway intent mandate express similar limits (amount, deadline, merchant) but are enforced by different parties on different rails.

### Mastercard Agent Pay and Verifiable Intent

The Agent Pay announcement (2025-04-29) introduces Agentic Tokens built on Mastercard tokenization, requires agents to be "registered and verified", and says consumers have "complete control over what the agent is allowed to purchase on their behalf" [19]. Mastercard maintains the Verifiable Intent specification (draft v0.1, 2026-02-18): an SD-JWT chain in which the user device key signs Layer 2 and the agent key signs Layer 3 [20]. Its eight constraint types include `mandate.payment.amount_range` (checked per transaction by the verifier), `mandate.payment.budget` (cumulative, tracked by the payment network), `mandate.checkout.allowed_merchants`, `mandate.payment.allowed_payees`, `mandate.checkout.line_items` and two recurrence types; there is no standalone expiry constraint [21].

The Mastercard developer pages for Agent Pay returned "404 Not Found" to automated reads on 2026-12-06, so whether Agent Pay already enforces Verifiable Intent constraints in production is unclear from what could be read. Leeway has no card rail.

### ERC-7715 and ERC-7710

ERC-7715 (draft, created 2024-05-24) lets a dapp ask a wallet for an execution permission with `wallet_requestExecutionPermissions`; the wallet may return different values than requested, plus a `context` and the `delegationManager`; `wallet_revokeExecutionPermission` revokes. It defines `expiry` as its only rule and leaves permission types to other ERCs [22]. ERC-7710 (draft, created 2024-05-20) defines `redeemDelegations` on a Delegation Manager and leaves limits ("caveats") to the implementation [23]; MetaMask's Delegation Framework implements them as enforcer contracts such as `AllowedTargetsEnforcer`, `AllowedMethodsEnforcer`, `ERC20PeriodTransferEnforcer`, `LimitedCallsEnforcer` and `TimestampEnforcer` [24].

Leeway implements neither. The intent mandate is the closest idea (an agent asks, an owner approves a scope once), but it is checked by the server, not on chain ([INTENTS.md](INTENTS.md)).

### Coinbase Spend Permissions

A Spend Permission lets one `spender` take up to `allowance` of one `token` per `period` between `start` and `end`. The account owner creates it, the spender spends within it, the account revokes it; it is enforced on chain by the Spend Permission Manager at `0xf85210B21cC50302F477BA56686d2019dC9b67Ad` [25]. The spender supplies the recipient of each spend; the SpendRouter's address is "TBD"; audits by Spearbit via Cantina are listed for 2024 (manager) and March 2026 (SpendRouter) [26].

Leeway's on-chain limits use this contract as an opt-in backstop under all server checks: the owner's wallet signs, the agent key is only the spender, USDC on Base and Base Sepolia only, and the recipient is not enforced on chain yet ([ONCHAIN_LIMITS.md](ONCHAIN_LIMITS.md)).

### Safe Allowance module and Zodiac Roles

The Safe Allowance module is a registry of transfer allowances per Safe, delegate and token: an `amount`, a `spent` counter and a `resetTimeMin` (0 means one time); the Safe sets them, and `executeAllowanceTransfer` makes the Safe pay within them [27]. Zodiac Roles v2 lets a Safe scope a role to targets, functions and parameter conditions; members call `execTransactionWithRole`; audits by G0 group and Omniscia are listed [28]. Roles allowances (`refill`, `maxRefill`, `period`, `balance`) can bound a `uint` parameter, the Ether value or the number of calls [29].

Leeway can use both as signers, in preview: Leeway's checks run first, then the module or modifier enforces its own limits on chain ([SIGNERS.md](SIGNERS.md)). Neither has been run against live Safe services yet ([E2E-SIGNERS.md](E2E-SIGNERS.md)).

## Where Leeway sits

Leeway is a guardrail layer on the payer's side, separate from the wallet. The protocols above define how a payment is requested, authorized and settled, and some of them define limits that a merchant, a network or a contract checks. Leeway answers a narrower question before anything is signed: should this payer sign this payment now? It simulates the transaction, applies limits that live in code, asks a human when the policy says so, and records the outcome in a hash-chained ledger ([README](../README.md), "How every spend works").

It works alongside these designs rather than replacing them:

- **As a client of payment protocols.** x402 and, in preview, MPP `charge` are paid through Leeway's gate; the merchant's and facilitator's own checks still apply ([README](../README.md#x402-payments), [MPP.md](MPP.md)).
- **On top of wallet-level limits.** With on-chain limits, Safe signers or Privy and Turnkey policies, a contract or provider enforces a coarse limit that holds even if the Leeway server is bypassed, and Leeway enforces the finer conditions before it ([ONCHAIN_LIMITS.md](ONCHAIN_LIMITS.md), [SIGNERS.md](SIGNERS.md)).
- **In front of any wallet.** The Firewall applies the same checks to a wallet Leeway does not control, through its RPC URL ([FIREWALL.md](FIREWALL.md)).

For card-network and Stripe designs, the two can coexist in one agent (crypto spends through Leeway, card spends through the issuer's controls), but Leeway has no code path for card payments.

## What Leeway does not do

- **No card or Stripe rail.** Leeway cannot hold, issue or present cards, Shared Payment Tokens, Link tokens, or Visa or Mastercard agentic tokens; the MPP `stripe` method is refused ([MPP.md](MPP.md), [THREAT_MODEL.md](THREAT_MODEL.md) S37).
- **No AP2, Verifiable Intent or Visa instruction objects.** Leeway does not create, sign or verify them. INTENTS.md maps vocabulary only ([INTENTS.md](INTENTS.md)).
- **No agent identity.** No agent registry, no RFC 9421 request signing as in the Trusted Agent Protocol.
- **No ERC-7715 or ERC-7710.** Leeway does not request or redeem wallet permissions or delegations. The on-chain limits it uses are a Coinbase Spend Permission ([ONCHAIN_LIMITS.md](ONCHAIN_LIMITS.md)) and, through preview signers, a Safe Allowance module allowance or a Zodiac Roles role that the Safe owners set up ([SIGNERS.md](SIGNERS.md)).
- **Most limits are enforced by the server.** Anyone who controls the server process or the agent key can bypass them; on-chain limits put only the amount per period on chain, opt-in, for USDC on Base and Base Sepolia, without the recipient ([THREAT_MODEL.md](THREAT_MODEL.md) L1, L2; [ONCHAIN_LIMITS.md](ONCHAIN_LIMITS.md)). With the preview Safe signers, what still holds if the server is bypassed is the module's or role's own on-chain limit ([SIGNERS.md](SIGNERS.md), "Honest limits"). The on-chain end-to-end testnet run is still pending ([ROADMAP.md](ROADMAP.md)).
- **No payment channels or holds.** MPP sessions, x402 `batch-settlement` and x402 `auth-capture` are refused ([MPP.md](MPP.md), [server/src/execute.js](../server/src/execute.js)).
- **`upto` is charged at its maximum.** There is no reconciliation that gives budget back ([README](../README.md#x402-payments)).
- **Budget sessions cover x402 only** (and MPP charges in preview), never transfers, swaps or contract calls; intent mandates cover those ([README](../README.md#budget-sessions-x402), [INTENTS.md](INTENTS.md)).
- **Previews not yet run live.** MPP ([E2E-MPP.md](E2E-MPP.md)) and the pluggable signers, including both Safe signers ([E2E-SIGNERS.md](E2E-SIGNERS.md)).
- **Spends on EVM chains only.** No Tempo; Solana is a later roadmap phase ([README](../README.md#roadmap)).
- **Distributed teams.** Grants and budget sessions need every approver's key in one place; there is no remote co-signing for them yet ([TEAM.md](TEAM.md)).
- **USD values come from price feeds**, and the ledger detects edits but not a full rewrite by someone with write access ([THREAT_MODEL.md](THREAT_MODEL.md) L3, L5).
- **No external audit yet** ([THREAT_MODEL.md](THREAT_MODEL.md) L13).

## Unclear in the sources (as read on 2026-12-06)

- **Visa:** the concepts page describes checks on credential requests against the mandate; whether the same checks repeat at card authorization is not stated on the pages read [17].
- **Mastercard:** the Agent Pay developer documentation returned 404 to automated reads; whether Agent Pay enforces Verifiable Intent constraints today, and which party does, is taken only from the draft spec [21].
- **x402 `auth-capture`:** the general scheme page names no escrow contract; the EVM binding was not read [6].
- **AP2:** v0.2 describes no revocation for open mandates [1].
- **Stripe:** Link's account-level `agent_wallet_spend_limits` are reported to the agent, but the page does not say who sets them [14].
- **Coinbase:** the SpendRouter, which would bind the recipient, has address "TBD" [26].

## Sources

All read on 2026-12-06. Where a source states its own date or version, it is given.

1. Agent Payments Protocol specification v0.2: https://ap2-protocol.org/ap2/specification/
2. AP2 v0.1.0, `src/ap2/types/mandate.py`: https://github.com/google-agentic-commerce/AP2/blob/v0.1.0/src/ap2/types/mandate.py
3. x402 specification v2 (v2.0 dated 2025-12-09): https://raw.githubusercontent.com/x402-foundation/x402/main/specs/x402-specification-v2.md
4. x402 `upto` scheme, EVM: https://raw.githubusercontent.com/x402-foundation/x402/main/specs/schemes/upto/scheme_upto_evm.md
5. x402 `batch-settlement` scheme, EVM: https://raw.githubusercontent.com/x402-foundation/x402/main/specs/schemes/batch-settlement/scheme_batch_settlement_evm.md
6. x402 `auth-capture` scheme (v1.0 2026-05-13, v1.1 2026-08-18): https://raw.githubusercontent.com/x402-foundation/x402/main/specs/schemes/auth-capture/scheme_auth_capture.md
7. MPP core draft, "The Payment HTTP Authentication Scheme" (draft-ryan-httpauth-payment-01): https://raw.githubusercontent.com/tempoxyz/mpp-specs/main/specs/core/draft-httpauth-payment-01.md
8. MPP Tempo session draft: https://raw.githubusercontent.com/tempoxyz/mpp-specs/main/specs/methods/tempo/draft-tempo-session-00.md
9. mpp.dev, Tempo session: https://mpp.dev/payment-methods/tempo/session
10. mpp.dev, Pay for sessions: https://mpp.dev/guides/pay-for-sessions
11. Tempo docs, Account Keychain (access keys): https://tempo.com/developers/docs/protocol/transactions/AccountKeychain
12. Stripe docs, Agentic commerce: https://docs.stripe.com/agentic-commerce
13. Stripe docs, Shared payment tokens (agent variant): https://docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens.md?agent-seller=agent
14. Stripe docs, Link Agent Wallet, Enable agents to spend: https://docs.stripe.com/agentic-commerce/agents/link-agent-wallet/use-link-wallet-pay-online
15. Stripe docs, Issuing for agents: https://docs.stripe.com/issuing/agents
16. Visa Developer, Visa Intelligent Commerce overview: https://developer.visa.com/capabilities/visa-intelligent-commerce/overview
17. Visa Developer, Visa Intelligent Commerce concepts: https://developer.visa.com/docs/visa-intelligent-commerce/concepts
18. visa/trusted-agent-protocol repository: https://github.com/visa/trusted-agent-protocol
19. Mastercard press release, "Mastercard unveils Agent Pay", 2025-04-29: https://newsroom.mastercard.com/news/press/2025/april/mastercard-unveils-agent-pay-pioneering-agentic-payments-technology-to-power-commerce-in-the-age-of-ai
20. Verifiable Intent repository README (maintained by Mastercard, draft v0.1): https://github.com/agent-intent/verifiable-intent
21. Verifiable Intent, `spec/constraints.md` (0.1-draft, 2026-02-18): https://raw.githubusercontent.com/agent-intent/verifiable-intent/main/spec/constraints.md
22. ERC-7715, Request Permissions from Wallets (draft): https://eips.ethereum.org/EIPS/eip-7715
23. ERC-7710, Smart Contract Delegation (draft): https://eips.ethereum.org/EIPS/eip-7710
24. MetaMask Delegation Framework, `src/enforcers`: https://github.com/MetaMask/delegation-framework/tree/main/src/enforcers
25. Coinbase Developer Platform, Spend Permissions: https://docs.cdp.coinbase.com/wallet-api/v2/evm-features/spend-permissions
26. coinbase/spend-permissions README: https://raw.githubusercontent.com/coinbase/spend-permissions/main/README.md
27. Safe modules, Allowance module README: https://github.com/safe-global/safe-modules/tree/main/modules/allowances
28. Zodiac Roles v2 README: https://github.com/zodiaceco/zodiac-modifier-roles-v2
29. Zodiac Roles docs, Allowances: https://docs.roles.gnosisguild.org/general/allowances
30. Agentic Commerce Protocol home page: https://www.agenticcommerce.dev/
31. MPP Stripe charge draft: https://raw.githubusercontent.com/tempoxyz/mpp-specs/main/specs/methods/stripe/draft-stripe-charge-00.md

Not readable on 2026-12-06: the Mastercard developer pages for Agent Pay (developer.mastercard.com/mastercard-agent-pay/documentation/..., HTTP 404 to automated reads) and the Mastercard "Verifiable Intent" story pages (HTTP 403).

## Site follow-up (proposal, needs the owner's ok)

[site/compare.html](../site/compare.html) is not changed by this draft. Rows that could be added there, each already backed by a source above:

1. **x402 `auth-capture`** (hold, capture, void, refund) with "Not paid by Leeway" [6]. The page lists `exact`, `upto` and `batch-settlement` only.
2. **Stripe Shared Payment Token** as its own row (not only inside MPP): `usage_limits`, one seller, revocable [13]; Leeway: nothing (no Stripe rail).
3. **Stripe Issuing for agents**: per-authorization and interval limits, merchant categories, real-time authorization [15]; Leeway: nothing.
4. **Visa Intelligent Commerce mandate**: `declineThreshold`, `effectiveUntilTime`, recurrence, merchant [17]. The page has the Trusted Agent Protocol only.
5. **Mastercard Verifiable Intent constraints** [20][21], marked draft v0.1, replacing "No field set in the cited announcement" for Mastercard.
6. **Tempo access-key spending limits** next to the MPP session row, since mpp.dev points to them for total budgets [10][11].
7. **Safe Allowance module and Zodiac Roles** rows, with Leeway's `safe-allowance` / `safe-roles` signers marked preview.

The plain-English mapping table above could also replace or precede section 1 of the page, if the owner prefers a shorter entry point.
