# Leeway · MPP (Machine Payments Protocol) under the x402 gate

Status: design only. Nothing in this document is implemented. Roadmap item: "More protocols: Stripe / Tempo MPP payments under the same policy as x402" ([../ROADMAP.md](../ROADMAP.md), "Next").
Date: 2026-12-05. Every external source below was read on 2026-12-05 unless another date is given; the dates in brackets are the sources' own dates where they state one.

## 1. Decision in one paragraph

Treat an MPP challenge exactly as Leeway treats an x402 payment requirement: one more way for a merchant to say "pay this much, to this recipient, in this asset, on this network". The gate does not change: simulate or read what will leave the wallet, evaluate the policy (environment limits, budget sessions, spend grants, intent mandates, the policy file, the radar pause), ask the owner when the policy says so, sign once, record in the hash-chained ledger. The first stage supports only the MPP methods whose credential Leeway can already sign today, Circle USDC through an EIP-3009 authorization (`usdc` and `evm` methods, `charge` intent), behind `LEEWAY_MPP=preview`, off by default. Tempo-native charges come next and need a new chain in Leeway. MPP `session` (payment channels) is refused in the first stages for the same reason x402 `batch-settlement` is refused today, and if it is ever allowed the channel deposit is charged at its full amount, like `upto`. Stripe card payments through Shared Payment Tokens need a Stripe or Link account on the agent side, not a wallet signature, and are an owner decision, not an engineering default.

## 2. What MPP is today (facts, with sources)

| Fact | Detail | Source |
|---|---|---|
| Who, when | "Co-authored by Tempo and Stripe"; announced 2026-03-18 together with Tempo mainnet | [S1] Stripe blog (2026-03-18); [S2] The Block (2026-03-18) |
| Spec home | `github.com/tempoxyz/mpp-specs`; specs CC0 1.0, tooling Apache-2.0 or MIT; latest commit 2026-12-04 ("feat(stripe-charge): add optional methodDetails.livemode") | [S3], [S4] |
| Core spec | `specs/core/draft-httpauth-payment-01.md`, "The 'Payment' HTTP Authentication Scheme", authors from Tempo Labs and Stripe. On the IETF Datatracker `draft-ryan-httpauth-payment-01` is an individual draft dated 2026-03-17 whose state reads "Expired"; the repository copy keeps changing. There is no working-group adoption | [S5], [S6] |
| Spec layout | `intents/`: `draft-payment-intent-charge-00`, `draft-payment-intent-subscription-00` (no standalone session intent draft; sessions are defined per method). `methods/`: tempo (charge, session, subscription), stripe (charge, subscription), evm (charge, session), usdc (charge), card, solana, lightning, stellar, xrpl, hedera, nearintents. `extensions/`: discovery, an MCP transport draft | [S4] |
| Registries | The draft asks IANA for "HTTP Payment Methods" and "HTTP Payment Intents" registries (Specification Required). The intents registry is "initially empty"; `charge` and `session` are the examples, not registered entries | [S5] |
| Reference SDK | `mppx` (`github.com/wevm/mppx`), TypeScript; `mppx@0.22.7` released 2026-12-03. Client: `Mppx.create({ methods: [tempo({ account })] })` polyfills global `fetch` and pays 402s automatically; server: `mppx.charge(...)`, `mppx.session(...)`, `npx mppx validate <url>` | [S7], [S8] |
| Stripe side | Stripe accepts MPP through `PaymentIntents`; cards and Link through Shared Payment Tokens (minimum 0.50 USD), stablecoins to a Stripe crypto deposit address on Tempo (minimum 0.01 USDC; "transfers on the Tempo network use USDC.e"); API version `2026-07-29.preview`; `hostedFeePayer` sponsorship since mppx 0.9.2. Stripe says it builds "payment support for both MPP and x402" | [S9], [S1] |
| x402 bridge | `mppx` can serve one route to MPP and x402 v2 `exact` (EIP-3009) clients: it "Returns MPP and x402 Challenges on `402` responses", verifies x402 through a configured facilitator, and maps x402 `exact` onto MPP `charge`. Only extension-free `exact` is bridged | [S10], [S11] |

## 3. The protocol, as specified

### 3.1 Challenge (server to client)

`402 Payment Required` with one or more `WWW-Authenticate: Payment ...` header lines (one challenge each; the client picks one). Auth-params [S5], [S12]:

| Param | Required | Rule |
|---|---|---|
| `id` | yes | "MUST be non-empty"; the server "MUST bind the challenge `id`" to the other params and "MUST verify the binding when processing a credential". HMAC-SHA256 over `realm|method|intent|request|expires|digest|[header]|opaque` is the recommended (SHOULD) scheme; the client cannot check it |
| `realm` | yes | protection space, "typically the API domain" |
| `method` | yes | lowercase ASCII: `tempo`, `stripe`, `evm`, `usdc`, ... |
| `intent` | yes | `charge`, `session`, `subscription` |
| `request` | yes | base64url (no padding) of JCS-canonical JSON: `amount` (string, base units), `currency`, `recipient`, optional `description`, `externalId`, `methodDetails` |
| `expires` | SHOULD | RFC 3339; "Clients MUST NOT submit credentials for expired challenges" |
| `digest` | SHOULD with a body | RFC 9530 request-body digest |
| `header` | no | if present "MUST be `Payment-Authorization`" (the credential goes there instead of `Authorization`) |
| `opaque` | no | base64url JCS JSON the client "must echo ... back unchanged" |
| `description` | no | display only |

### 3.2 Credential (client to server)

`Authorization: Payment <base64url JSON>` (or `Payment-Authorization` when advertised; "A Payment credential received in any other field MUST NOT satisfy the challenge"). The JSON is `{ challenge, source?, payload }`: `challenge` echoes the wire values of the chosen challenge, `source` is the payer identity (`did:pkh:eip155:<chainId>:<address>` recommended), `payload` is method-specific [S5], [S13].

### 3.3 Receipt

`Payment-Receipt: <base64url JSON>` with `status: "success"`, `method`, `timestamp`, `reference` (transaction hash, PaymentIntent id, channel id), optional `externalId`, `fundingCurrency`, `subscriptionId`. Servers SHOULD send it on success and "MUST NOT return a `Payment-Receipt` header on error responses". The core spec does not sign receipts and does not put the amount in them; the `usdc` method adds `type`, `challengeId` and a CAIP-2 `network` [S5], [S14], [S15].

### 3.4 Errors

An invalid, expired, replayed or malformed credential gets a fresh `402` with a new challenge and an RFC 9457 problem body (`payment-required`, `payment-insufficient`, `payment-expired`, `verification-failed`, `invalid-challenge`, `malformed-credential`, `invalid-payload`, `payment-action-required`); `400 method-unsupported`; `403` when paid but denied by policy; `404`/`410` when the resource is gone, and then "the credential is not consumed" [S5].

### 3.5 Replay and amount binding

- Core: "A payment proof MUST be usable exactly once"; with concurrent requests, "at most one successful payment settlement and one resource delivery". The challenge binding "doesn't detect reuse"; the method does [S5], [S13].
- `tempo/charge`: the signed TIP-20 transfer "MUST authorize payment in the requested TIP-20 token sufficient to satisfy the challenge parameters"; the server verifies amount, recipient and a 32-byte attribution memo (`mpp` tag, version `0x01`, 10 bytes `keccak256(realm)`, 10 bytes `keccak256(clientId)`, 7 bytes `keccak256(challengeId)`), rejects a transaction already included on chain, and keeps an accepted-transfer record until the challenge expires. `validBefore` must not exceed the challenge `expires` [S16].
- `usdc/charge` (EVM profile): `payload.type` MUST be `authorization` (EIP-3009); `payload.value` equals `request.amount`, `payload.to` is `request.recipient`, `decimals` MUST be 6, `request.currency` MUST be Circle's native USDC on that chain; the nonce is not random: "The authorization nonce MUST bind the selected challenge" (`keccak256` of JCS JSON over challenge id, method, realm, intent and the request hash); replay key `(chainId, verifyingContract, payload.from, payload.nonce)` [S15].
- `evm/charge`: credential types `permit2` (recommended), `authorization` (EIP-3009), `transaction`, `hash`; no facilitator, the server submits and pays gas for `permit2`/`authorization`; replay by Permit2 nonce or EIP-3009 nonce; `methodDetails.chainId` and `permit2Address` required; "Clients MUST reject challenges whose chainId does not match a chain they support" [S17]. *Implementation note (2026-12-05):* the draft says the `authorization` nonce is `keccak256(abi.encodePacked(id, realm))`, but the reference implementation `wevm/mppx` (`src/evm/Types.ts` `challengeHash`, commit `b224b234eb` of 2026-10-02, "fix(evm): frame nonce hash inputs") computes `keccak256(UTF-8 of JSON.stringify([id, realm]))` and its server rejects any other nonce; `mppx` also reads an absent `credentialTypes` as Permit2 only. The preview follows `mppx` on both points ([../MPP.md](../MPP.md)).
- `stripe/charge`: payload `{ spt, externalId? }`; an SPT is "A single-use token (prefixed with `spt_`)" created through the Stripe API with `usage_limits` (`currency`, `max_amount`, `expires_at`) and `seller_details.networkId`; the server charges a `PaymentIntent` with `shared_payment_granted_token` and "MUST verify the PaymentIntent `status` is `succeeded`"; req-014: "Clients MUST verify the payment amount in the challenge matches" what they agreed; the mppx docs add that the server "must derive SPT parameters (amount, currency, expiry, limits) itself" and that "SPT creation requires a Stripe secret key" [S18], [S19].

### 3.6 Intents

- `charge`: one fixed amount; the server "settles the transaction before returning the response" [S20].
- `session` (Tempo): `amount` is "the price per unit of service in base units (6 decimals), not a total charge"; `suggestedDeposit`, `methodDetails.escrowContract` (required), `channelId`, `minVoucherDelta`, `sessionProtocol` v1/v2. Credentials: `open` (a channel-opening transaction), `topUp`, `voucher`, `close`. A voucher is EIP-712 `Voucher(bytes32 channelId,uint128 cumulativeAmount)` (`uint96` in v2), domain `Tempo Stream Channel` (v1) or `TIP20 Channel Reserve` (v2), `verifyingContract` = the escrow. Contract: `open` (payer), `topUp` (payer; cancels a pending close), `settle` and `close` (payee only; close refunds `deposit - cumulativeAmount`), `requestClose` (payer) then `withdraw` after a grace period ("at least 15 minutes"; mppx docs say 900 s). "Channels have no expiry; they stay open until explicitly closed." The spec defines no exposure cap beyond the deposit and says clients using `authorizedSigner` "SHOULD limit channel deposits to acceptable loss amounts". The escrow in mppx is the TIP-1034 precompile at `0x4d50500000000000000000000000000000000000` [S21], [S22], [S23].
- `subscription`: recurring fixed payments; out of scope here [S4].

### 3.7 Methods relevant to Leeway

| Method | Intents | What the client signs | Can Leeway sign it today? |
|---|---|---|---|
| `usdc` | charge | EIP-3009 `transferWithAuthorization` on Circle USDC, challenge-derived nonce | Yes, the x402 `exact` signer (`signTypedData`), with a new nonce rule. Networks: the pinned `X402_USDC` set |
| `evm` | charge, session | Permit2 witness transfer, EIP-3009, a raw tx, or a tx hash; any ERC-20 on any chain | `authorization` yes (pinned USDC only); `permit2` later (Leeway has Permit2 code for `upto`, but the witness type differs); `transaction`/`hash` no (gas and broadcast from the agent wallet, weaker binding per the spec) |
| `tempo` | charge, session, subscription | A Tempo transaction (type `0x76`) with TIP-20 `transfer`/`transferWithMemo`; chain 4217 mainnet, 42431 Moderato testnet; optional `feePayer` sponsorship and `keyAuthorization` | No. Tempo is not a Leeway chain; needs chain data, RPC, a TIP-20 reader, the memo, and a signer path for the 0x76 transaction type |
| `stripe` | charge (subscription draft exists) | Nothing on chain: an `spt_` token from a Stripe/Link account | No. Needs an agent-side Stripe or Link credential (`link-cli`, `issued_tokens` API) |

### 3.8 Where MPP differs from x402 v2

| | x402 v2 ([S24] spec v2.0, 2025-12-09; [S25] `upto`) | MPP |
|---|---|---|
| Challenge | `PAYMENT-REQUIRED` header, base64 JSON `{x402Version, resource, accepts[], extensions}` | `WWW-Authenticate: Payment` auth-params, one header per option, `request` as JCS JSON |
| Credential | `PAYMENT-SIGNATURE` `{x402Version, resource, accepted, payload}` | `Authorization: Payment` `{challenge, source, payload}` |
| Receipt | `PAYMENT-RESPONSE` SettleResponse with `success`, `transaction`, `network`, `amount` | `Payment-Receipt` with `status`, `reference`, no amount in the core |
| Who settles | A facilitator (`/verify`, `/settle`, `/supported`) chosen by the merchant | The merchant's own server, except `evm`'s optional x402 bridge |
| Challenge binding | Scheme and extension dependent; Permit2 witness binds `payTo` and `facilitator` for `upto` | Core: HMAC-bound `id`, echoed challenge, optional body `digest`; method: memo or challenge-derived nonce |
| Variable amounts | `upto`: `amount` is the maximum; the facilitator settles the actual amount, SettleResponse `amount` says how much | No `upto`. Variable usage is `session`: deposit a channel, sign cumulative vouchers, close to refund |
| Many small payments | `batch-settlement` (escrow + vouchers), refused by Leeway | `session` (escrow + vouchers) |
| Assets | On-chain only (CAIP-2 networks) | Stablecoins on Tempo and EVM, cards and Link through Stripe, Lightning, others |
| Replay | Random EIP-3009 nonce / Permit2 nonce, `validBefore` at most 300 s in Leeway | Method-specific: challenge-bound nonce or memo, accepted-transfer record, SPT single use |
| Errors | Protocol-specific | RFC 9457 problem details, always with a fresh challenge |
| Compatibility | – | `mppx` serves x402 `exact` and MPP on one route; the client may see both headers in one 402 |

## 4. Mapping onto Leeway

### 4.1 What carries over unchanged

| Leeway piece | How it applies to MPP |
|---|---|
| One gate (`execute.js`): parse, evaluate, approve, reserve under the ledger lock, sign, record | Identical. `payX402` already separates "read the requirements" (`paymentRequirements`) from "sign the chosen option". MPP adds a second parser and a second signer branch |
| Budget sessions (`sessions.json`, `sessionHostOf`, `sessionMerchantMatches`) | Match on the canonical host of the paid URL, as today. The MPP `realm` is not used for matching (it is a merchant-chosen string); it is recorded in the memo. Same https-only rule, same loopback switch, same daily cap |
| Intent mandates (`action: 'x402'`, `counterparties`, `schemes`) | A mandate for a host should cover a payment to that host in the pinned USDC whichever protocol carried the challenge, so the mandate action stays `x402`-shaped; add a `protocols` field (`x402`, `mpp`), default both, and keep `schemes` for x402 only. Owner decision (Q3) |
| Policy file (`action: 'x402'`, `chain`, `asset`, `counterparty`) | Same action context: type, chain, asset, host. Add `protocol` as an optional condition so a rule can say "no MPP yet" |
| Approvals (`kind: 'x402'`, params bound to `payTo`, `asset`, `amount`, `network`, `scheme`) | Add `protocol`, `method`, `intent`, `challengeId` to the bound params. An approval for an x402 option never pays an MPP challenge and the reverse |
| Ledger (`record()` with `grant`/`session`/`mandate`, `meta.tool`) | `meta.tool: 'mpp'`, `meta.method`, `meta.intent`, `meta.challengeId`, `reference` from the receipt. One permission per spend, as today |
| Signer capabilities (`capabilities.x402`) | Add `capabilities.mpp` (EIP-3009 typed data for stage 1). `safe-propose` and `transfersOnly` signers refuse MPP as they refuse x402 |
| Spend radar, multi-agent budgets, velocity and counterparty limits, hard cap, deny lists, reputation of `recipient` | Unchanged: the payment is a USD-valued outflow to a host with an on-chain pay-to |
| On-chain limits (0.8) | A `charge` is funded like `exact`. A `session` deposit is never funded by the on-chain permission (same rule as `upto`) |
| Leeway Firewall | Not involved: MPP is an HTTP flow signed by the agent key, like x402 today. A wallet behind the firewall that pays MPP through `mppx` would show up as a plain EIP-3009 typed-data or a Tempo transaction; the firewall's `permit`/`signature` rules apply but see no MPP semantics (limitation L18) |
| Profiles | `x402_pay` stays in `payments` and `full`; `x402_quote` in every profile. No new write tool is strictly needed |

### 4.2 What is new

1. **A second challenge parser.** Read every `WWW-Authenticate: Payment` header (RFC 9110 list syntax, quoted strings, several headers), base64url-decode `request` and `opaque`, and keep the raw wire values so the credential echoes them byte for byte. Reject a challenge whose `id` is empty, whose `header` is anything but `Payment-Authorization`, whose `request` is not valid JSON, or whose `expires` is past. Never trust `description`.
2. **Option selection across protocols.** One 402 may carry a `PAYMENT-REQUIRED` header and `WWW-Authenticate: Payment` lines. Rule: collect both lists, price every option Leeway can settle, pick by a fixed order (x402 `exact`, then MPP `usdc`/`evm` `authorization`, then x402 `upto`), never the cheapest, and pay once. The quote shows all of them with `protocol` on each row.
3. **The EIP-3009 branch with a derived nonce.** For `usdc` (and `evm` with `credentialTypes` including `authorization`), compute the nonce as the spec defines it, sign `TransferWithAuthorization` against the pinned USDC domain (as `exact` does), `validAfter = now - 30`, `validBefore = min(challenge expires, now + 300)`. The derived nonce means a retry of the same challenge produces the same authorization; the token contract refuses a second use, so Leeway's "failed payments still count" rule gets stronger here, not weaker.
4. **Credential and receipt handling.** Send `Authorization: Payment <...>` or `Payment-Authorization` exactly as advertised; echo `opaque`; set `source` to `did:pkh:eip155:<chainId>:<agent address>`; refuse to follow redirects (as today); parse `Payment-Receipt` on 2xx, treat it as information, store `reference`; treat a 402 after payment as `payment_failed` and still record the spend.
5. **`LEEWAY_MPP`** (`off` by default, `preview` to enable). Off: MPP options are listed in `x402_quote` as unpriced with `error: "MPP is disabled (LEEWAY_MPP)"`; `x402_pay` never signs one. Tighten-only in `config.env`: the file may turn it off, never on.
6. **Tool surface.** Recommendation: keep `x402_quote` / `x402_pay` as the tool names in the preview (zero new tools, the 34-tool count holds, the `payments` profile is unchanged) and add an optional `protocol: 'auto' | 'x402' | 'mpp'` argument to `x402_pay`. Rename to protocol-neutral names (`pay_quote` / `pay_url`, with the old names as aliases) only when MPP leaves preview, as a 1.0 decision (Q1).

### 4.3 What is charged "at the maximum"

| MPP case | Amount charged to limits, sessions, grants, mandates, the ledger | Why |
|---|---|---|
| `charge` (`usdc`, `evm` authorization) | `request.amount`, exactly; the signed `value` must equal it | Like `exact`: the authorization moves exactly this much |
| `evm` `permit2` charge with `splits` | The permit's `permitted.amount` | The permit is what can move; `splits` only say where |
| `session` open | The full channel deposit (what the opening transaction locks) | Once locked, the payee can `settle`/`close` up to `cumulativeAmount <= deposit`, and the payer's `withdraw` needs a grace period the payee can pre-empt. The refund on close is information only and never gives budget back, exactly as the settled amount of `upto` is information only today |
| `session` top-up | The `additionalDeposit` | Same reason |
| `session` voucher | Nothing new (already charged at open) but refused while the cumulative amount would exceed what Leeway recorded as deposited | A voucher above the deposit cannot settle; a voucher Leeway did not count is a bug |
| `stripe` SPT | `usage_limits.max_amount` | The merchant can charge up to it |

### 4.4 Fail closed

- `LEEWAY_MPP` unset or `off`: never sign an MPP credential.
- Unknown `method`, `intent` other than `charge` (stage 1), `currency` not the pinned Circle USDC for the chain, `methodDetails.chainId` not in `LEEWAY_EXECUTION_CHAINS`, `decimals` present and not 6, `amount` not a positive integer string, `recipient` not a valid address or flagged by reputation, reputation unavailable: refuse or ask, as x402 does.
- A challenge without `expires`: refuse (Leeway caps authorizations at 300 s; an open-ended challenge would let the merchant settle later than the owner saw). This is stricter than the spec, which only says SHOULD.
- `expires` more than 300 s ahead: sign with `validBefore = now + 300` anyway and say so in the result; the merchant may reject it, Leeway does not widen its window.
- `header` present and not `Payment-Authorization`; `opaque` or `request` larger than a fixed size (16 KB); more than 8 challenges; `request` with unknown `methodDetails` the policy cannot evaluate: refuse.
- Any `keyAuthorization`, `authorizedSigner` or other delegation inside a credential: never sign. These grant a key the right to pay later, outside the gate.
- Never create a Tempo channel, Permit2 approval or standing allowance for MPP. The only standing-approval exception stays the EIP-2612 permit for exactly the `upto` maximum.
- Dual-protocol responses: if both an x402 and an MPP option are payable and the 2xx comes back with neither `PAYMENT-RESPONSE` nor `Payment-Receipt`, record the spend as unconfirmed under the protocol that was paid. Never retry with the other protocol in the same call.
- `digest` present: compute RFC 9530 `sha-256` over the request body Leeway is about to send and refuse if it differs (a merchant must not bind a payment to a body the agent did not write). `x402_pay` sends GET today; a body is a later option.

### 4.5 Threat-model rows to add (THREAT_MODEL.md §4.1)

| Id | Threat | Mitigation to build |
|---|---|---|
| S6-mpp | **Malicious MPP merchant**: an unknown token as `currency`, a `chainId` for another network, a huge `amount`, `expires` far in the future or absent, `splits` to other recipients, `header` pointing somewhere odd, oversized `opaque`, a `digest` for a body the agent did not write | Pinned USDC only; chain from `methodDetails.chainId` must be a Leeway chain in `LEEWAY_EXECUTION_CHAINS`; `amount` priced and checked against `max_usd`, the policy and the hard cap; `validBefore` capped at 300 s; `splits` refused in stage 1; `header` must be `Payment-Authorization`; size caps; `digest` recomputed |
| S23 | **Paid twice for one resource** (a 402 with x402 and MPP options, or a merchant that answers the paid request with a new 402) | One option per call, fixed preference order; a new 402 after payment is `payment_failed` and the spend is recorded; no automatic second protocol |
| S24 | **Replay of a derived-nonce authorization** across merchants or challenges | The nonce binds `challengeId`, `realm`, `method`, `intent` and the request hash, and Leeway signs only against the pinned USDC domain of the chain named; the token contract consumes the nonce once |
| S25 | **Session deposit drain** (channel opened, server never settles or never closes; `authorizedSigner` compromised; forced close pre-empted) | Stage 1 to 2: `session` refused with a reason, like `batch-settlement`. If allowed later: deposit charged in full, `maxDeposit` equals the per-payment cap of the covering session or mandate, no `authorizedSigner`, Leeway runs `requestClose` on expiry, the refund is information only |
| S26 | **Delegation smuggled in a credential** (`keyAuthorization`, `authorizedSigner`, Permit2 approvals) | Never signed; the credential builder has no such fields; a test asserts the serialized credential contains none |
| S27 | **Stripe or Link credential on the agent host** (a secret key or an `spt_` the agent can mint without Leeway) | Not supported in preview. If ever supported, the SPT is created by Leeway's gate from a credential only the server process can read (L2), with `usage_limits.max_amount` equal to the approved amount and `expires_at` at most 5 minutes |
| S28 | **MPP enabled from an untrusted file** | `LEEWAY_MPP` is tighten-only in `config.env`; the preview is enabled from the client's environment only |

Known limitations to add: receipts are unsigned and optional, so settlement is confirmed by Leeway's own chain read of `reference` when possible, otherwise recorded as unconfirmed (extends L5); the `realm` is merchant-chosen and is not a policy key.

## 5. Staged plan

| Stage | Scope | Ships when |
|---|---|---|
| 0 · Read only | MPP challenge parser; `x402_quote` lists MPP options with `protocol: 'mpp'`, priced only for `usdc`/`evm` authorization on pinned USDC, never paid; docs: this file, a README note "MPP: quote only" | Tests offline; no flag needed, nothing can sign |
| 1 · Preview charge | `LEEWAY_MPP=preview`: `x402_pay` settles `usdc` and `evm` (`authorization`) `charge` on the pinned USDC testnets first (Base Sepolia, Polygon Amoy, Sepolia), then mainnets under the same `LEEWAY_EXECUTION_CHAINS` rule; approvals, sessions, mandates, policy file, ledger, radar all charged; threat rows S6-mpp, S23, S24, S26, S28 | Offline tests green; one live run against a merchant started with `mppx` on a testnet, recorded in `docs/E2E-MPP.md` like `E2E-0.8.md`; CHANGELOG entry says "preview, off by default" |
| 2 · Tempo charge | Tempo as a Leeway chain (4217, 42431): chain data and RPC, TIP-20 balance and decimals reads, the 0x76 transaction type in the local signer, the attribution memo, `feePayer` accepted only when the merchant pays (never signing a `keyAuthorization`); pinned TIP-20 stablecoins (which ones: Q4) | Same bar as stage 1, testnet (Moderato) first |
| 3 · Sessions, decision point | Either keep refusing `session` (recommended until a deposit-sized exposure is acceptable to owners) or implement open-and-charge-the-deposit under a mandate with `max_per_tx_usd` as the deposit cap; threat row S25 | Owner call (Q5) |
| 4 · Stripe SPT | Investigation only: can an SPT be minted inside the gate from a server-side Stripe credential with limits equal to the approval? Write-up, no code until answered | Owner call (Q6) |

Out of preview (any stage) only after a hands-on review of the release candidate, as every release.

## 6. Test plan

Offline, in the style of `server/test/x402-v2.js` (in-process mock merchant through `fetchImpl`, `test/fixtures/chain-stub.mjs` for token reads, nothing leaves the machine):

- **Parser**: several `WWW-Authenticate` headers in one response; quoted-string escapes; `request` JCS round trip; `opaque` echoed byte for byte; `header=Payment-Authorization`; a response that carries both `PAYMENT-REQUIRED` and `WWW-Authenticate: Payment`; a `WWW-Authenticate: Bearer` line next to a `Payment` line is ignored.
- **Binding and nonce**: the mock merchant computes the HMAC `id` with the spec's test vectors and the `usdc` nonce derivation, verifies the EIP-3009 signature against the pinned domain, and rejects any mismatch; the same challenge signed twice yields the same nonce; a different `realm` yields a different nonce.
- **Charging**: a `charge` is charged at `request.amount` to the environment limits, a budget session, a grant, a mandate, a policy-file budget and a per-agent budget; `max_usd` below the amount blocks; the mandate `protocols` field (if adopted) is respected; `LEEWAY_MPP=off` lists but never pays; `config.env` cannot turn it on.
- **Fail closed**: each row of §4.4 has a case that ends in `blocked` with the reason text, including `expires` absent, `chainId` outside `LEEWAY_EXECUTION_CHAINS`, a non-pinned `currency`, `splits`, `session` and `subscription` intents, `keyAuthorization` in a Tempo challenge, a redirect after the challenge, a second 402 after payment.
- **Ledger**: the entry carries `meta.tool: 'mpp'`, `method`, `intent`, `challengeId`, `reference`; `verify_ledger` passes; `spending_report` groups by tool; the radar sees a first-ever counterparty.
- **Dual-protocol**: both options priced, fixed order chosen, the other option never signed; receipts of either kind parsed.
- **Signers**: `safe-propose` and `transfersOnly` refuse; the Privy/Turnkey mocks sign typed data and the mock merchant verifies it.

Live checks that skip cleanly when the network is flaky: a merchant started from the mppx quickstart on Base Sepolia (`usdc`/`evm` method) paid by `x402_pay`; the receipt `reference` looked up on chain; `npx mppx validate` is a server-side tool and does not test Leeway, so it is not part of the plan.

## 7. Open questions for the owner

1. **Tool names.** Keep `x402_quote` / `x402_pay` through the preview and rename to neutral names at 1.0, or add `mpp_quote` / `mpp_pay` now (two more tools, a profile change)?
2. **Preference order** when a 402 offers x402 and MPP for the same price: x402 first (shipped, facilitator-settled) or MPP first (merchant-settled, no facilitator)? This document proposes x402 first.
3. **Mandates.** Should an existing `action: 'x402'` mandate cover an MPP charge to the same host and asset without re-approval (proposed: yes, with an optional `protocols` restriction), or must the owner approve MPP separately?
4. **Tempo assets.** Which TIP-20 tokens to pin (Stripe's docs say USDC.e on Tempo; mpp.dev examples use OUSD), and whether Tempo mainnet is ever in `LEEWAY_EXECUTION_CHAINS` by default (proposed: never, like every mainnet).
5. **Sessions.** Refuse channels for now (proposed), or accept a deposit charged in full under a mandate?
6. **Stripe.** Is a card rail wanted at all? It means a Stripe or Link account whose secret must live where only the server process can read it.
7. **Flag name and default.** `LEEWAY_MPP=off|preview` as proposed, or fold it into `LEEWAY_PROFILE`?

## 8. What the public documents do not specify yet

- *(added 2026-12-05, from the implementation)* The `evm` charge draft's nonce derivation text (`abi.encodePacked(id, realm)`) and the `mppx` reference implementation (`JSON.stringify([id, realm])`, commit `b224b234eb`) disagree; the drafts carry no `evm` nonce vector that would settle it. The `usdc` draft's A.1 wire example decodes to a recipient one hex character short of its JSON example.

- The IANA registries are empty and the core draft is an expired individual submission on the Datatracker; the repository is the living spec. Field names may still change (the session voucher type already changed between v1 and v2).
- Receipts are not signed, carry no amount in the core, and are optional. A client cannot prove settlement from a receipt alone.
- The core draft defines no error code for an amount mismatch on a `transaction` credential, no overpayment rule, and no clock-skew tolerance for `expires`.
- The `session` intent has no standalone intent draft; its wire fields are per method. The Tempo channel grace period is "at least 15 minutes" in the spec and 900 s in the mppx docs; `CLOSE_GRACE_PERIOD` has no value in the interface.
- `tempo/charge` says `chainId` defaults to 42431 while its examples use 4217; `decimals` is absent from the Tempo schema and required (6) in `usdc`.
- `evm/charge` with the x402 bridge: the mppx docs show the behaviour, the spec does not define a dual-protocol 402 response or how a merchant must deduplicate a payment made through either protocol (the `usdc` draft asks deployments to "enforce one logical purchase across those offers", nothing more).
- Stripe's SPT path: how an agent obtains an SPT without a Stripe secret key is described only through Link tooling (`link-cli`, "issued_tokens" API); limits beyond `max_amount` and `expires_at` (merchant binding) are not in the draft.
- No public statement from Stripe or Tempo about x402 `upto` support in `mppx` beyond a facilitator table entry.

## Sources

- [S1] Stripe, "Introducing the Machine Payments Protocol", 2026-03-18: https://stripe.com/blog/machine-payments-protocol
- [S2] The Block, "Tempo Mainnet goes live with Machine Payments Protocol for agents", 2026-03-18: https://www.theblock.co/news/ecosystems/2026-03-18-tempo-mainnet-goes-live-with-machine-payments-protocol-for-agents-394131
- [S3] tempoxyz/mpp-specs README: https://github.com/tempoxyz/mpp-specs
- [S4] tempoxyz/mpp-specs tree and commits (latest 2026-12-04): https://api.github.com/repos/tempoxyz/mpp-specs/git/trees/main?recursive=1 · https://api.github.com/repos/tempoxyz/mpp-specs/commits
- [S5] Core draft, repository copy: https://raw.githubusercontent.com/tempoxyz/mpp-specs/main/specs/core/draft-httpauth-payment-01.md
- [S6] IETF Datatracker, draft-ryan-httpauth-payment-01 (2026-03-17, individual, state Expired): https://datatracker.ietf.org/doc/draft-ryan-httpauth-payment/
- [S7] mppx TypeScript SDK docs: https://mpp.dev/sdk/typescript
- [S8] wevm/mppx releases (0.22.7, 2026-12-03): https://api.github.com/repos/wevm/mppx/releases
- [S9] Stripe docs, MPP and MPP sessions: https://docs.stripe.com/payments/machine/mpp · https://docs.stripe.com/payments/machine/mpp/sessions
- [S10] mpp.dev, "Use MPP with x402": https://mpp.dev/guides/use-mpp-with-x402
- [S11] mpp.dev, "MPP vs x402" (vendor comparison): https://mpp.dev/mpp-vs-x402
- [S12] mpp.dev, Challenges: https://mpp.dev/protocol/challenges
- [S13] mpp.dev, Credentials: https://mpp.dev/protocol/credentials
- [S14] mpp.dev, Receipts: https://mpp.dev/protocol/receipts
- [S15] usdc method draft: https://raw.githubusercontent.com/tempoxyz/mpp-specs/main/specs/methods/usdc/draft-usdc-charge-00.md
- [S16] tempo charge draft: https://raw.githubusercontent.com/tempoxyz/mpp-specs/main/specs/methods/tempo/draft-tempo-charge-00.md
- [S17] evm charge draft: https://raw.githubusercontent.com/tempoxyz/mpp-specs/main/specs/methods/evm/draft-evm-charge-00.md
- [S18] stripe charge draft: https://raw.githubusercontent.com/tempoxyz/mpp-specs/main/specs/methods/stripe/draft-stripe-charge-00.md
- [S19] mpp.dev, Stripe method: https://mpp.dev/payment-methods/stripe
- [S20] mpp.dev, Charge intent: https://mpp.dev/intents/charge
- [S21] tempo session draft: https://raw.githubusercontent.com/tempoxyz/mpp-specs/main/specs/methods/tempo/draft-tempo-session-00.md
- [S22] mpp.dev, Tempo session and "Pay for sessions" guide: https://mpp.dev/payment-methods/tempo/session · https://mpp.dev/guides/pay-for-sessions
- [S23] Tempo docs, pay as you go: https://tempo.com/developers/docs/guide/machine-payments/pay-as-you-go
- [S24] x402 specification v2 (v2.0, 2025-12-09): https://raw.githubusercontent.com/x402-foundation/x402/main/specs/x402-specification-v2.md
- [S25] x402 `upto` scheme, EVM: https://raw.githubusercontent.com/x402-foundation/x402/main/specs/schemes/upto/scheme_upto_evm.md
