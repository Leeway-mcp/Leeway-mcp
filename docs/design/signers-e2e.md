# Pluggable signers: provider API re-check and the E2E harness

Status: design and implementation notes for the 1.0 follow-up "signers out of preview" ([ROADMAP](../ROADMAP.md)). The signers stay a preview until the owner has run the live mode of the harness described here against Privy, Turnkey, Safe and (for the `cdp` signer, new in 1.1.0) the Coinbase Developer Platform on testnets and committed the evidence ([E2E-SIGNERS.md](../E2E-SIGNERS.md)).

## 1. Provider API re-check (2026-12-06)

The signer code was written against the providers' documentation read on 2026-12-04. On 2026-12-06 every endpoint Leeway uses was read again from the public documentation. Versions and dates are given per provider; none of the three documentation sites shows a "last updated" date or API version on the pages read, so the date of reading is the reference. Nothing live was called.

### 1.1 Privy server wallets

Read: `docs.privy.io/api-reference/wallets/ethereum/eth-sign-transaction`, `…/eth-send-transaction`, `…/eth-signtypeddata-v4`, `…/wallets/get`, `docs.privy.io/controls/authorization-keys/using-owners/sign/direct-implementation`, `docs.privy.io/api-reference/introduction`, `docs.privy.io/recipes/dashboard/optimizing` (rate limits), `docs.privy.io/basics/troubleshooting/error-handling/api-errors`, the wallet guides under `docs.privy.io/wallets/using-wallets/ethereum/`. OpenAPI `info.version` on the wallet page: `0.0.1`. SDK reference point: `@privy-io/node` 0.42.0 (Leeway uses no SDK).

| What Leeway sends or reads | Documentation on 2026-12-06 | Drift |
|---|---|---|
| `POST /v1/wallets/{id}/rpc`, `Authorization: Basic app_id:app_secret`, `privy-app-id` | unchanged; both headers required by Privy's middleware | none |
| `privy-request-expiry` in Unix **milliseconds**, one minute ahead | "a Unix timestamp in milliseconds"; no maximum window stated | none |
| `privy-idempotency-key`, a fresh UUID per request | not in the header list of the reference pages, but part of the authorization-signature payload (optional) and of the idempotency warning: "On 4xx or 5xx, Privy caches the response and replays it for the same key", policy violations excepted | none; a fresh key per request is the right choice (a retry is a new request) |
| `privy-authorization-signature`: ECDSA P-256 / SHA-256, base64 DER, over RFC 8785 JSON of `{version: 1, method, url, body, headers}` with the `privy-*` headers only; key `wallet-auth:<base64 PKCS#8>` | unchanged ("Currently, 1 is the only version"; GET requests are not signed; the URL carries no trailing slash); several signatures are comma separated | none (Leeway holds one key) |
| `eth_signTransaction` with `params.transaction {from, to, data, value, chain_id, nonce, gas_limit, type 2 or 0, fees}` as hex strings | fields unchanged; `type` is `0 \| 1 \| 2 \| 4`, values accept string or number; **type 4 (EIP-7702) with `authorization_list`** exists | Leeway never asks for type 4 and `verifySignedTransaction` refuses an authorization list (0.9.1). Noted in `privy.js` |
| response `{method, data: {signed_transaction, encoding}}` | `encoding` is `rlp` only | none |
| `eth_sendTransaction` with `caip2`, `chain_type: "ethereum"`, `params.transaction {to, data, value, chain_id}` | `caip2` **required**, `chain_type` optional (`ethereum` the only value); new optional `sponsor`, `sponsor_options`, `reference_id`, `address` | none (Leeway sends both; never sponsors) |
| response `data.hash` | `hash` required but `""` for paymaster-sponsored transactions until confirmation; `caip2`, `transaction_id`, `transaction_request`, `reference_id`, `user_operation_hash` (sponsored only) | none; an empty hash is an unknown outcome (`maybe`), as before |
| `eth_signTypedData_v4` with `params.typed_data {domain, types, message, primary_type}` | unchanged; optional `signature_options {type: ecdsa \| erc1271}` and `caip2` for it | none (the reference's REST "Parameters" prose disagrees with its own example; the example and the guide agree with Leeway) |
| `GET /v1/wallets/{id}`: `address`, `chain_type` | response also carries `owner_id`, `policy_ids`, `authorization_threshold`, `additional_signers`, `public_key`, `created_at` | **used now**: the doctor `signer check` reads them without signing (section 3) |
| errors | no JSON envelope documented; snake_case codes such as `policy_violation`, `insufficient_funds`, `transaction_broadcast_failure`, `request_expired`, `zero_correct_authorization_signatures`, `insufficient_app_secret_permissions` (403) | **changed**: `providerErrorText` surfaces `code` next to the message |
| rate limits | "applied per endpoint", `429 Too Many Requests`, no numbers, **no `Retry-After` or `X-RateLimit-*` headers**; exponential backoff with jitter recommended | **changed**: a 429 is `kind: rate_limited`, `not_sent` (nothing signed), with a retry hint; no automatic retry inside a spend (the gate decides again on the next call) |

Documentation issues noted, not drift: the Rust sample on the direct-implementation page strips a `wallet-api:` prefix while every other sample uses `wallet-auth:`; the typed-data example declares `chainId` as `uint160` in `EIP712Domain` where the guide uses `uint256` (Leeway derives the domain types from the domain with viem, as the SDKs do).

### 1.2 Turnkey

Read: `docs.turnkey.com/api-reference/activities/sign-transaction`, `…/sign-raw-payload`, `…/overview`, `docs.turnkey.com/api-reference/queries/get-activity`, `…/who-am-i`, `docs.turnkey.com/developer-reference/api-overview/stamps`, `…/intro`, `docs.turnkey.com/reference/rate-limits`, `docs.turnkey.com/api-reference/overview/raw-payload-signing`, `…/errors`, `docs.turnkey.com/concepts/policies/language`. SDK reference point: `@turnkey/sdk-server` 8.11.0, `@turnkey/api-key-stamper` 0.6.20, `@turnkey/viem` 0.14.52 (Leeway uses no SDK).

| What Leeway sends or reads | Documentation on 2026-12-06 | Drift |
|---|---|---|
| `POST /public/v1/submit/sign_transaction`, `ACTIVITY_TYPE_SIGN_TRANSACTION_V2`, `parameters {signWith, unsignedTransaction (hex, no 0x), type: TRANSACTION_TYPE_ETHEREUM}`, `timestampMs` as a string | unchanged; no V3 listed; `timestampMs` must be at most 1 hour in the past and 5 minutes in the future; the page does not say whether `unsignedTransaction` and `signedTransaction` carry `0x` | none (Leeway sends without `0x` as `@turnkey/viem` does and reads both) |
| `POST /public/v1/submit/sign_raw_payload`, `ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2`, `PAYLOAD_ENCODING_EIP712`, `HASH_FUNCTION_NO_OP` | unchanged; encodings now `HEXADECIMAL \| TEXT_UTF8 \| EIP712 \| EIP7702_AUTHORIZATION`; result `{r, s, v}` strings, `v` "recovery ID for ECDSA signatures" | none (EIP-7702 authorizations are never requested) |
| `POST /public/v1/query/get_activity {organizationId, activityId}`, polled on `CREATED` / `PENDING` | statuses: `CREATED`, `PENDING`, `COMPLETED`, `FAILED`, `CONSENSUS_NEEDED`, **`REJECTED`**, **`AUTHENTICATORS_NEEDED`** | **fixed**: `REJECTED` is `not_sent` with its own message (an approver rejected it); `AUTHENTICATORS_NEEDED` is an unknown outcome (`maybe`) like `CONSENSUS_NEEDED`, since a human in Turnkey can still complete the activity. Before, both fell into the generic `not_sent` branch, which would have released the limits for an activity that could still be signed |
| result at `activity.result.signTransactionResult` / `signRawPayloadResult` | the 200 example of both pages nests a second copy: `activity.result.activity.result.…` | **fixed**: both nestings are read (`resultOf`) |
| `X-Stamp`: base64url of `{publicKey, scheme: SIGNATURE_SCHEME_TK_API_P256, signature}`, hex DER over the exact body | unchanged (the hash is not named on the page for API keys; `@turnkey/api-key-stamper` uses SHA-256); other schemes exist (secp256k1, ed25519) | none |
| `POST /public/v1/query/whoami {organizationId}` → `{organizationId, organizationName, userId, username}` | documented, read-only | **used now** by the doctor `signer check` |
| errors | gRPC-style: `code`, `message` ("Turnkey error 3: …"), `details[].turnkeyErrorCode` (`RATE_LIMIT_EXCEEDED`, `SIGNING_QUOTA_EXCEEDED`, `SIGNATURE_INVALID`, `REQUEST_INVALID`, `UNAUTHENTICATED`, `API_KEY_EXPIRED`, …); HTTP 400/401/403/404/429/500 | **changed**: `turnkeyErrorCode` surfaces in the reason |
| rate limits | 1 request/s (Free, Pay-as-you-go), 3 (Pro), up to 60 (Enterprise); 10/s per sub-organization; HTTP 429 **without `Retry-After`**; a 429 that says signing is disabled is the monthly quota | **changed**: 429 is `rate_limited`. Note for owners on the free plan: the 1 s polling of `get_activity` plus the submit fit the limit for one spend at a time; parallel spends can hit it (then `not_sent`, retry) |
| policy language in SIGNERS.md | `eth.tx.{to, value, data, chain_id, nonce, gas, type ('LEGACY', 'TYPE_1'…'TYPE_4'), contract_call_args, …}`, `eth.eip_712.{primary_type, domain.*, typed_message}`; `eth.eip_712.message` is legacy, "likely to be deprecated" | docs: the examples pin `domain.chain_id`, `domain.verifying_contract` and `primary_type`, which stay |

### 1.3 Safe: Transaction Service and AllowanceModule

Read: `docs.safe.global/core-api/how-to-use-api-keys`, `…/api-authentication` (rate limits), `…/transaction-service-overview`, `…/transaction-service-reference/mainnet`, `…/safe-queue-service-overview`, `…/safe-queue-service-migration`, `github.com/safe-global/safe-modules-deployments` (`allowance-module/v0.1.0`, `v0.1.1` JSON), `safe-global/safe-modules` `AllowanceModule.sol` (main), `help.safe.global/en/articles/235770-proposers`. SDK reference point: `@safe-global/api-kit` 5.0.4, `@safe-global/protocol-kit` 8.0.13.

| What Leeway sends or reads | Documentation on 2026-12-06 | Drift |
|---|---|---|
| `POST https://api.safe.global/tx-service/<short>/api/v2/safes/{safe}/multisig-transactions/` with the SafeTx fields, `contractTransactionHash`, `sender`, `signature`, `origin`; `Authorization: Bearer <API key>` | the fields match exactly; the hosted base URL pattern is confirmed (`tx-service/sep/api/v2/…` in the migration guide). **The v2 write endpoints (proposals, confirmations, delegates, messages, deletions) are superseded by the Safe Queue Service** at `https://api.safe.global/queue`; both services run side by side and each copies the other's writes; **no sunset date** is given | **noted, not changed**: proposals keep going to the Transaction Service, where they are read by Safe{Wallet} as before. The Queue Service's proposal body differs (`chainId`, `safe`, `signatures[]`, `originName`, `originUrl`, `notes`, the service computes `safeTxHash`; `201` returns the full transaction; `409` for a duplicate; `422 {detail: [{loc, msg, type}]}`; `nonce__gte` and most filters ignored). A `LEEWAY_SAFE_QUEUE_SERVICE` write path is the follow-up once a sunset is announced or the owner's live run shows the copy lagging |
| `GET …/v2/multisig-transactions/{safeTxHash}/`, `GET …/v2/safes/{safe}/multisig-transactions/?executed=false&nonce__gte=` and `?executed=true&nonce=` | Transaction Service list filters `executed`, `nonce`, `nonce__gte`, `ordering` stay; v2 responses carry `nonce`, `value`, `safeTxGas`, … as strings, `isExecuted`, `isSuccessful`, `transactionHash`, `executionDate`, `confirmationsRequired`, `proposedByDelegate`, `trusted` | none |
| `GET …/v1/safes/{safe}/` (owners, threshold, nonce, version, modules, guard) and `GET …/v2/delegates/?safe=&delegate=` | `/v1/safes/{address}/` is where the threshold lives (the migration guide says so); `/v2/delegates/` maps to the Queue Service's `/v1/delegates` | **used now** by the doctor `signer check`; the delegate query parameters follow `@safe-global/api-kit` 5.0.4 `getSafeDelegates` (not re-confirmed in the docs text: a failed read is a warning, never a refusal) |
| API key | a JWT from `developer.safe.global` with a **configurable expiry**, revocable; 401 for a missing or invalid key; exploration without a key is allowed with much lower limits | docs: the doctor check names an expired key; `LEEWAY_SAFE_API_KEY` stays required for the hosted service (as `api-kit` does) |
| rate limits | one API unit per request, a 30-day quota per account (Builder 50,000, Growth 1,000,000, Scale 3,000,000 in the sample messages), a per-second limit (5/s on Builder in the sample), headers `X-RateLimit-Limit`, `-Remaining`, `-Reset` (seconds), `-Plan`, `-Warning`; **429 body `{"error_msg": "…"}`**; rejected requests still count | **changed**: `error_msg` is read; 429 is `rate_limited` |
| errors | Transaction Service `{detail: "…"}` or `{nonFieldErrors: […]}` (the latter from the service's own behaviour, not in the pages read); Queue Service `{detail: [{loc, msg, type}]}` or `{detail: "…"}` | **changed**: both shapes are read |
| AllowanceModule deployments pinned in `config.js` | v0.1.0 `0xCFbFaC74C26F8647cBDb8c5caf80BB5b32E43134` on chains 1, 56, 100, 8453, 11155111 (and 4, 5, 42, 246, 42220, 73799, 80094, 534352); `0x1Fb403834C911eB98d56E74F5182b0d64C3b3b4D` on 137 and 43114. v0.1.1 `0xAA46724893dedD72658219405185Fb0Fc91e091C` on 10, 137, 8453, 42161, 4663 (Robinhood Chain) and about 55 more chain ids; not on 1, 56, 43114, 11155111, 84532 | none: every pinned address and chain matches. Base Sepolia (84532) still has no deployment |
| `executeAllowanceTransfer(safe, token, to, uint96 amount, paymentToken, uint96 payment, delegate, bytes signature)`, empty signature = `msg.sender`, `getTokenAllowance` → `[amount, spent, resetTimeMin, lastResetMin, nonce]` | confirmed on `main` (`NAME = "Allowance Module"`, `VERSION = "1.0.0"` in the contract, while the deployments are tagged 0.1.0 and 0.1.1; a non-empty signature must be 65 bytes; a payment goes to `tx.origin`) | none |
| proposers | a proposer "can prepare and suggest transactions without having the ability to sign them"; the permissions table also lets a proposer **execute a fully signed transaction** and delete its own proposals; owners add proposers under Settings, Setup, Proposers; proposer data is off-chain | **docs fixed**: SIGNERS.md said a proposer "cannot sign or execute". Execution still needs the owners' signatures, so the spend model (counted on `ExecutionSuccess`) is unchanged; the threat model note stays: a proposer key cannot move funds |

### 1.4 Coinbase Developer Platform Server Wallet v2

Added after the re-check, for the `cdp` signer (preview, new in 1.1.0). Read on 2026-12-06, nothing live called, no CDP account used. Sources: the CDP OpenAPI spec (`openapi.yaml` at github.com/coinbase/cdp-sdk, `main`, `info.version` 2.0.0, server `https://api.cdp.coinbase.com/platform`); docs.cdp.coinbase.com pages `api-reference/v2/rest-api/evm-accounts/sign-transaction` and `…/send-transaction` (their `.md` versions carry the same spec), `api-reference/v2/authentication`, `api-reference/v2/idempotency`, `api-reference/v2/errors`, `api-reference/v2/rate-limits`, `server-wallets/v2/using-the-wallet-api/policies/overview`, `wallets/security-and-policies/policy-engine/simulate-policies`. SDK reference point: `@coinbase/cdp-sdk` 1.64.0 (`auth/utils/jwt.js`, `auth/utils/http.js`, `auth/utils/hash.js`, `utils/sortKeys.js`, `actions/evm/sendTransaction.js`, `accounts/evm/toEvmServerAccount.js`); Leeway uses no SDK.

| What Leeway sends or reads | Documentation on 2026-12-06 | In the code |
|---|---|---|
| `GET /v2/evm/accounts/{address}`, `GET /v2/evm/accounts/by-name/{name}` | `EvmAccount {address (checksummed), name, policies, createdAt, updatedAt}`; `policies` lists the project-level and the account-level policy ids; 404 `not_found` | read once; the address must equal `LEEWAY_CDP_ACCOUNT` when that is an address |
| `POST /v2/evm/accounts/{address}/sign/transaction {transaction}` → `{signedTransaction}` | "must be an EIP-1559 dynamic fee transaction"; "the API will not validate the transaction"; 400 `malformed_transaction`, 401 `unauthorized` ("Wallet authentication error."), 402, 403 `forbidden`, 404, 409, 422, 500, 502, 503 | the default mode; the signed bytes are compared with the request (`verifySignedTransaction`) |
| `POST /v2/evm/accounts/{address}/send/transaction {network, transaction}` → `{transactionHash}` | `network` enum: base, base-sepolia, ethereum, ethereum-sepolia, avalanche, polygon, optimism, arbitrum, arbitrum-sepolia, world, world-sepolia; `chainId` ignored; nonce, fees and gas optional (CDP fills them) | `LEEWAY_CDP_BROADCAST=cdp`; the minimal transaction serialized as the SDK does |
| `POST /v2/evm/accounts/{address}/sign/typed-data` `EIP712Message {domain, types, primaryType, message}` → `{signature}` | as written; `EIP712Domain` in `types` (the SDK adds it from the domain) | x402 payer; the signature must recover to the account |
| `GET /v2/policy-engine/policies/{policyId}` | `Policy {id, description, scope (project \| account), status (active \| paused), pausedAt, resumeAt, rules}` | doctor only |
| `Authorization: Bearer <JWT>` | API key secret: Ed25519 (base64, 64 bytes; recommended) or EC (PEM); header `alg`, `kid`, `typ`, `nonce`; claims `sub`, `iss: "cdp"`, `uris`, `nbf`, `exp` (+120 s); see the open points | built with `node:crypto` as the SDK builds it |
| `X-Wallet-Auth: <JWT>` | required on POST, PUT and DELETE under `/v2/evm/accounts` (SDK `requiresWalletAuth`); ES256 with the wallet secret (base64 DER PKCS#8); `uris`, `reqHash` (hex SHA-256 of the key-sorted JSON body), `iat`, `nbf`, `jti`; valid 1 minute | as written |
| `X-Idempotency-Key` | header schema: string, 1 to 128 characters; idempotency guide: "must be a valid UUID v4 string. Any other format will be rejected"; kept 24 hours; same key and body: the first answer; another body: `idempotency_error` (422); concurrent: `already_exists` (409) | a UUID v4 derived from Leeway's idempotency key (section 2.5), or a fresh one |
| errors | `{errorType, errorMessage, correlationId?, errorLink?}`; 500: "Treat the operation's status as unknown, since it may have succeeded"; 408 `timed_out` | `providerErrorText` reads them; outcome table in SIGNERS.md |
| rate limits | 429 `rate_limit_exceeded`, "Rate limit exceeded. Please try again later."; 500 requests per 10 s per project and operation for EVM accounts and signing; no `Retry-After` documented | `rate_limited`, not sent |
| policies | operations `signEvmTransaction`, `sendEvmTransaction`, `signEvmTypedData`, …; criteria for `signEvmTransaction`: `ethValue`, `evmAddress`, `evmData`, `netUSDChange` (no network); `sendEvmTransaction` adds `evmNetwork`; reject beats accept within a policy, a matching project rule takes precedence, no matching rule: rejected if either policy has rules for the operation, accepted if neither does; a paused policy is skipped | doctor reports them; unmapped chains refused locally |
| EIP-7702 | a separate `POST /v2/evm/accounts/{address}/eip7702/delegation`; sign and send take EIP-1559 only | never called; a type-4 signed transaction is refused |

Open points (marked in `cdp.js`, SIGNERS.md and here; the owner's live run settles them):

- **The HTTP status of a policy rejection.** `policy_violation` is in the `ErrorType` enum ("The rejected request is final"), but no endpoint lists it, and the simulate endpoint never returns it. Leeway reads `errorType: policy_violation` as a refusal whatever the status, except a 5xx from `send/transaction`, which stays an unknown outcome (red team AC-C2); the mock answers 403.
- **429 on the signing endpoints.** Documented on the errors and rate-limits pages, absent from the endpoints' response lists.
- **The bearer JWT claims.** The authentication page's manual samples (Ruby, PHP, C++, C#) set `uri` (a string) and `aud: ["cdp_service"]`; the SDK sets `uris` (an array) and no `aud`. Leeway follows the SDK 1.64.0. Some non-SDK samples for the wallet token use HMAC; the SDK uses ES256 with a PKCS#8 key, as Leeway does.
- **Whether CDP keeps error answers under an idempotency key.** The guide only promises the first answer for a retried request; the mock keeps successful answers only.
- **A 5xx from `sign/transaction`.** Read as not sent: CDP does not broadcast on that endpoint and returns the signature only in its answer.

### 1.5 Summary of code changes

- `signers/common.js`: `providerErrorText` (Privy `code`, Turnkey `turnkeyErrorCode`, Safe `detail` arrays and `error_msg`), HTTP 429 → `kind: rate_limited`, `not_sent`, with a backoff hint.
- `signers/turnkey.js`: `ACTIVITY_STATUS_REJECTED` (not sent, named), `ACTIVITY_STATUS_AUTHENTICATORS_NEEDED` (unknown outcome, counted), both result nestings, `probe()` with `whoami`.
- `signers/privy.js`: one cached wallet read; `probe()` from the wallet's `owner_id`, `policy_ids`, `authorization_threshold`, `additional_signers`.
- `signers/safe.js`, `safe-allowance.js`, `safe-propose.js`: `safeInfo`, `isDelegate`; `probe()` from chain reads and the service (lag between the service's nonce and the chain's is a warning).
- `signers/index.js`: `providerTimeoutMs` dep (the harness injects short timeouts).
- `console.js`: `doctor` prints the probe as `signer check` rows; never with `--health` (I2-1 stays fixed: a health check contacts no provider).
- Tests: `test/signers-10.js` (28 checks), `test/signers-e2e/run.mjs` (89 replay checks over 20 cassettes).
- Later, in 1.1.0: `signers/cdp.js` (section 1.4), `test/signers-cdp.js` (52 checks), 13 cdp scenarios in the harness (132 replay checks over 30 cassettes in all).

## 2. The E2E harness (`server/test/signers-e2e/`)

### 2.1 Idea

One scenario = the real gate (`execute.js`: simulation, strict contract calls, policy, reservation, ledger, radar) with the real signer code, where only two things are recorded or replayed: the provider HTTP (`fetch`) and the chain JSON-RPC (`rpc`). A **cassette** (`fixtures/<scenario>.json`) holds every exchange of one scenario: request method, URL, header **names** (never values), body and its stable **shape**; response status and body; and every RPC call with its params and result. Registered secrets are redacted from everything written.

Three modes:

| Mode | Command | Providers | Chain | Writes |
|---|---|---|---|---|
| replay (default, in `npm test`) | `node test/signers-e2e/run.mjs` | the cassette: the Nth request to a (method, path) gets the Nth recorded answer; the live request's shape must equal the recorded one | recorded results by (chain, method, params); the mock chain behind them | nothing |
| record from mocks | `--record=mock` | `test/fixtures/signer-mocks.mjs`, which check authentication and shape as the providers document them | the mock chain (`eth_simulateV1`, Safe, module, nonces) | `fixtures/*.json` |
| record live | `--record` | the real APIs with the owner's testnet accounts (`LEEWAY_E2E_*`) | the public testnet RPC (or `LEEWAY_E2E_RPC_URL`) | `fixtures/live/*.json` and `evidence/*.json` |

A live cassette, once present, is preferred by the replay, so CI then replays what the provider really answered. The fault scenarios do not record anything: they replay a base cassette with a fault injected at the transport (a request that never answers, a tampered answer), so after the live run they run against real answers too.

### 2.2 Scenarios

| Scenario | Base | What it proves |
|---|---|---|
| `privy-happy`, `privy-send-happy`, `privy-typed-data` | live | `eth_signTransaction` checked and broadcast by Leeway; `eth_sendTransaction` by Privy; `eth_signTypedData_v4` recovers to the wallet |
| `privy-rejected`, `privy-ratelimited` | mock | HTTP 400 `policy_violation` and HTTP 429: `not_sent`, reservation released, the code named |
| `privy-timeout`, `privy-send-timeout` | replay of the happy cassettes | no answer to `eth_signTransaction` is `not_sent`; no answer to `eth_sendTransaction` is an unknown outcome and stays counted |
| `privy-mismatch` | replay of `privy-happy` | a tampered `signed_transaction` is refused before any broadcast |
| `privy-nonce-race` | mock (chain with nonce tracking) | two parallel spends read nonce N; the node accepts one, the other is `not_sent` ("nonce too low") and released; one spend counted |
| `turnkey-happy`, `turnkey-typed-data` | live | `sign_transaction` and `sign_raw_payload` (EIP-712) |
| `turnkey-nested`, `turnkey-rejected`, `turnkey-failed`, `turnkey-invalid`, `turnkey-authenticators` | mock | the nested result; `REJECTED` and `FAILED` are `not_sent`; the gRPC envelope's code surfaces; `AUTHENTICATORS_NEEDED` is unknown and counted |
| `turnkey-timeout`, `turnkey-mismatch` | replay of `turnkey-happy` | no answer to the submit is unknown (the activity may exist); a tampered `signedTransaction` is refused |
| `safe-allowance-happy` | live | a native transfer from the Safe through `executeAllowanceTransfer`, the Safe measured, the delegate signs |
| `safe-allowance-over` | mock | above the remaining allowance: refused before anything is signed |
| `safe-propose-happy` | live | a proposal to the Transaction Service: `safe_proposed` in the ledger, not a spend |
| `safe-propose-rejected`, `safe-propose-expired-key` | mock | 422 (the proposer is not a delegate) and 401 (expired JWT): nothing recorded |
| `safe-propose-timeout` | replay of `safe-propose-happy` | no answer to the POST: `not_sent`, the slot released, nothing recorded |
| `safe-propose-nonce-race` | mock | three parallel proposals take three distinct nonces (slot and nonce reserved under the ledger lock) |
| `safe-propose-lag` | mock | the service lags behind the chain: an executed proposal is settled from the Safe's `ExecutionSuccess` in the logs (never "replaced"); with unreadable logs it stays open; "replaced" needs readable logs showing nothing and the grace time |
| `cdp-happy`, `cdp-send-happy`, `cdp-typed-data` | live (cassettes synthetic until then) | `sign/transaction` checked and broadcast by Leeway; `send/transaction` by CDP; `sign/typed-data` recovers to the account |
| `cdp-idempotent` | live (synthetic until then) | the same Leeway idempotency key twice: one CDP request; with Leeway's record lost, the same `X-Idempotency-Key` again and CDP's first transaction hash (nothing sent twice); another key: another CDP key |
| `cdp-policy-refused`, `cdp-ratelimited`, `cdp-sign-5xx` | mock | `policy_violation` (403 in the mock), 429 and a 500 on `sign/transaction`: not sent, released, the code named |
| `cdp-send-5xx` | mock | a 500 on `send/transaction`: unknown outcome, counted |
| `cdp-wrong-network` | mock | `polygon-amoy`: refused locally, no signing request |
| `cdp-eip7702` | mock | CDP returns a type-4 transaction with an authorization list: refused before broadcast |
| `cdp-timeout`, `cdp-send-timeout`, `cdp-mismatch` | replay of the happy cassettes | no answer to `sign/transaction` is not sent; no answer to `send/transaction` is unknown and counted; a tampered `signedTransaction` is refused |

Every replayed scenario adds two checks: every live request had the recorded shape, and no request went without a recorded answer (`reconcile`'s reads of earlier scenarios' proposals excepted: they are not in a cassette recorded with another ledger, and a failed read leaves a proposal open, never settled).

### 2.3 Evidence

The live mode writes `evidence/<date>-<scenario>.json`: version and commit, provider and API host, chain, every provider exchange (method, path, status, duration), the RPC call count, the results (account, transaction hash and explorer link, or the Safe transaction hash and queue link), and the SHA-256 of the cassette. The CHANGELOG cites these files when the signers leave preview; `evidence/README.md` says what they are. The mock cassettes prove shapes against the documented APIs, not a live run, and the evidence folder stays empty until the owner records.

### 2.4 Limits

- Replay runs one process with one ledger for every scenario (deltas are asserted; the daily limit is set high enough for every counted outcome).
- Prices and the risk feeds are stubbed in every mode (fixed prices in replay, the real price APIs live); the harness is about the signer path, not the risk data.
- A replayed block time predates the replayed proposal, so a replayed `safe-propose-lag` dates the executed spend by the record time (the recording asserts the block time).
- The live run refuses mainnets and needs an explicit recipient; the amounts default to 0.001 USDC and 0.0001 ETH.
- Not covered live: faults (injected), the nonce races and the service lag (orchestrated on the mock chain). They replay against the live cassettes' real answers.

### 2.5 The CDP idempotency key

CDP takes `X-Idempotency-Key` (a UUID v4, kept 24 hours) and answers a repeated key with its first answer. Under a Leeway `idempotency_key`, `cdp.js` derives the CDP key as a UUID v4 from SHA-256 of `leeway-cdp-idempotency/v1`, the Leeway scope, the tool, the Leeway key, the request's position within the call (an ERC-20 swap signs an approve, then the swap) and the request line; the key reaches the signer through `idempotency-context.js` (an `AsyncLocalStorage` set by `withIdempotency`). So the same call under the same key always sends the same CDP keys. Leeway already refuses to run a key twice; the derived key covers the case where Leeway's own record is gone (a wiped or restored store) and the call runs again: CDP then answers the first transaction hash instead of signing or sending again (`cdp-idempotent`). The request body is not part of the derivation: a re-run whose nonce or fees changed gets 422 `idempotency_error` from CDP, which the send mode counts as an unknown outcome (the first request may have been sent) and the sign mode refuses (nothing broadcast). A call without a Leeway key sends a fresh UUID per request.

## 3. The doctor `signer check`

`leeway-mcp doctor` already resolved the signer's account. It now also runs the signer's `probe()` and prints one `signer check` row per finding (never with `--health`, which contacts no provider):

| Signer | Reads (nothing is signed) | Problems it names |
|---|---|---|
| privy | `GET /v1/wallets/{id}` (the same read the signer makes anyway) | refused credentials (401/403), an unknown wallet (404); an owned wallet without `LEEWAY_PRIVY_AUTHORIZATION_KEY` (bad: every request will be refused); an unowned wallet (warn: the app secret alone signs); a key quorum above 1 (warn: Leeway holds one key); no Privy policy (warn); additional signers (warn) |
| turnkey | `POST /public/v1/query/whoami` | a refused stamp or organization (bad); otherwise the API user and organization name |
| cdp | `GET /v2/evm/accounts/{address}` (or `by-name`), `GET /v2/policy-engine/policies/{id}` per policy that applies | refused API key, unknown account, a differing address (bad); an execution chain CDP does not serve (warn, bad if none is served); no policy, a paused policy, no active rule for the operation Leeway uses (warn) |
| safe-allowance | chain: `isModuleEnabled`, `getTokenAllowance` (native), the delegate's balance; plus the delegate key's own probe when it is Privy or Turnkey | module not enabled (bad, with the Safe{Wallet} fix); no native allowance (warn); no gas (warn) |
| safe-propose | chain: `VERSION`, `nonce`; service: `GET /v1/safes/{safe}/`, `GET /v2/delegates/?safe=&delegate=`; plus the proposer key's own probe | Safe below 1.3.0 (bad); a refused or expired API key (bad); an unknown Safe (bad); the service's nonce behind the chain (warn: lag); a proposer that is an owner (warn); a proposer the service does not list (bad: 422 ahead) |
