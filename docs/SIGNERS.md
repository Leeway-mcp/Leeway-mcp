# Pluggable signers (preview)

**Guard the wallet you already have.** `LEEWAY_SIGNER` chooses what signs once Leeway's checks have passed: the local agent key, a smart account, a Privy server wallet, a Turnkey wallet, an EVM account of a Coinbase Developer Platform (CDP) Server Wallet (new in 1.1.0), a Safe that spends through its AllowanceModule, a Safe whose owners sign every transaction in their Safe app, or a Safe the agent drives through a Zodiac Roles modifier within one role (new in 1.0.1). Every one of them is a preview (status below).

The signer is always the **last** step. Every request first goes through the same gate as before:

1. simulation on live state, with balance diffs of the sender and every account the call reaches (for a Safe signer, the Safe itself)
2. strict contract calls (calldata to a contract that is not allowlisted needs a human)
3. the policy: environment limits, grants, budget sessions, intent mandates, the policy file and the spend radar pause
4. owner approval when the policy asks for one; with team approvals (`LEEWAY_APPROVERS`, `LEEWAY_QUORUM`) the approval must meet its quorum ([TEAM_APPROVALS.md](TEAM_APPROVALS.md))
5. a reservation of the spend under the ledger lock

Only then does the request reach the signer. Afterwards the spend is recorded in the hash-chained ledger, and spend radar sees it. A request that is denied, parked, would revert or could not be simulated never reaches the signer.

> Status: preview, in the `leeway-mcp` package since 0.9.0 (and in 1.0.0); `safe-roles` since 1.0.1, tested against a mocked Roles modifier only; `cdp` since 1.1.0, tested against a mock CDP API built from CDP's documentation only (its cassettes are synthetic, not recorded live). Off by default (`LEEWAY_SIGNER` unset means the local signer). Tested offline against mock servers that follow each provider's documented API, re-checked against the providers' documentation on 2026-12-06 ([design/signers-e2e.md](design/signers-e2e.md)), and covered by a record/replay E2E harness (`server/test/signers-e2e/`). It has not been run against the live Privy, Turnkey or Safe services yet: the owner's live run and its evidence are described in [E2E-SIGNERS.md](E2E-SIGNERS.md), and the signers leave preview once that run is recorded.

## One signer per server

`LEEWAY_SIGNER` and every signer setting are read from the server's environment, once. There is **no per-agent signer**: in multi-agent mode ([MULTI_AGENT.md](MULTI_AGENT.md)) every agent signs through the same signer, and each agent's own limits, tools, chains and approvals still apply on top. An agent registry entry that carries a signer setting (`signer`, a wallet, a Safe, a Privy or Turnkey field) is refused with its own error, and the server does not start. To give agents different wallets, run one Leeway server per wallet.

## Teams, mandates and the radar

- **Team quorum and intent mandates apply before signing**, whatever the signer. A spend the policy parks reaches `local`, `smart`, `privy`, `turnkey`, `safe-allowance` or `safe-roles` only with an approval that meets its quorum (votes signed with the approvers' own keys, or presses of identified approvers in the Telegram group; a decision link from Slack, Discord or email can only deny), or an approved intent mandate that covers it exactly.
- **`safe-propose` asks nothing extra of Leeway, also in team mode.** The Safe owners' signatures are the approval: a spend the policy would park is proposed without a Leeway approval and without team votes. What the policy denies is never proposed (below). If the team must approve each spend, make the approvers the Safe's owners.
- **Spend radar sees signer spends.** They are ordinary ledger spends, attributed to the agent that made them (an executed Safe proposal to the agent that proposed it), so analytics, alerts and `spending_report` cover them.
- **The 0.7.5 pre-flight** (an approved spend the node would refuse, for example for lack of gas, leaves the approval unused) runs for `local` and `smart`. With a remote signer or a Safe module call the approval is used before the provider signs; if the provider then refuses, request a new approval.

## Signers

| `LEEWAY_SIGNER` | What signs | Account whose funds move | Sends | Swaps | x402 |
|---|---|---|---|---|---|
| `local` (default) | the agent key on this machine (`LEEWAY_AGENT_KEY` or the key file) | the agent EOA | one transaction per call | yes | yes |
| `smart` (same as `LEEWAY_ACCOUNT=smart`) | the agent key, as owner of a Coinbase Smart Wallet (ERC-4337) | the smart account | one atomic user operation | yes | yes (the owner key pays) |
| `privy` | a Privy server wallet, over Privy's REST API | the Privy wallet | one transaction per call | yes | yes |
| `turnkey` | a Turnkey wallet account, over Turnkey's API | the Turnkey account | one transaction per call | yes | yes |
| `cdp` (preview) | an EVM account of a CDP Server Wallet (v2 API), over CDP's REST API | the CDP account | one transaction per call, on CDP's networks only | yes | yes |
| `circle` (preview, needs `LEEWAY_CIRCLE=preview`) | a Circle developer-controlled EOA wallet, over Circle's API (API key + entity secret); see [integrations/CIRCLE.md](integrations/CIRCLE.md#the-circle-signer-developer-controlled-wallets) | the Circle wallet | nothing: typed data only (transactions are refused) | no | yes (x402, Circle Gateway, MPP) |
| `safe-allowance` | the delegate key (`LEEWAY_SAFE_KEY_SIGNER`: local, privy or turnkey) calls the Safe AllowanceModule | the Safe | transfers only, within the allowance the Safe owners set | no | no |
| `safe-propose` | nothing is executed: the proposer key signs a proposal for the Safe Transaction Service, and the Safe owners sign the transaction | the Safe | a proposal per call | no (propose the swap call with `send_transaction`) | no |
| `safe-roles` (preview) | the member key (`LEEWAY_SAFE_KEY_SIGNER`) calls `execTransactionWithRole` on the Zodiac Roles modifier of the Safe; the Safe runs the call within the role the owners scoped | the Safe | one modifier call per request (any call the role allows) | no | no |

Every signer setting is **environment only**. A `config.env` cannot pick the signer, point it at another wallet, Safe, module or service, or hold a credential, even when the file is trusted. The one exception is a move that only tightens: a config file may change `LEEWAY_SIGNER=safe-allowance` or `safe-roles` to `safe-propose`, so the same Safe stops spending through its module and the owners sign every spend instead. `doctor` lists anything it ignored.

The 0.8 on-chain limits (`LEEWAY_ONCHAIN_LIMITS`) work with `local` and `smart` only. Any other combination is a configuration error.

## Privy

Privy holds the key in its infrastructure. Leeway sends authenticated REST requests:

| | Request |
|---|---|
| Wallet address | `GET https://api.privy.io/v1/wallets/{wallet_id}` (read once, `chain_type` must be `ethereum`) |
| Sign (default) | `POST /v1/wallets/{wallet_id}/rpc` with `{"method":"eth_signTransaction","params":{"transaction":{...}}}`: Leeway fills `chain_id`, `nonce`, `gas_limit` and EIP-1559 fees from the chain, Privy returns `data.signed_transaction`. Leeway then checks the signed transaction field by field (chain, nonce, recipient, value, calldata, gas, fees) and its signer, and broadcasts it itself. A different transaction is refused and nothing is broadcast. |
| Send (`LEEWAY_PRIVY_BROADCAST=privy`) | `{"method":"eth_sendTransaction","caip2":"eip155:<chainId>","chain_type":"ethereum","params":{"transaction":{"to","data","value","chain_id"}}}`: Privy fills nonce and gas and broadcasts, and returns `data.hash`. Leeway cannot check the signed bytes in this mode. |
| Typed data (x402) | `{"method":"eth_signTypedData_v4","params":{"typed_data":{"domain","types","message","primary_type"}}}`. The returned signature must recover to the wallet. |

Headers: `Authorization: Basic base64(<app id>:<app secret>)`, `privy-app-id`, `privy-idempotency-key` (a new UUID per request) and `privy-request-expiry` (one minute ahead). When the wallet has an owner, `privy-authorization-signature` too: ECDSA P-256 with SHA-256 over the RFC 8785 canonical JSON of `{version: 1, method, url, body, headers}`, where `headers` holds only the `privy-*` headers, base64 DER, signed with the authorization key.

Setup:

1. In the Privy dashboard, create an app and note the app id and app secret.
2. Create an authorization key (P-256). Privy shows the private key once, as `wallet-auth:<base64 PKCS#8>`.
3. Create the wallet with that key as its owner (`POST /v1/wallets` with `chain_type: "ethereum"` and `owner: {"public_key": ...}`, or a key quorum with `owner_id`), and attach a policy (below).
4. Set:

```bash
LEEWAY_SIGNER=privy
LEEWAY_PRIVY_APP_ID=<app id>
LEEWAY_PRIVY_APP_SECRET=<app secret>
LEEWAY_PRIVY_WALLET_ID=<wallet id>
LEEWAY_PRIVY_AUTHORIZATION_KEY=wallet-auth:<base64>      # when the wallet has an owner (recommended)
# LEEWAY_PRIVY_BROADCAST=privy                            # Privy broadcasts (default: leeway checks and broadcasts)
```

A key quorum that needs more than one signature cannot be satisfied by Leeway alone (it holds one authorization key). Privy then refuses the request; nothing was sent and the reservation is released.

### Mirror the limits in a Privy policy

A Privy policy is evaluated by Privy on every request, whoever sends it. Rules are deny by default, a `DENY` wins over an `ALLOW`, and a method without a rule is denied. With the default broadcast mode the method to allow is `eth_signTransaction`; with `LEEWAY_PRIVY_BROADCAST=privy` it is `eth_sendTransaction`. For example, allow only Base Sepolia, only the USDC contract, and at most 25 USDC per `transfer`:

```json
{
  "version": "1.0",
  "name": "leeway-agent",
  "chain_type": "ethereum",
  "rules": [
    {
      "name": "USDC transfers up to 25 on Base Sepolia",
      "method": "eth_signTransaction",
      "conditions": [
        { "field_source": "ethereum_transaction", "field": "chain_id", "operator": "eq", "value": "84532" },
        { "field_source": "ethereum_transaction", "field": "to", "operator": "eq", "value": "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
        { "field_source": "ethereum_calldata", "field": "transfer.amount", "operator": "lte", "value": "0x17D7840",
          "abi": [{ "type": "function", "name": "transfer", "inputs": [{ "name": "recipient", "type": "address" }, { "name": "amount", "type": "uint256" }], "outputs": [{ "type": "bool" }], "stateMutability": "nonpayable" }] }
      ],
      "action": "ALLOW"
    },
    {
      "name": "x402 authorizations for USDC on Base Sepolia",
      "method": "eth_signTypedData_v4",
      "conditions": [
        { "field_source": "ethereum_typed_data_domain", "field": "chainId", "operator": "eq", "value": "84532" },
        { "field_source": "ethereum_typed_data_domain", "field": "verifyingContract", "operator": "eq", "value": "0x036CbD53842c5426634e7929541eC2318f3dCF7e" }
      ],
      "action": "ALLOW"
    }
  ]
}
```

Create it with `POST https://api.privy.io/v1/policies` (same Basic auth and `privy-app-id`) and attach its id to the wallet (`policy_ids`). Values are strings, amounts in hex. String comparisons are case sensitive, so write addresses in the form you expect to see. A Privy policy cannot express Leeway's daily budget, velocity limits or reputation checks; it is a second fence on the per-request shape.

## Turnkey

Turnkey holds the key in its secure enclaves. Leeway prepares the transaction from the chain and submits activities, each request stamped with an API key:

| | Request |
|---|---|
| Sign a transaction | `POST https://api.turnkey.com/public/v1/submit/sign_transaction`, `{"type":"ACTIVITY_TYPE_SIGN_TRANSACTION_V2","timestampMs":"<ms>","organizationId":"<org>","parameters":{"signWith":"<address>","unsignedTransaction":"<hex, no 0x>","type":"TRANSACTION_TYPE_ETHEREUM"}}`. The result is `activity.result.signTransactionResult.signedTransaction`. Leeway checks it field by field and its signer, then broadcasts it. |
| Sign typed data (x402) | `POST /public/v1/submit/sign_raw_payload`, `ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2` with `encoding: PAYLOAD_ENCODING_EIP712`, `hashFunction: HASH_FUNCTION_NO_OP` and the serialized typed data as the payload (as `@turnkey/viem` sends it), so Turnkey policies can read `eth.eip_712.*`. The result `{r, s, v}` is assembled and must recover to the account. |
| A pending activity | `POST /public/v1/query/get_activity` with `{organizationId, activityId}`, polled for about ten seconds. |

`X-Stamp`: base64url of `{"publicKey":"<compressed P-256 hex>","scheme":"SIGNATURE_SCHEME_TK_API_P256","signature":"<hex DER>"}`, where the signature is ECDSA P-256 with SHA-256 over the exact request body.

Setup:

1. Create an API-only user in your Turnkey organization with a P-256 API key pair.
2. Create a wallet and an Ethereum account. Leeway signs with the account **address**.
3. Write policies for that user (below).
4. Set:

```bash
LEEWAY_SIGNER=turnkey
LEEWAY_TURNKEY_ORGANIZATION_ID=<organization id>
LEEWAY_TURNKEY_API_PUBLIC_KEY=<compressed public key, 66 hex>
LEEWAY_TURNKEY_API_PRIVATE_KEY=<private key, 64 hex>
LEEWAY_TURNKEY_SIGN_WITH=0x<wallet account address>
```

Leeway checks at start that the private key belongs to the public key.

### Mirror the limits in a Turnkey policy

Turnkey evaluates its policies for every activity. Examples in Turnkey's policy language:

```json
{ "policyName": "leeway: Base Sepolia USDC only", "effect": "EFFECT_ALLOW",
  "condition": "activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && eth.tx.chain_id == 84532 && eth.tx.to == '0x036cbd53842c5426634e7929541ec2318f3dcf7e'" }
{ "policyName": "leeway: x402 USDC authorizations", "effect": "EFFECT_ALLOW",
  "condition": "activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2' && eth.eip_712.domain.chain_id == 84532 && eth.eip_712.domain.verifying_contract == '0x036cbd53842c5426634e7929541ec2318f3dcf7e' && eth.eip_712.primary_type == 'TransferWithAuthorization'" }
```

`eth.tx.value` limits native value. Limits on token amounts use `eth.tx.contract_call_args`, which needs the contract's ABI uploaded to Turnkey. Turnkey warns that `eth.eip_712.domain.name` is set by whoever builds the payload, so pin the chain id and the verifying contract instead.

A policy with `consensus` makes an activity wait for approvers (`ACTIVITY_STATUS_CONSENSUS_NEEDED`), and an activity can also wait for another authenticator (`ACTIVITY_STATUS_AUTHENTICATORS_NEEDED`). Leeway then stops waiting and reports the outcome as **unknown**: it broadcasts nothing, but once a human completes the activity in Turnkey the signed transaction exists there, and anyone with API access to the organization could read and broadcast it. The spend therefore stays counted against the limits. An activity an approver rejects (`ACTIVITY_STATUS_REJECTED`) or that fails (`ACTIVITY_STATUS_FAILED`) signed nothing: the reservation is released. Turnkey's policy language reads `eth.tx.*` and `eth.eip_712.*`; `eth.eip_712.message` is legacy in Turnkey's docs and `typed_message` the current field, which is why the examples above pin the domain and `primary_type` only.

## Coinbase Developer Platform Server Wallet (`cdp`, preview)

> Status: preview, new in 1.1.0, off by default. Built from CDP's API reference and OpenAPI spec as read on 2026-12-06 and tested against a mock CDP API that follows them. **Not live-tested**: its record/replay cassettes are synthetic from the docs, not recorded against CDP, until the owner's live run ([E2E-SIGNERS.md](E2E-SIGNERS.md#2b-coinbase-developer-platform-base-sepolia)). Leeway uses CDP's public API like any other client; this is not a Coinbase product or an endorsement.

CDP holds the account key in its Trusted Execution Environment. Leeway sends REST requests to `https://api.cdp.coinbase.com/platform`:

| | Request |
|---|---|
| Account | `GET /v2/evm/accounts/{address}` (or `/v2/evm/accounts/by-name/{name}` when `LEEWAY_CDP_ACCOUNT` is a name), read once: the address and the ids of the CDP policies that apply (`policies`: the project policy and the account policy) |
| Sign (default) | `POST /v2/evm/accounts/{address}/sign/transaction` with `{"transaction": "0x<RLP of an EIP-1559 transaction>"}`: Leeway fills chain id, nonce, gas and fees from the chain, CDP returns `signedTransaction`. CDP does not validate the transaction; Leeway checks the signed transaction field by field (type, chain, nonce, recipient, value, calldata, gas, fees, no access list, EIP-7702 authorization list or blob field) and its signer, and broadcasts it itself. A different transaction is refused and nothing is broadcast. |
| Send (`LEEWAY_CDP_BROADCAST=cdp`) | `POST /v2/evm/accounts/{address}/send/transaction` with `{"network": "<CDP network>", "transaction": "0x<RLP>"}`: Leeway sends the minimal EIP-1559 transaction (recipient, value, calldata), CDP fills nonce, fees and gas, broadcasts, and returns `transactionHash`. CDP ignores the transaction's chain id; `network` decides. Leeway cannot check the signed bytes in this mode. |
| Typed data (x402) | `POST /v2/evm/accounts/{address}/sign/typed-data` with `{domain, types, primaryType, message}`. The returned signature must recover to the account. |

Headers, as CDP's authentication guide and the CDP SDK (`@coinbase/cdp-sdk` 1.64.0, which Leeway does not use) build them:

- `Authorization: Bearer <JWT>` on every request, signed with the **API key secret** (EdDSA for an Ed25519 key, ES256 for an EC key): header `kid` = key id, `nonce`; claims `sub` = key id, `iss: "cdp"`, `uris: ["POST api.cdp.coinbase.com/platform/v2/…"]`, `nbf`, `exp` two minutes later.
- `X-Wallet-Auth: <JWT>` on the three signing requests, signed with the **wallet secret** (ES256): `uris`, `reqHash` (hex SHA-256 of the JSON body with its keys sorted), `iat`, `nbf`, `jti`; valid one minute.
- `X-Idempotency-Key`: a UUID v4 (CDP refuses any other format). When the call carries a Leeway `idempotency_key` ([ADAPTERS.md](ADAPTERS.md#idempotency-keys-leeway-side)), the CDP key is **derived from it** (and from the scope, the tool and the request's position in the call), so the same call under the same key always sends the same CDP key: CDP keeps keys for 24 hours and answers a repeated key with its first answer, so even a call Leeway runs again after losing its own record cannot sign or send twice. A call without a Leeway key gets a fresh UUID per request.

Outcomes:

| CDP answer | Default (Leeway broadcasts) | `LEEWAY_CDP_BROADCAST=cdp` |
|---|---|---|
| a refusal by a CDP policy (`errorType: policy_violation`) | not sent, reservation released, the code named | same, unless the status is a 5xx (then an unknown outcome, counted) |
| 422 `transaction_simulation_failed` (CDP: "No transaction was submitted and no gas was spent") | not sent, released | not sent, released |
| 400, 401, 402, 403, 404 | not sent, released | same |
| 429 `rate_limit_exceeded` (no `Retry-After` documented) | `rate_limited`, not sent, released | same |
| 408, 409 (the same idempotency key still processing), 422 `idempotency_error` (the key used for another body) | not sent, released | **unknown outcome**: CDP may have sent a transaction under this key, the spend stays counted |
| 5xx or no answer | not sent: CDP does not broadcast on `sign/transaction` and returns the signature only in its answer, and Leeway broadcasts itself | **unknown outcome**, counted (CDP's error guide: "treat the operation's status as unknown") |
| a signed transaction that differs from the request, or an EIP-7702 (type 4) transaction | refused before broadcast, released | not applicable (nothing comes back to compare) |

**Networks.** CDP's v2 EVM networks that Leeway maps: `ethereum`, `base`, `arbitrum`, `optimism`, `polygon`, `avalanche`, `base-sepolia` and `sepolia` (CDP: `ethereum-sepolia`). A spend on another Leeway chain (`bsc`, `robinhood`, `polygon-amoy`) is **refused locally**, before any request to CDP, in both modes. CDP signs EIP-1559 transactions only; a chain without a base fee is refused locally too.

Setup:

1. In the CDP portal (portal.cdp.coinbase.com), create a project, a **Secret API key** (Ed25519, the portal's recommendation; an EC key works too) and a **wallet secret** (shown once).
2. Create an EVM account (`POST /v2/evm/accounts`, the portal or the CDP SDK), optionally with a name; fund it.
3. Create an account policy and attach it to the account (below), so CDP enforces a fence even if the credentials leak.
4. Set:

```bash
LEEWAY_SIGNER=cdp
LEEWAY_CDP_API_KEY_ID=<API key id>
LEEWAY_CDP_API_KEY_SECRET=<API key secret>      # base64 Ed25519 (64 bytes) or an EC PEM (\n allowed in one line)
LEEWAY_CDP_WALLET_SECRET=<wallet secret>        # base64 DER PKCS#8, shown once by the portal
LEEWAY_CDP_ACCOUNT=0x<account address>          # or the account name
# LEEWAY_CDP_BROADCAST=cdp                      # CDP broadcasts (default: leeway checks and broadcasts)
```

Leeway checks at start that both secrets parse (and that an Ed25519 secret's public half belongs to its seed), without echoing them.

### Mirror the limits in a CDP policy

CDP evaluates the **project** policy and the **account** policy on every signing request. Within a policy a matching `reject` rule wins over a matching `accept`; across the two, a matching project rule takes precedence; when neither policy has a matching rule, the request is rejected if either policy has rules for that operation, and **accepted if neither does** (CDP's policies overview, read 2026-12-06). So add rules for the operation Leeway uses: `signEvmTransaction` in the default mode, `sendEvmTransaction` with `LEEWAY_CDP_BROADCAST=cdp`, and `signEvmTypedData` for x402. For example, only the Base Sepolia USDC contract, at most 25 USDC per `transfer`:

```json
{
  "scope": "account",
  "description": "leeway agent",
  "rules": [
    { "action": "accept", "operation": "signEvmTransaction",
      "criteria": [
        { "type": "evmAddress", "addresses": ["0x036CbD53842c5426634e7929541eC2318f3dCF7e"], "operator": "in" },
        { "type": "evmData", "abi": "erc20", "conditions": [{ "function": "transfer", "params": [{ "name": "value", "operator": "<=", "value": "25000000" }] }] }
      ] },
    { "action": "accept", "operation": "sendEvmTransaction",
      "criteria": [
        { "type": "evmNetwork", "networks": ["base-sepolia"], "operator": "in" },
        { "type": "evmAddress", "addresses": ["0x036CbD53842c5426634e7929541eC2318f3dCF7e"], "operator": "in" }
      ] }
  ]
}
```

Create it with `POST /v2/policy-engine/policies` (an API key with the policy management scope) and attach it with `PUT /v2/evm/accounts/{address}` and `{"accountPolicy": "<policy id>"}`. `signEvmTransaction` has no network criterion in CDP's spec (only `sendEvmTransaction` has `evmNetwork`), which is one reason Leeway refuses unmapped chains locally. Policies can be paused; a paused policy is skipped as if it were not attached, and `doctor` warns. Like a Privy policy, a CDP policy cannot express Leeway's daily budget, velocity limits or reputation checks; it is a second fence on the per-request shape.

Not clear in CDP's documentation on 2026-12-06, and handled conservatively until the live run shows it: the HTTP status of a policy rejection (`policy_violation` is in the error enum, no endpoint lists its status: Leeway reads the `errorType`, whatever the status, except that a 5xx from `send/transaction` stays an unknown outcome); 429 is documented on the error and rate-limit pages but not in the endpoints' own response lists; the authentication page's manual samples use a `uri` string and `aud: ["cdp_service"]` where the SDK sends `uris` and no `aud` (Leeway follows the SDK).

## Safe: spending through the AllowanceModule (`safe-allowance`)

The agent spends from a Safe within an allowance the Safe owners set for its key in the Safe AllowanceModule (Safe{Wallet} calls this "spending limits"). A spend request is a native transfer, or an ERC-20 `transfer(address,uint256)`, from the Safe. Leeway turns it into the module call the delegate sends:

```
delegate -> AllowanceModule.executeAllowanceTransfer(safe, token, to, amount, 0x0, 0, delegate, 0x)
```

The token is `0x0` for the native coin. With an empty signature the module uses `msg.sender` as the delegate (both released versions, `v0.1.0` and `v0.1.1`). That exact call is what Leeway simulates. A transfer whose recipient is the delegate key itself, the Safe or the module is refused: the Safe never pays the agent through its allowance. The policy, though, evaluates the transfer the agent asked for: a policy file sees action `transfer` with the token contract and the transfer method (or a native transfer) and its recipient, the reservation and the ledger record that action, and replay matches it, never the module call. The Safe is a measured account: its balance diff is the spend, and anything else that leaves it is counted too. An extra transfer to another address is caught, and a balance drop no event explains needs a human. Before anything is signed Leeway reads the module enabled on the Safe (`isModuleEnabled`) and the delegate's remaining allowance for the token (`getTokenAllowance`). A spend above it is refused with the amount left. The signer only ever sends module calls it planned for the configured Safe and delegate, with no payment and no signature.

Setup:

1. In Safe{Wallet}, add a spending limit for the agent's key (this enables the AllowanceModule and adds the key as a delegate), per token, with a reset period. Set the allowance at or below Leeway's daily limit, and the reset period to a day.
2. Fund the delegate key with a little native coin for gas. The spent funds stay in the Safe until each transfer.
3. Set:

```bash
LEEWAY_SIGNER=safe-allowance
LEEWAY_SAFE_ADDRESS=0x<Safe>
LEEWAY_SAFE_CHAIN=base                      # the Safe's chain; must also be in LEEWAY_EXECUTION_CHAINS
# LEEWAY_SAFE_KEY_SIGNER=local              # the delegate key: local (default), privy or turnkey (their settings as above)
# LEEWAY_SAFE_ALLOWANCE_MODULE=0x...        # required where no official deployment is known (Base Sepolia, Polygon Amoy)
```

Pinned module deployments, from `safe-global/safe-modules-deployments`. The one enabled on your Safe is used:

| Chain | AllowanceModule |
|---|---|
| Base | `0xAA46724893dedD72658219405185Fb0Fc91e091C` (v0.1.1), `0xCFbFaC74C26F8647cBDb8c5caf80BB5b32E43134` (v0.1.0) |
| Ethereum, BNB Chain, Sepolia | `0xCFbFaC74C26F8647cBDb8c5caf80BB5b32E43134` (v0.1.0) |
| Arbitrum, Optimism, Robinhood Chain | `0xAA46724893dedD72658219405185Fb0Fc91e091C` (v0.1.1) |
| Polygon | `0xAA46724893dedD72658219405185Fb0Fc91e091C` (v0.1.1), `0x1Fb403834C911eB98d56E74F5182b0d64C3b3b4D` (v0.1.0) |
| Avalanche | `0x1Fb403834C911eB98d56E74F5182b0d64C3b3b4D` (v0.1.0) |

Swaps, approvals, other contract calls and x402 payments are not possible this way: the module only moves funds as transfers. Use `safe-propose` for those.

### Testing on Sepolia

Base Sepolia has no official AllowanceModule deployment. Test `safe-allowance` on **Ethereum Sepolia**, where v0.1.0 is deployed at `0xCFbFaC74C26F8647cBDb8c5caf80BB5b32E43134`:

1. Create a Safe on Sepolia in Safe{Wallet} and fund it with Sepolia ETH (and Sepolia USDC, `0x1c7d4b196cb0c7b01d743fbc6116a902379c7238`, if you test token transfers).
2. Add a spending limit for the agent's key (Settings, Spending limits), and send the key a little Sepolia ETH for gas.
3. Run with:

```bash
LEEWAY_EXECUTION_CHAINS=sepolia
LEEWAY_SIGNER=safe-allowance
LEEWAY_SAFE_ADDRESS=0x<your Sepolia Safe>
LEEWAY_SAFE_CHAIN=sepolia                   # the pinned module is used: no LEEWAY_SAFE_ALLOWANCE_MODULE needed
```

`leeway-mcp doctor` shows the signer and the Safe; `wallet_info` shows the Safe's and the delegate's balances. On Base Sepolia you can still test with a module you deployed yourself and enabled on the Safe (`LEEWAY_SAFE_ALLOWANCE_MODULE=0x…`). `safe-propose` works on Base Sepolia as is (the hosted Transaction Service serves it, short name `basesep`).

## Safe: proposals the owners sign (`safe-propose`)

Nothing is executed. A request that passes Leeway's checks becomes a Safe transaction, proposed to the Safe Transaction Service and signed by a **proposer** key. The owners then see it in the queue of their Safe app, sign it and execute it. The Safe owners are the approval channel: Leeway parks nothing for a proposal and reserves nothing. It still refuses, and never proposes:

- a policy deny (hard cap, denylist, allowlist, flagged counterparty) or a call that would revert or looks malicious (`DO_NOT_SIGN`)
- account management: calldata to the Safe itself, and any call that changes owners, threshold, modules, guards, roles or code (Zodiac Roles v1 / v2, Delay and Scope Guard administration included)
- calldata to a module enabled on the Safe, its guard, its module guard or its fallback handler, read from the chain (`getModulesPaginated` and the guard storage slots) before every proposal; when they cannot be read, calldata is refused
- more proposals per hour than `LEEWAY_MAX_TX_PER_HOUR`, so the owners' queue cannot be flooded. The slot and the nonce of a proposal are reserved under the ledger lock (a provisional entry next to the ledger, `ledger.safe-slots.json`, dropped when the proposal is recorded or fails), so parallel calls cannot pass the cap together, and every proposal gets its own nonce: above the Safe's nonce, the pending queue, the open recorded proposals and the ones being made

A request the policy would park (above the per-transaction limit, a contract that is not allowlisted) is proposed without a Leeway approval (the owners' signatures are the approval; in team mode no team votes are asked for either), and the reason is in the proposal's `origin` (`{"name":"Leeway","url":"https://leeway.icu","note":"…"}`), so the owners see why Leeway would have asked. Every proposal is a `CALL` (never a delegatecall), with no gas refund, at the next free nonce: the Safe's on-chain nonce, or one above the highest pending proposal.

**Ledger semantics: proposed is not spent.** A proposal is recorded as `safe_proposed` with its simulated value in `usd`, never `valueUsd`, so it counts against no limit. It becomes a spend only when the Safe executed it. Before every new proposal (and in `wallet_info` and `leeway-mcp safe-proposals`), Leeway checks the open proposals with the service:

- executed, and the transaction receipt shows the Safe's `ExecutionSuccess` for that safeTxHash: one spend entry, with `safeTx: {hash, tx, nonce, safe}`, recorded exactly once under the ledger lock. When the receipt cannot be read it is still counted, the conservative side
- executed with `ExecutionFailure` (or reported unsuccessful): `safe_settled` failed, not spent
- not marked executed by the service while the Safe's nonce moved past it: the chain decides first. The Safe's `ExecutionSuccess` / `ExecutionFailure` for that safeTxHash since the block the proposal was made at (`eth_getLogs`) settles it as executed or failed. It is settled as `safe_settled` replaced (not spent) only when the service lists another executed transaction at that nonce (the owners executed or rejected something else), or when the logs are readable, show nothing for it, and 15 minutes have passed since its nonce was first seen used. Anything less leaves it open: a Transaction Service that lags behind the chain never turns an executed proposal into a replaced one

An executed proposal therefore counts against the daily budget before the next request is decided. The spend is attributed to the agent that proposed it (its `agentId`). It is **dated by the block time of the Safe's `ExecutionSuccess`** when that block can be read, and by the time Leeway records it otherwise (an unreadable receipt or block, or a block time that is before the proposal was recorded or in the future, so a lying RPC cannot move a spend to an earlier day). The ledger memo says which (`dated by the ExecutionSuccess block time (block N)` or `dated by the record time: …`), and `safeTx.dated` is `block` or `record`.

Setup:

1. In Safe{Wallet}, Settings, Setup, Proposers: add the agent's key as a proposer. A proposer can propose, and can execute a transaction once the owners have fully signed it, but it cannot sign: nothing moves without the owners' signatures.
2. Create an API key at developer.safe.global. The hosted service requires it.
3. Set:

```bash
LEEWAY_SIGNER=safe-propose
LEEWAY_SAFE_ADDRESS=0x<Safe>
LEEWAY_SAFE_CHAIN=base
LEEWAY_SAFE_API_KEY=<Safe API key>
# LEEWAY_SAFE_KEY_SIGNER=local                    # the proposer key: local (default), privy or turnkey
# LEEWAY_SAFE_TX_SERVICE_URL=https://.../api      # your own Transaction Service (required on Polygon Amoy)
```

Requests: `POST https://api.safe.global/tx-service/<short name>/api/v2/safes/<safe>/multisig-transactions/` with the SafeTx fields, `contractTransactionHash`, `sender`, `signature` and `origin`. `GET .../v2/multisig-transactions/<safeTxHash>/` reads the status, and `GET .../v2/safes/<safe>/multisig-transactions/?executed=false&nonce__gte=<n>` reads the pending queue. All carry `Authorization: Bearer <API key>`. Short names: `eth`, `base`, `basesep`, `sep`, `arb1`, `oeth`, `pol`, `bnb`, `avax`, `robinhood`. The safeTxHash is the EIP-712 hash of `SafeTx` with the domain `{chainId, verifyingContract}`, so Safe 1.3.0 or later is required.

`leeway-mcp safe-proposals [--json]` settles what executed and lists what is still open.

**Safe Queue Service (noted 2026-12-06).** Safe has moved the write endpoints of the Transaction Service (proposals, confirmations, delegates, messages) to a separate Safe Queue Service (`https://api.safe.global/queue`). Both services run side by side and copy each other's writes, and Safe gives no sunset date for the Transaction Service endpoints Leeway uses, so proposals keep going to the Transaction Service and show up in Safe{Wallet} as before. The Queue Service's proposal body differs (`chainId`, `safe`, `signatures[]`, `originName` / `originUrl` / `notes`; `409` for a duplicate; `422 {detail: [...]}`), and Leeway reads its error shape already; a Queue Service write path is the follow-up once a sunset is announced or a live run shows the copy lagging ([design/signers-e2e.md](design/signers-e2e.md)).

**API key and rate limits.** The Safe API key is a JWT with the expiry you choose at developer.safe.global; an expired key answers `401` (`doctor` names it). Limits are per account: a monthly quota of API units (one per request) and a per-second limit (5 per second on the Builder plan in Safe's examples), with `X-RateLimit-*` headers and a `429 {"error_msg": …}` answer that Leeway reports as `rate_limited` (nothing is proposed; retry later). Privy and Turnkey answer `429` as well, without a `Retry-After` header; Turnkey's free and pay-as-you-go plans allow one request per second, which fits one spend at a time (the submit plus the `get_activity` polls one second apart), not parallel spends.

## Safe: spending through a Zodiac Roles modifier (`safe-roles`, preview)

The agent key is a **member of one role** on a [Zodiac Roles](https://github.com/zodiaceco/zodiac-modifier-roles-v2) modifier (v2) enabled on the Safe. The Safe owners scope the role in the Roles app: which targets, functions, parameter values and allowances per period the role may use. A request that passes Leeway's checks becomes

```
member -> RolesModifier.execTransactionWithRole(to, value, data, Call, roleKey, shouldRevert = true)
```

and the Safe (the modifier's avatar) runs the inner call. That exact outer call is what Leeway simulates (the Safe is a measured account: every outflow counts) and the member key signs; the strict contract rule and the policy judge the **inner** call as the Safe makes it (a plain transfer is a transfer to its recipient, any other call is a contract call to its target; allowance grants need a human). The ledger entry carries `signer: safe-roles`, the `modifier` and the `role` key. Design, interface and sources: [design/signers-zodiac.md](design/signers-zodiac.md).

Before anything is signed, and fail closed: the modifier must have code that is a minimal proxy of a current Roles v2 contract (a proxy of the deprecated Roles 2.1.0 contract is refused; `doctor` warns when the mastercopy is not the one the Zodiac README names); its `avatar()` and `target()` must both be the configured Safe; the modifier must be enabled on the Safe; the member key must be enabled on the modifier (the readable half of membership in v2); and a **dry run** of the exact call (`eth_call` from the member) must not revert. A Roles refusal is decoded and returned as the reason (`NoMembership`, `ConditionViolation(TargetAddressNotAllowed)`, `ConditionViolation(AllowanceExceeded)`, `ModuleTransactionFailed`, ...), and nothing is signed. All of this is read again right before the member key signs. Calldata to the Safe, the modifier or the member key is refused as account management. **The Safe never pays the agent through the role:** a transfer-shaped inner call (native value, ERC-20 `transfer` or `transferFrom`) whose recipient is the member key, the Safe or the modifier is refused; the one exception, a plain native top-up of the member key for gas, is parked for a human. The signer sends only the exact calldata it planned, once, within ten minutes of a passed dry run; a plan that ends in anything but a send is forgotten. Swaps and x402 payments are not available (a swap is two role-scoped calls; a Safe cannot sign an EIP-3009 or Permit2 authorization); `LEEWAY_ONCHAIN_LIMITS` does not combine with it. Leeway never administers roles: `assignRoles`, `scopeTarget`, `scopeFunction`, `setAllowance` and the other admin functions are authority changes the agent never signs.

Setup:

1. In the Roles app (roles.gnosisguild.org), connect the Safe, deploy a Roles modifier for it (enabled as a module on the Safe), create a role, scope it (for payments: the stablecoin's `transfer(address,uint256)` with an allowance per period at or below Leeway's daily limit; native sends if needed; no delegatecall), and assign it to the agent key.
2. Fund the agent key with a little native coin for gas. The spent funds stay in the Safe.
3. Set:

```bash
LEEWAY_SIGNER=safe-roles
LEEWAY_SAFE_ADDRESS=0x<Safe>
LEEWAY_SAFE_CHAIN=base                      # the Safe's chain; must also be in LEEWAY_EXECUTION_CHAINS
LEEWAY_SAFE_ROLES_MODIFIER=0x<the Roles modifier enabled on the Safe>
LEEWAY_SAFE_ROLE_KEY=agent-payments         # the role label as the Roles app shows it (1 to 31 characters), or the full bytes32 key
# LEEWAY_SAFE_KEY_SIGNER=local              # the member key: local (default), privy or turnkey
```

Leeway pins no Roles deployment: the owner names the modifier instance, and the signer verifies its wiring on chain on every request. Roles v2 is deployed on Ethereum, Base, Arbitrum One, Optimism, Polygon, Avalanche, BSC, Sepolia and Base Sepolia among others (not on Robinhood Chain); the testnet runbook is [E2E-SIGNERS.md](E2E-SIGNERS.md). The relayed variant `execTransactionWithSignature` is not used and not decoded, so it needs a human.

## Security model

What Leeway guarantees, whichever signer:

- **Order.** Simulation, strict contract calls, the policy, approval and the reservation run before any request reaches the signer.
- **What is signed is what was checked.** With Privy and CDP (default modes) and Turnkey, the signed transaction without its signature must serialize to the same bytes as the unsigned transaction Leeway prepared (same type, no access list, EIP-7702 authorization list or blob field Leeway did not ask for), and its signer is recovered, before it is broadcast. Typed-data signatures must recover to the wallet. The Safe signers send only the module call or proposal they built.
- **Errors keep the limits honest.** A request the provider refused, a failed signature, a signed transaction that does not match, and a raw transaction the node rejected all leave nothing on the network: the reservation is released. When an earlier step of a sequential batch (an exact approve before a swap) was sent and a later one is refused, the result is `partial`: the sent steps are recorded, never released as unspent. No answer at all, a provider error while Privy or CDP broadcasts (for CDP also 408 and an idempotency conflict, 409 or 422), a Turnkey submit with no answer or a 5xx, and a Turnkey activity still waiting for consensus are an unknown outcome: the spend stays counted, x402 payment authorizations included (one may exist in the signer and could be settled until it expires).
- **Credentials.** Environment only, never `config.env`. They are never logged or returned. Every provider error is scrubbed of them, including one that echoes the request's `Authorization` header back. `wallet_info` and `doctor` show identifiers only (wallet id, organization id, Safe address, a truncated public key).
- **Provider URLs.** Must be https (plain http only on loopback, for local tests), with no credentials or query in the URL. Redirects are not followed.

### Honest limits

**Leeway is the gate only if the agent cannot call the provider directly.** The Privy app secret and authorization key, the Turnkey API key, the CDP API key secret and wallet secret, and the local delegate or proposer key all sit in Leeway's environment. If the agent can read them (same OS user, same container, environment visible to its tools), it can sign through the provider itself and Leeway never sees it. Pair the remote signers with:

- **isolation:** run Leeway as a separate OS user, in its own container or on another machine (HTTP mode), and give the agent no shell there (THREAT_MODEL L2)
- **provider-side controls**, which hold even when the credentials leak:

| Signer | What still holds if the agent gets the credentials |
|---|---|
| `privy` | the Privy policy on the wallet (chains, contracts, amounts per request); a key quorum that needs a signer Leeway does not hold |
| `turnkey` | Turnkey policies on the API user (chains, contracts, typed-data domains), and consensus for anything you want a human to approve |
| `cdp` | the CDP project and account policies (recipients, value, calldata, the network for `sendEvmTransaction`), unless paused |
| `safe-allowance` | the AllowanceModule allowance: an on-chain cap per token and reset period, enforced by the module, plus the delegate key's own balance |
| `safe-propose` | the Safe owners' signatures: a proposer cannot sign or execute. The agent could still propose directly and set any `origin`, so owners must not treat a "Leeway" origin as proof that Leeway checked it. Leeway's ledger lists what it proposed. |

Other limits:

- **`LEEWAY_PRIVY_BROADCAST=privy`:** Privy fills nonce and gas and broadcasts, so Leeway cannot compare the signed bytes before they go out. The default mode can.
- **`LEEWAY_CDP_BROADCAST=cdp`:** the same for CDP's `send/transaction`. Its unknown outcomes (5xx, no answer, 408, 409, 422) stay counted even when CDP did not send.
- **`cdp` is new in 1.1.0 and not live-tested.** Its cassettes are synthetic from CDP's documentation; the points CDP's documentation leaves open are listed in its section above.
- **Remote signers send one transaction per call.** An ERC-20 swap that needs an exact approve is two transactions. If the swap fails after the approve was mined, that allowance covers only the amount (as in local EOA mode). Use `smart` for atomic batches.
- **Safe signers live on one chain** (`LEEWAY_SAFE_CHAIN`). They support no swaps and no x402 payments (a Safe cannot sign an EIP-3009 or Permit2 authorization without its owners).
- **`safe-propose` simulates the call as the Safe would make it** (from the Safe, before owner signatures). It does not run a Safe guard, and it cannot know what else the owners execute first. The owners see the real transaction in their app.
- **Executed status comes from the Transaction Service.** It is confirmed against the Safe's `ExecutionSuccess` / `ExecutionFailure` event in the receipt when the chain can be read. An unreadable receipt counts the spend.
- **Not live-tested yet.** The request formats follow each provider's documentation (below, re-checked on 2026-12-06) and are checked by mock servers in `server/test/` and by the record/replay harness in `server/test/signers-e2e/` (happy path, provider timeout, a mismatched signed transaction, rejected requests, a nonce race, Transaction Service lag). The live run on testnets is the owner's step: [E2E-SIGNERS.md](E2E-SIGNERS.md).

## `doctor`: the signer check

`leeway-mcp doctor` shows the signer, its identifiers and the account it resolves to, and then runs a **signer check** that reads the provider's view of the setup without signing anything (never with `--health`, which contacts no provider):

| Signer | What is read | What it names |
|---|---|---|
| `privy` | the wallet (`GET /v1/wallets/{id}`) | refused credentials, an unknown wallet; an owned wallet without `LEEWAY_PRIVY_AUTHORIZATION_KEY` (every request would be refused); a wallet without an owner (the app secret alone signs); a key quorum above one signature; no Privy policy attached; additional signers |
| `turnkey` | `whoami` (stamped, read-only) | a refused stamp or organization; otherwise the API user and the organization |
| `cdp` | the account (`GET /v2/evm/accounts/{address}` or `by-name/{name}`) and each policy that applies (`GET /v2/policy-engine/policies/{id}`); the wallet secret is only checked by CDP on a signing request, so it is not tested | refused API key (401/403), an unknown account (404), an address that differs from `LEEWAY_CDP_ACCOUNT`; an execution chain CDP does not serve (refused locally); no CDP policy (warn); a paused policy (warn); no active rule for the operation Leeway uses, which CDP then accepts unrestricted (warn); the policies' scope, rule count and operations |
| `safe-allowance` | the chain: the module enabled on the Safe, the delegate's native allowance, the delegate's gas; plus the delegate key's own check when it is Privy or Turnkey | module not enabled, no allowance, no gas |
| `safe-propose` | the chain (Safe version, nonce) and the Transaction Service (`GET /v1/safes/{safe}/`, `GET /v2/delegates/`); plus the proposer key's own check | a Safe below 1.3.0, a refused or expired API key, a service that lags behind the chain, a proposer that is an owner, a proposer the service does not list (every proposal would be refused) |

## Configuration reference

| Variable | Signer | Meaning |
|---|---|---|
| `LEEWAY_SIGNER` | all | `local` (default), `smart`, `privy`, `turnkey`, `cdp` (preview), `safe-allowance`, `safe-propose`, `safe-roles` (preview) |
| `LEEWAY_PRIVY_APP_ID`, `LEEWAY_PRIVY_APP_SECRET`, `LEEWAY_PRIVY_WALLET_ID` | privy | app id, app secret (credential), wallet id |
| `LEEWAY_PRIVY_AUTHORIZATION_KEY` | privy | `wallet-auth:<base64 PKCS#8 P-256>` (credential), when the wallet has an owner |
| `LEEWAY_PRIVY_BROADCAST` | privy | `leeway` (default: Privy signs, Leeway checks and broadcasts) or `privy` |
| `LEEWAY_PRIVY_API_URL` | privy | default `https://api.privy.io` |
| `LEEWAY_TURNKEY_ORGANIZATION_ID`, `LEEWAY_TURNKEY_SIGN_WITH` | turnkey | organization id, wallet account address |
| `LEEWAY_TURNKEY_API_PUBLIC_KEY`, `LEEWAY_TURNKEY_API_PRIVATE_KEY` | turnkey | API key pair (the private key is a credential) |
| `LEEWAY_TURNKEY_API_URL` | turnkey | default `https://api.turnkey.com` |
| `LEEWAY_CDP_API_KEY_ID`, `LEEWAY_CDP_API_KEY_SECRET` | cdp | Secret API key id and secret (credential): base64 Ed25519 (64 bytes) or an EC P-256 PEM |
| `LEEWAY_CDP_WALLET_SECRET` | cdp | wallet secret (credential): base64 DER PKCS#8 P-256 |
| `LEEWAY_CDP_ACCOUNT` | cdp | the EVM account: its 0x address or its name |
| `LEEWAY_CDP_BROADCAST` | cdp | `leeway` (default: CDP signs, Leeway checks and broadcasts) or `cdp` |
| `LEEWAY_CDP_API_URL` | cdp | default `https://api.cdp.coinbase.com/platform` |
| `LEEWAY_SAFE_ADDRESS`, `LEEWAY_SAFE_CHAIN` | safe-* | the Safe and its chain |
| `LEEWAY_SAFE_KEY_SIGNER` | safe-* | `local` (default), `privy` or `turnkey`: the delegate / proposer key |
| `LEEWAY_SAFE_ALLOWANCE_MODULE` | safe-allowance | module address, where no official deployment is pinned |
| `LEEWAY_SAFE_API_KEY` | safe-propose | Safe API key (credential), required for `api.safe.global` |
| `LEEWAY_SAFE_TX_SERVICE_URL` | safe-propose | your own Transaction Service, ending in `/api` |
| `LEEWAY_SAFE_ROLES_MODIFIER` | safe-roles | the Zodiac Roles modifier enabled on the Safe |
| `LEEWAY_SAFE_ROLE_KEY` | safe-roles | the role: its label (1 to 31 characters, never starting with `0x`, encoded as the Roles SDK does) or the full bytes32 key (0x + 64 hex) |

## Sources

Read on 2026-12-04:

- Privy API reference: `eth_signTransaction`, `eth_sendTransaction`, `eth_signTypedData_v4` (docs.privy.io/api-reference/wallets/ethereum/…), create wallet and create policy (`/v1/wallets`, `/v1/policies`), authorization signatures (docs.privy.io/controls/authorization-keys/using-owners/sign/direct-implementation), policies overview and Ethereum examples (docs.privy.io/controls/policies/…). SDK: `@privy-io/node` 0.42.0 (`@privy-io/server-auth` is deprecated).
- Turnkey API reference: `sign_transaction`, `sign_raw_payload`, `get_activity` (docs.turnkey.com/api-reference/…), stamps (docs.turnkey.com/developer-reference/api-overview/stamps), policy language and Ethereum examples (docs.turnkey.com/features/policies/language, docs.turnkey.com/concepts/policies/examples/ethereum). `@turnkey/api-key-stamper` source (`X-Stamp`, SHA-256, hex DER), `@turnkey/viem` source (EIP-712 payload, unsigned transaction without 0x). SDKs: `@turnkey/sdk-server` 8.11.0, `@turnkey/http` 6.9.0, `@turnkey/api-key-stamper` 0.6.20, `@turnkey/viem` 0.14.52.
- Safe: `AllowanceModule.sol` at tags `v0.1.0` and `allowance/v0.1.1` of safe-global/safe-modules (`executeAllowanceTransfer`, empty signature means `msg.sender`, `getTokenAllowance`); deployments from safe-global/safe-modules-deployments (`allowance-module/v0.1.0`, `v0.1.1`); `@safe-global/api-kit` 5.0.4 (hosted service URL and short names, Bearer API key, `proposeTransaction`, `getTransaction`, `getPendingTransactions`); `@safe-global/protocol-kit` 8.0.13 (SafeTx EIP-712 types and domain); help.safe.global (proposers); docs.safe.global/core-api/how-to-use-api-keys.
- Zodiac Roles (read on 2026-12-06): Roles v2 in `zodiaceco/zodiac-modifier-roles-v2` (`Roles.sol`: `execTransactionWithRole`, `assignRoles`, `setDefaultRole`, `defaultRoles`; `Core.sol`: `roles` internal, `allowances` public; `PermissionChecker.sol`: `NoMembership`, `ConditionViolation(Status, bytes32)`; README deployments and the deprecated 2.1.0 mastercopy), Roles v3 (unreleased) in `gnosisguild/zodiac-modifier-roles` (`isMember`, `execTransactionWithSignature`), `zodiac-roles-sdk` 4.2.0. Details and versions: [design/signers-zodiac.md](design/signers-zodiac.md).

Coinbase Developer Platform (read on 2026-12-06, nothing live called): the CDP OpenAPI spec (`openapi.yaml` in github.com/coinbase/cdp-sdk, `info.version` 2.0.0: `getEvmAccount`, `getEvmAccountByName`, `signEvmTransaction`, `sendEvmTransaction`, `signEvmTypedData`, `getPolicyById`, the `Error` and `ErrorType` schemas, the policy criteria); docs.cdp.coinbase.com: `api-reference/v2/rest-api/evm-accounts/sign-transaction` and `…/send-transaction`, `api-reference/v2/authentication`, `api-reference/v2/idempotency`, `api-reference/v2/errors`, `api-reference/v2/rate-limits`, `server-wallets/v2/using-the-wallet-api/policies/overview`, `wallets/security-and-policies/policy-engine/simulate-policies`; `@coinbase/cdp-sdk` 1.64.0 source (`auth/utils/jwt.js`, `auth/utils/http.js`, `actions/evm/sendTransaction.js`). Details and the open points: [design/signers-e2e.md](design/signers-e2e.md#14-coinbase-developer-platform-server-wallet-v2).

Re-checked on 2026-12-06, endpoint by endpoint, against the same documentation sites (the Privy reference pages moved to `…/ethereum/eth-sign-transaction`, `eth-send-transaction`, `eth-signtypeddata-v4`; Turnkey's rate limits are at docs.turnkey.com/reference/rate-limits; Safe's Queue Service pages at docs.safe.global/core-api/safe-queue-service-*). Findings, drift and the code changes are in [design/signers-e2e.md](design/signers-e2e.md).

Leeway uses none of these SDKs: the requests are built with Node's crypto and viem (already a dependency), so the server's runtime dependencies stay at three.
