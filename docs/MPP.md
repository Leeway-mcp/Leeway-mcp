# MPP (Machine Payments Protocol) · preview

Status: **preview, off by default, in the package since 1.0.0, pending a live run** (no payment to a live `mppx` merchant has been made yet;
[E2E-MPP.md](E2E-MPP.md) is the recipe, and the record of that run is the bar before the preview is announced). `x402_quote` and `x402_pay` can read an MPP challenge
(`WWW-Authenticate: Payment`, the Stripe / Tempo protocol) and, with `LEEWAY_MPP=preview`, pay an MPP `charge` in Circle USDC
through the same gate every x402 payment runs through. Design and sources: [design/mpp.md](design/mpp.md); the vocabulary map
of sessions and mandates across protocols: [design/payment-protocols-side-by-side.md](design/payment-protocols-side-by-side.md).

Spec versions this preview was written against (read 2026-12-05):

| Source | Version |
|---|---|
| `tempoxyz/mpp-specs` | commit `981eec3c16` (2026-12-04, "feat(stripe-charge): add optional methodDetails.livemode") |
| Core draft | `specs/core/draft-httpauth-payment-01.md` (Datatracker `draft-ryan-httpauth-payment-01`, individual, expired) |
| usdc method | `specs/methods/usdc/draft-usdc-charge-00.md` |
| evm method | `specs/methods/evm/draft-evm-charge-00.md` |
| Reference SDK | `mppx@0.22.7` (2026-12-03); `src/evm/Types.ts` `challengeHash` as of commit `b224b234eb` (2026-10-02, "fix(evm): frame nonce hash inputs"), re-read 2026-12-05 |

**Where the draft and the reference implementation disagree (evm nonce).** The `evm` draft says the EIP-3009 nonce is
`keccak256(abi.encodePacked(challenge.id, challenge.realm))`. `mppx`, which every live merchant runs, computes
`keccak256(UTF-8 of JSON.stringify([challenge.id, challenge.realm]))` and its server rejects a credential whose nonce differs.
Leeway follows `mppx` (checked in the source on 2026-12-05; the framed JSON preimage also removes the id/realm boundary ambiguity
of the concatenation). Vector: id `abc`, realm `api.example.com` → `0x5fc7620ab10ee4cbef955fe0902682f5688d24749a3a0322452c6728cd3d1425`
(`test/mpp.js`). If `mppx` changes this again, the test vector fails first.

The IANA registries the core draft asks for are empty and the drafts keep changing (the `usdc` draft's `methodDetails` shape is not the
one the design document assumed a day earlier). Field names may move again before this leaves preview.

## Enable

```
LEEWAY_MPP=preview        # in the MCP client config env only
```

- `LEEWAY_MPP` is `off` by default. Any other value than `off` or `preview` is a configuration error and the server refuses to start.
- `config.env` can only turn it **off** (`LEEWAY_MPP=off`), trusted file or not. The preview is enabled from the client's environment
  (threat model S38).
- With the flag off nothing changes: `tools/list` is byte-identical to 0.9.1 (no MPP word, no new argument), `x402_pay` never signs an
  MPP credential, and `x402_quote` lists MPP challenges unpriced with `problem: "MPP is disabled (LEEWAY_MPP …)"`.
- With the flag on the tool list keeps the same 36 tools (26 / 32 / 36); only `x402_pay` gains an optional `protocol: auto | x402 | mpp` argument and `propose_intent` an
  optional `protocols: [x402 | mpp]` field; every result row and payment result carries `protocol` (`x402` or `mpp`).

## What works (stage 1 and 2 of the design)

| Piece | Behaviour |
|---|---|
| Challenge | Every `WWW-Authenticate: Payment` line of a 402 is parsed (RFC 9110 auth-params, quoted-string escapes, several header lines; `Bearer` and other schemes ignored; at most 8 challenges). `request` and `opaque` are read as base64url without padding of JCS (RFC 8785) JSON; the wire values are kept and echoed byte for byte |
| Methods | `usdc` (the `evm` profile: `methodDetails: { type: "evm", evm: { chainId, decimals: 6, credentialTypes?: ["authorization"] } }`) and `evm` (flat `methodDetails: { chainId, credentialTypes, decimals?, permit2Address? }`; `credentialTypes` must be present and list `authorization`, because `mppx` treats an absent list as Permit2 only) |
| Merchant URL | https only on a public address (plain http to this machine, meaning localhost, `*.localhost`, 127.0.0.0/8 and ::1, only with `LEEWAY_X402_ALLOW_LOOPBACK=on` in the environment, for local testing: with it on, the agent can make Leeway read any plain-http service on this machine, so use it only on a development machine with no other local services; the refusal the agent sees says local merchants are disabled and does not name the setting; a host name that resolves to a private address is refused when the request is made, THREAT_MODEL S49), no credentials in the URL, a host name (no IP literal); the recipient may not be the zero address, the USDC contract or the agent wallet |
| Intent | `charge` only |
| Asset and networks | Circle's native USDC at its pinned address (`X402_USDC`) on the chain `methodDetails` names; signing needs the chain in `LEEWAY_EXECUTION_CHAINS`, mainnets never by default |
| Credential | `Authorization: Payment <base64url JSON>` (or `Payment-Authorization` when the challenge selects it): `{ challenge, source: did:pkh:eip155:<chainId>:<payer>, payload: { type: "authorization", from, to, value, validAfter, validBefore, nonce, signature } }`, one EIP-3009 `TransferWithAuthorization` signed against the pinned USDC domain (checked against the contract first), `validAfter = now − 30`, `validBefore = min(expires, now + 300)` |
| Nonce | `usdc`: `keccak256(JCS({ id, method: "usdc", realm, intent, requestHash }))` with `requestHash = keccak256(JCS(request))` (the draft's A.1 example nonce `0x03e1d1aa…d2c2` is reproduced); `evm`: `mppx`'s `challengeHash`, `keccak256(JSON.stringify([id, realm]))` (vector above); an `evm` id or realm containing `"` or `{` is refused as defence in depth. The same challenge is never signed twice while an earlier, unsettled authorization for it is still valid (ledger check; radar rule `re_signed_nonce` names any double signing) |
| Merchant text | Description (≤ 200), realm (≤ 100) and problem types are cut and stripped of control, bidi and zero-width characters and labelled merchant-supplied; a challenge id is shown as itself only when short and plain, else as `sha256:<16 hex>`; `expires` is normalised; refusal reasons quote merchant values as `merchant-supplied "…"`, printable ASCII, ≤ 40 characters. Approval cards carry none of it (method, chain, recipient, challenge reference), and Telegram cards defang URLs and strip bidi / zero-width characters in every request-carried line, as Slack, Discord and email already did (agent-chosen URL text included). `\uXXXX` escapes inside quoted-strings are decoded for display |
| Before signing | Pinned domain read from the chain; `balanceOf(payer) ≥ amount`; `authorizationState(payer, nonce)` must be unused (a challenge already settled is refused: nothing signed); pay-to reputation; the policy (limits, counterparty budgets, budget sessions, spend grants, intent mandates, the policy file, the radar pause); owner approval when the policy asks |
| After signing, before sending | A static `eth_call` of `transferWithAuthorization` as the merchant will submit it: a revert releases the reservation and nothing is sent |
| Approval card | "MPP charge: pay $X USDC to <merchant> for <url>", with the method, challenge id and realm in the warnings; the Telegram "Approve + start a $X session" button applies as for x402 |
| Charging | Exactly `request.amount`, to every limit, session, grant, mandate and the policy file's budgets, like x402 `exact` |
| Ledger | `tool: mpp`, `method` (usdc / evm), `challengeId`, chain, asset, URL key, the action with `protocol: mpp`, the receipt `reference` in the memo. `verify_ledger`, `spending_report` and the radar see it like any spend |
| Receipt and settlement | `Payment-Receipt` is parsed and returned as information. Settlement is read from the chain: `settlement: confirmed_onchain` when `authorizationState` is true after the response, else `unconfirmed` (with a note). A 2xx without a receipt is still `paid` content; the spend is recorded either way |
| After payment | A 402 (fresh challenge, RFC 9457 problem type reported), a redirect or an error is `payment_failed`, recorded as an unconfirmed spend, **never retried** with another challenge or protocol in the same call |
| Dual-protocol 402 | A 402 carrying `PAYMENT-REQUIRED` (x402) and `WWW-Authenticate: Payment` lists both; `protocol: auto` pays x402 first (any payable x402 option, in the merchant's order, as today), then MPP, never both; `protocol: x402` / `mpp` restrict to one |
| Sessions, grants, mandates | A budget session or spend grant for the merchant host covers MPP charges to it like x402 payments. An x402 intent mandate covers MPP charges to its merchants unless it names `protocols` (default both); `protocols: ["x402"]` keeps it to x402 |
| Policy file | New condition `protocol: x402 | mpp` on `action: x402` rules (fail closed on an x402-type action that does not state it); x402 payments carry `protocol: x402` |
| Approvals | Bound to protocol, method, intent, URL, recipient, asset, amount and network. An approval for an x402 option never pays an MPP challenge and the reverse. Not bound to the challenge id: the merchant issues a fresh challenge for the retry that carries the approval, and the fresh one must repeat the approved amount, recipient, asset and network |
| Signers | local, smart, Privy and Turnkey sign (`capabilities.mpp`); `safe-allowance` and `safe-propose` refuse, as for x402 |

## What is refused (fail closed)

Every row ends in `blocked` with a reason, nothing signed; `x402_quote` shows the same reason on the row.

- `LEEWAY_MPP` off or unset; `intent` `session` (payment channel: the deposit leaves the wallet before any service, like x402
  `batch-settlement`) or `subscription` or anything but `charge`; method other than `usdc` / `evm` (`tempo`: not a Leeway chain yet;
  `stripe`: no Stripe or Link credential on the agent side).
- Any field Leeway does not know: in `request`, in `methodDetails` (`usdc`: anything but `type` and `evm`; `evm`: anything but
  `chainId`, `permit2Address`, `credentialTypes`, `decimals`, `splits`), in `methodDetails.evm`. This is where `keyAuthorization`,
  `authorizedSigner`, `feePayer` and every other delegation would appear: none is ever signed, and the credential builder has no such field.
- `usdc`: `methodDetails.type` not `"evm"`, two profile objects, `decimals` not 6 (required by the draft), `credentialTypes` with
  anything but `authorization`. `evm`: `splits`, `credentialTypes` without `authorization`, `decimals` present and not 6, a malformed
  `permit2Address`. `chainId` not an integer or not a pinned USDC network; `currency` not Circle's native USDC on that chain; mainnets
  outside `LEEWAY_EXECUTION_CHAINS`.
- `amount` not a positive integer string without leading zeros; `recipient` not a valid EIP-55 address, the USDC contract itself,
  or an address that is never a payee, as for x402 (since 1.11; the set since 1.12): every low address `0x0` to `0xffff` (the zero
  address, precompiles and chain system addresses), `0x…dEaD`, the exact vanity burn `0xdead000000000000000042069420694206942069`,
  Permit2, the x402 upto proxy, Circle's GatewayWallet, every pinned stablecoin contract and every public executor contract, on every chain
  ([the list](POLICY.md#pay-tos-that-are-never-paid)).
- `expires` absent (stricter than the spec's SHOULD), malformed, past or within 10 s; `expires` further than 300 s ahead is paid with
  `validBefore = now + 300` and a note (Leeway never widens its window).
- `id` or `realm` missing or empty, `method` not lowercase ASCII, duplicate auth-params, `header` present and not `Payment-Authorization`,
  `request` or `opaque` above 16 KB, `request` not base64url-nopad / not a JSON object / not JCS-canonical (the nonce would be
  ambiguous), `opaque` not a flat string-to-string map, more than 8 challenges (all refused), `digest` not the RFC 9530 `sha-256` of the
  empty body `x402_pay` sends.
- A challenge whose nonce is already used on chain (already settled), a payer balance below the price, a static call that reverts.
- With on-chain limits (`LEEWAY_ONCHAIN_LIMITS=spend-permissions`) an MPP charge is not funded by the on-chain permission in the preview:
  it goes to the owner like any uncovered spend.

## Limits

- Preview: tested offline against a mock merchant that follows the drafts (`server/test/mpp.js`) and end to end against a local,
  test-only reference MPP server (`server/test/mpp-e2e/`, [E2E-MPP.md](E2E-MPP.md) section 1), not yet against a live `mppx` merchant.
  The live run on a testnet (`docs/E2E-MPP.md`, like `E2E-0.8.md`) is the bar before this leaves preview.
- Receipts are unsigned and optional and carry no amount in the core draft. Leeway proves settlement by its own `authorizationState`
  read; a merchant that submits late shows as `unconfirmed` until it does. The spend is recorded at signing time whatever happens later
  (threat model L5 extension).
- The `realm` is merchant-chosen text: it is not a policy key (budget sessions, grants, mandates and the policy file match the URL host),
  and it reaches the ledger only sanitised, in the memo.
- **`mppx` merchants set no `expires` by default** (the SDK's `charge()` takes an optional one). Leeway requires `expires` and refuses
  such challenges in the preview, with a reason that says so; a merchant must set an expiry (at most a few minutes) to be paid by Leeway.
  This is the first live incompatibility to expect, and it is deliberate until the owner decides otherwise.
- No Tempo-native method, no `permit2` / `transaction` / `hash` credential, no Stripe card rail, no sessions, no `digest` for request
  bodies (x402_pay sends GET).
- A merchant that withholds settlement keeps the first authorization until it expires (≤ 300 s); Leeway charges that one signing and
  refuses to sign the same challenge again while it is valid. Budget consumed by such a merchant is bounded by one charge per challenge
  per 300 s, not by the number of retries.
- `x402_quote` prices an MPP challenge whose chain is pinned but not in `LEEWAY_EXECUTION_CHAINS` (as it does for x402); `x402_pay` then
  refuses to sign on that chain.

## What the drafts leave unspecified or inconsistent (as read on 2026-12-05)

- The `evm` draft's nonce text (`abi.encodePacked(id, realm)`) and the `mppx` reference implementation (`JSON.stringify([id, realm])`,
  commit `b224b234eb`) disagree; a client following the draft text is rejected by every `mppx` merchant. Leeway follows `mppx` (above).
  The `evm` draft also leaves `credentialTypes` optional while `mppx` reads an absent list as "Permit2 only"; Leeway requires it.

- The `usdc` draft has no nonce test vectors. Its A.1 example nonce is reproduced from the example's **JSON** request; the example's
  base64url **wire** request decodes to a recipient one hex character short of the JSON (`…e4634496Fe…` vs `…e46364496Fe…`), so the
  wire example is not self-consistent. `test/mpp.js` records both facts.
- The core draft says `request` MUST be JCS but does not say what a verifier does with a non-canonical wire value; the `usdc` nonce
  hashes "the exact JCS-canonicalized request JSON", so Leeway refuses a non-canonical `request` instead of guessing.
- The `usdc` draft requires `decimals: 6` while the `evm` draft makes `decimals` optional; the `evm` draft lists `permit2Address` as
  required but omits it from its examples. Leeway requires `decimals` for `usdc`, accepts its absence for `evm`, and ignores
  `permit2Address` (validated as an address) because no Permit2 credential is signed.
- No clock-skew tolerance for `expires`, no overpayment rule, no error code for an amount mismatch on a `transaction` credential.
- A dual-protocol 402 (`mppx` serving x402 and MPP on one route) is a vendor behaviour; the drafts do not say how a merchant must
  deduplicate one purchase paid through either protocol. Leeway pays one protocol per call and never retries with the other.
- The intents registry is empty: `charge`, `session` and `subscription` are the examples the drafts use.

## Owner decisions still open (defaults in force)

| Question (design §7) | Default in this preview |
|---|---|
| Q1 tool names | `x402_quote` / `x402_pay` kept; `protocol` field in results; rename to neutral names is a 1.0 decision |
| Q2 preference order | x402 first (any payable x402 option, in the merchant's order), then MPP; never both in one call |
| Q3 mandates and sessions | An existing x402 mandate, budget session or grant for a host also covers MPP charges to it, bounded identically; `protocols` on a mandate can restrict |
| Q4 Tempo | No Tempo chain in this stage |
| Q5 sessions | MPP `session` refused outright |
| Q6 Stripe | No card rail |
| Q7 flag | `LEEWAY_MPP=off|preview`, env-only, `config.env` can only turn it off |

Also to decide: whether an approval should bind the challenge id (the design said yes; this preview binds the economic content
instead, because a merchant issues a fresh id for the retry that carries the approval), and whether the on-chain permission
(0.8) should fund MPP charges like x402 `exact`.

## Threat model

Rows S32 to S38 and the L5 extension in [THREAT_MODEL.md](THREAT_MODEL.md) (the design's S6-mpp, S23 to S32 renumbered: the ids
S23 to S27 were already taken).

## Tests

`npm run test:mpp` (`server/test/mpp.js`, in `npm test`): the core draft's three HMAC id vectors and the usdc A.1 nonce; the parser;
a usdc and an evm charge verified by the mock merchant (echo, id binding, nonce, amount, recipient, source, signature, header field,
opaque, digest); every refusal above; replay (Leeway side before signing, merchant side after); wrong realm; a second 402 after
payment; a redirect; no receipt; a reverting static call; dual-protocol 402 with every `protocol` value; counterparty budgets,
budget sessions, spend grants, intent mandates with and without `protocols`, approvals (summary, single use, x402 approval never
pays MPP), the policy file's `protocol` condition; Safe signers refused; the flag (tools/list byte-identical off, `protocol` argument
on, quote unpriced, pay never signs), `config.env` tighten-only, an invalid flag value refused at start.

`npm run test:mpp-e2e` (`server/test/mpp-e2e/run.mjs`, in `npm test`): the real MCP server over stdio against a test-only reference
MPP server and a local chain, scenario by scenario ([E2E-MPP.md](E2E-MPP.md)); `npm run test:mpp-e2e-anvil` runs the same scenarios
on an anvil fork of Base Sepolia, where the deployed Circle USDC contract executes each authorization.
