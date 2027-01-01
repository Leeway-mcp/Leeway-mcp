# Leeway Firewall

**A guardrail layer that sits in front of any wallet, separate from it.** Leeway Firewall is a local JSON-RPC proxy. You point a wallet's or an agent framework's RPC URL at it, and every request that moves value or signs runs through Leeway's policy engine before it reaches the real node. viem and ethers agents, Coinbase AgentKit wallets that broadcast through an RPC URL, a MetaMask custom network and server wallets with an RPC endpoint all work the same way. None of them has to be Leeway's own wallet.

```bash
npx leeway-mcp proxy --upstream https://base-sepolia-rpc.publicnode.com
# [leeway-firewall] listening on http://127.0.0.1:8545 · upstream https://base-sepolia-rpc.publicnode.com · chain base-sepolia (84532) · auth none (loopback only) · ...
```

Then use `http://127.0.0.1:8545` as the RPC URL. Reads go straight to the upstream. Sends and signatures get the same gate as Leeway's own `send_transaction` tool.

The proxy never holds a key and never re-signs anything. It can only **forward** a request unchanged or **refuse** it.

## What it does with each request

| Method | What the firewall does |
|---|---|
| `eth_sendTransaction`, `eth_signTransaction` | For when the upstream (a node or a wallet backend) holds the key. `from` is required. Only these fields are accepted, spelled exactly so: `from`, `to`, `value`, `data` / `input` (identical if both), `gas`, `gasPrice`, `maxFeePerGas`, `maxPriorityFeePerGas`, `nonce`, `chainId` (this chain), `type` (`0x0`, `0x1`, `0x2`) and `accessList`; quantities must be canonical hex (`0x0`, `0x1a`: no leading zeros). Any other field (`gasLimit`, blob fields, another spelling) is refused. An EIP-7702 delegation (`authorizationList`, or `type` `0x4` in any spelling) is refused with `-32041` before anything else is read, and the refusal names the delegate and the account ("EIP-7702 delegation: this lets 0x7a7a…7a7a (not a delegate Leeway knows) run code as your account 0xba1f…35f9, with full control of its funds, tokens and approvals"), and chain id 0 ("on every chain"); see [EIP-7702](#eip-7702-delegations). A call that grants an allowance or an operator right to a public executor that calls any contract for any caller (`approve`, `increaseAllowance`, Permit2 `approve` and `permit`, `setApprovalForAll(operator, true)`, also inside an account's `execute` or a Safe's `multiSend`) is refused with `-32041` before anything is simulated (1.13; [details](POLICY.md#pay-tos-that-are-never-paid)). For this rule a batch is read call by call, up to 4,096 calls; elsewhere a batch of more than 64 calls counts as undecodable and is held. A part of a call the decoder cannot read (nested more than four levels deep, or undecodable) is refused when that part's own calldata names such a contract. A revocation is not refused; `approve(spender, 0)` counts as one only on a token Leeway knows, since on an ERC-721 it approves token id 0. The transaction is simulated, then the strict contract-call check, policy and approval run, and only then is it forwarded. `eth_signTransaction` hands back a signed transaction that can be broadcast anywhere, so it counts as a spend too. |
| `eth_sendRawTransaction`, `eth_sendRawTransactionSync` | The signed transaction is decoded with viem and the sender is recovered from the signature. It then runs the same gate and is forwarded byte for byte, or refused. A transaction signed for another chain, one without a chain id (pre-EIP-155, replayable on any chain), a contract creation and an EIP-7702 set-code transaction (type `0x04`) are always refused. A type-4 refusal names the delegates and the accounts that signed the authorizations (recovered from the tuples), and says so when the transaction carries another account's signed delegation (a sponsor); an `0x04` envelope that does not decode is refused the same way. |
| `wallet_sendCalls` (EIP-5792) | Accepted fields: `version`, `id`, `chainId`, `from`, `calls` (each `to`, `value`, `data`), `atomicRequired` and an empty `capabilities`. `atomicRequired: false` and any capability are refused: the batch is decided as one, so it must run as one. A batch without `atomicRequired` is forwarded with `atomicRequired: true` (EIP-5792 2.0.0 requires the field): the wallet runs it as the bundle the firewall simulated, or refuses it (`5760`), never call by call. `chainId` is required and must be the chain the proxy guards. Only EIP-5792 2.x batches are forwarded: a `version` that is not 2.x is refused (a wallet on an earlier version ignores `atomicRequired`), and a batch without one is forwarded as `"2.0.0"`. `paymasterService` (ERC-7677) is refused with its reason: the app would choose the gas sponsor through its own URL, and the firewall does not trust or forward it for pricing; `auxiliaryFunds` likewise (funds the firewall cannot see). A call that carries an `authorizationList` is refused as a delegation. Every call is decoded. The batch is simulated in order in one block, and every call's calldata goes through the strict contract-call check. A hidden `approve` in the middle of a batch is found like a top-level one. |
| `eth_signTypedData_v4` (and `_v3`, `eth_signTypedData`) | The typed data is validated against its own `types` first and refused when it is malformed: a member other than `types`, `primaryType`, `domain`, `message`; a domain that does not match `EIP712Domain`; a message field that is missing or not declared; an `address` that is not a 0x address with 40 hex digits (no ENS names, no missing prefix, a valid checksum when mixed case); a `bool` that is not a JSON boolean (a DAI permit's `allowed: "false"` is refused); an integer that is out of range or not a safe JSON number, a decimal string without sign or leading zeros, or 0x hex; wrongly sized bytes. viem checks and hashes it as a second reader. Then it is decoded. EIP-2612 and DAI `Permit` and every Permit2 type (`PermitSingle`, `PermitBatch`, `PermitTransferFrom`, witness variants) are allowance grants: they always need a human, whatever the amount (0 included), and the spender is checked against the deny list; one whose spender is a public executor that calls any contract for any caller (Multicall3 and the other multicalls, Safe's MultiSendCallOnly, the forwarder) is refused with `-32041` and not forwarded (1.14.0), since anyone can make that spender use it. Typed data the firewall does not decode whose `spender`, `operator` or delegation field (`manager`, `authorized`, `delegatee`, `masterContract`, `relayer`, `delegate`) names such a contract at any depth up to 64 levels (for example `PermitForAll(owner, operator, …)`) is refused the same way (1.14.0), not held as "cannot decode"; a struct whose `approved`, `isAllowed` or `isAuthorized` flags are all `false`, with no amount-like field and no `allowed` flag other than `false`, is a revocation and is not refused for it; an ERC-721 `Permit(spender, tokenId, …)` is shown as an ERC-721 permit with its token id. Seaport and other marketplace orders always need a human. An x402 `upto` payment (a Permit2 `PermitWitnessTransferFrom` whose spender is the x402 upto proxy) names its recipient, `witness.to`, in the approval, and is a party for the deny list and rules; one whose `witness.to` is never a payee is refused with `-32041` and not forwarded (1.14.0). A `TransferWithAuthorization` whose `to` is never a payee is refused with `-32041` and not forwarded (1.14.0): every low address `0x0` to `0xffff`, `0x…dEaD`, the exact vanity burn, Permit2, the x402 upto proxy, Circle's GatewayWallet, every pinned stablecoin contract and every public executor contract (Multicall3 and the others in the table), on every chain ([the list](POLICY.md#pay-tos-that-are-never-paid)), as `x402_pay` refuses them. A `ReceiveWithAuthorization` whose `to` is one of them is refused the same way, except Circle's GatewayWallet, which submits its own deposits. Otherwise an EIP-3009 `TransferWithAuthorization` (or `ReceiveWithAuthorization`) of a known stablecoin is a priced spend under the normal limits; its validity window is read and shown in the summary, the details and the ledger memo ("valid until …"). It is a bearer authorization: counted against today's limits when it is signed, but usable by whoever holds it until `validBefore`, after a later tightening or a stop. So one that stays valid longer than `LEEWAY_PROXY_AUTH_MAX_SECONDS` from now (default 3600 s), one whose `validBefore` cannot be read, and one whose `validAfter` lies in the future (more than 5 minutes ahead of the proxy's clock) need a human. Typed data the firewall cannot decode needs a human (`LEEWAY_PROXY_TYPED_DATA=refuse` refuses it instead). A signature for another chain id always needs a human. An ERC-7710 `Delegation` (delegate, delegator, caveats) needs a human with the delegate named ("no caveats (no limit at all)" when there are none), and so does typed data shaped like an EIP-7702 authorization (`{chainId, address, nonce}`): an EIP-712 signature is not a 7702 delegation by itself, but a delegate contract may accept it as one; `LEEWAY_PROXY_TYPED_DATA=refuse` refuses both. |
| `personal_sign` | Needs a human by default (`LEEWAY_PROXY_PERSONAL_SIGN=refuse` refuses it). A signed message can be a login, an off-chain order or a permission. The approval shows the whole message when it has up to 160 characters, else its first 100 and last 50 characters and its length; the details carry its length and sha256, how many characters the summary leaves out, and its end. A message that is exactly an EIP-7702 authorization pre-image (`0x05 \|\| rlp([chainId, address, nonce])`) is refused with `-32041`, the delegate named: `personal_sign` adds its prefix, so the signature is not a delegation by itself, but no app needs these bytes signed except to get one. |
| `eth_sign` | Always refused. It signs a raw 32-byte hash, which can be a transaction, a permit or an EIP-7702 delegation (the authorization digest `keccak256(0x05 \|\| rlp([chainId, address, nonce]))` is such a hash). |
| Reads: an explicit list of `eth_*`, `net_*` and `web3_*` read methods (`eth_chainId`, `eth_blockNumber`, `eth_call`, `eth_estimateGas`, `eth_getBalance`, `eth_getCode`, `eth_getLogs`, `eth_getTransactionReceipt`, `eth_feeHistory`, `eth_simulateV1`, filters and subscriptions, ...: `READ_METHODS` in `server/src/firewall.js`), `debug_trace*`, `trace_*`, `txpool_*`, `ots_*`, `erigon_*`, `wallet_getCallsStatus`, `wallet_getCapabilities` | Passed through: the parsed params are re-serialised into a new request. An `eth_*` method that is not on the list is refused (`eth_decrypt` and `eth_getEncryptionPublicKey` use the node's key, `eth_cancelPrivateTransaction`, `eth_submitWork`, ...). |
| Everything else | Refused with `-32042`. This covers `personal_*` (node-held keys), `anvil_*` / `hardhat_*` / `evm_*` (impersonation, state rewrites), `eth_sendUserOperation`, `eth_sendBundle`, private-transaction methods, `wallet_switchEthereumChain` and unknown methods. Unknown is never passed through. `wallet_sendTransaction` is refused as `-32601` (method not found), never forwarded: viem retries a failed `eth_sendTransaction` of a JSON-RPC account with it, and on "method not found" reports the original error (the firewall's or the upstream's reason) instead of this refusal (1.14.0). Methods that would sign an EIP-7702 authorization (`eth_signAuthorization`, `wallet_signAuthorization` and similar non-standard names) and ERC-7715 permission requests (`wallet_requestExecutionPermissions`, the older `wallet_grantPermissions`) are refused with their own reason. |

### EIP-7702 delegations

An EIP-7702 authorization ([EIP-7702](https://eips.ethereum.org/EIPS/eip-7702), Final) is a signature over `keccak256(0x05 || rlp([chainId, address, nonce]))`. Once any transaction includes it (the transaction's sender pays, so a sponsor can submit someone else's signed tuple), the account's code becomes a pointer to `address`, and every call to the account runs that code with the account's balance, tokens and approvals. Chain id 0 makes it valid on every chain. The EIP itself asks wallets not to offer an interface for app-suggested delegations. So the firewall never forwards one, in any form:

| Request | Outcome |
|---|---|
| `eth_sendTransaction` / `eth_signTransaction` with `authorizationList` or `type` `0x4`; a `wallet_sendCalls` call with `authorizationList` | `-32041`, the delegate, the account and chain id 0 named |
| `eth_sendRawTransaction(_Sync)` of a type-4 transaction | `-32041`, the delegates and the signing accounts (recovered from the tuples) named; a sponsor carrying another account's delegation is called out |
| `eth_sign` (any hash, the authorization digest included) | `-32041` |
| `personal_sign` of the pre-image `0x05 \|\| rlp([...])` | `-32041`, the delegate named |
| `eth_signAuthorization`, `wallet_signAuthorization` (non-standard) | `-32042` |
| Typed data: ERC-7710 `Delegation`, or shaped like a 7702 tuple | needs a human, the delegate named (`LEEWAY_PROXY_TYPED_DATA=refuse`: refused); a tuple that names two different delegates (`address` and `contractAddress`) is refused outright |

The refusal is stricter than a human decision on purpose: the simulation cannot run a call with the delegation in place, so an owner approving it would approve something nobody checked. The owner makes or removes a delegation in the wallet itself. A wallet whose `atomic` capability is `ready` (MetaMask, for one) may upgrade the account to its own delegate when it runs a `wallet_sendCalls` batch; that upgrade is the wallet's, decided in the wallet's own prompt, and the firewall does not see it. The agent's own signing paths (MCP `send_transaction`, the signers) never sign an authorization: Privy and Turnkey transactions carrying one are refused before broadcast (`verifySignedTransaction`), and the AgentKit adapter's `guardWalletProvider` refuses `signAuthorization`. Tests: `server/test/eip7702-5792.js`.

### What is forwarded

The firewall never forwards the client's JSON. Upstreams read JSON in different ways (Go's `encoding/json`, used by geth-based nodes and many wallet backends, matches object keys case-insensitively and takes the last occurrence), so:

- The request body is parsed strictly: two keys in one object that are equal, or equal up to case (including the Unicode forms Go folds, such as `ſ` for `s`), at any depth, are refused as a whole (`-32600`), as is a `__proto__` key. Nothing is forwarded.
- A request object may only have `jsonrpc` (`"2.0"`), `id`, `method`, `params` and the `leeway` approval member.
- What goes upstream is a new object `{ "jsonrpc": "2.0", "id", "method", "params" }`. For the methods the firewall evaluates, `params` is rebuilt from the validated fields only (transactions, batch calls, canonical typed-data JSON with `EIP712Domain` included); a raw signed transaction is forwarded byte for byte. For reads, the parsed params are re-serialised.

### Signatures and the policy file

Signatures carry an action context, so policy-file rules apply to them: an EIP-3009 authorization is a `transfer` (chain of its domain, the token as asset); a Permit, DAI permit or Permit2 is a `permit` (chain, token, verifying contract); `personal_sign`, marketplace orders and typed data the firewall cannot decode are a `signature`. A rule like `{ "when": { "action": "permit" }, "effect": "deny" }` refuses every permit through the firewall. See [POLICY.md](POLICY.md).

A signature that moves value but names no counterparty (no `to`) needs a human whenever an allowlist or denylist is set.

The policy path is the one `send_transaction` uses (`server/src/execute.js` `guardCalls` and `gate`, `server/src/onchain.js` `simulateTx`, `server/src/contracts.js` `contractCallCheck`, `server/src/policy.js`):

- **Simulation on live state** (`eth_simulateV1` with transfer tracing), through Leeway's RPC for the chain. A transaction that reverts or is `DO_NOT_SIGN` is refused. One that could not be simulated is refused too: an unchecked transaction is never forwarded.
- **Limits:** per-transaction, daily, hard cap, per-counterparty budgets, allow and deny lists. Velocity limits apply as well: every forwarded transaction counts toward `LEEWAY_MAX_TX_PER_HOUR`, $0 calls included.
- **Strict contract calls:** calldata to a contract that is not on `LEEWAY_CONTRACT_ALLOWLIST` needs a human.
- **Account and authority rules:** allowances, operator rights and ownership, admin, role or upgrade changes always need a human, also inside batches and execution wrappers. Calldata to the sending account itself, and to an ERC-4337 EntryPoint when the sender has code, is refused outright.
- **Reputation:** flagged counterparties are denied. Reputation that cannot be read means a human decides.
- **Reservation:** an allowed request is reserved under the cross-process ledger lock right before it is forwarded, so parallel requests cannot overrun the daily limit together.
- **The ledger:** every forwarded spend, $0 included, is recorded in the hash-chained ledger with `firewall <method> <tx hash> on <chain> from <sender> (client <name>)` as its memo.

The firewall shares the policy, ledger, approvals, grants and owner key with the Leeway MCP server running as the same user. Limits are one budget for both. A spend grant the owner makes from a firewall approval in Telegram covers that counterparty for both.

## Approvals

When a request needs a human, the firewall parks it and answers with a JSON-RPC error. Nothing is forwarded.

```json
{
  "jsonrpc": "2.0", "id": 7,
  "error": {
    "code": -32040,
    "message": "Leeway Firewall: needs owner approval (above per-transaction limit of $5). approval_id 5AA3C09CC49497A1",
    "data": {
      "leeway": "needs_approval",
      "approval_id": "5AA3C09CC49497A1",
      "reason": "above per-transaction limit of $5",
      "reasons": ["above per-transaction limit of $5"],
      "expires_at": "2026-12-04T10:22:24.066Z",
      "next": "Ask the owner to approve (...). Then send the same request again: ...",
      "simulation": { "verdict": "NEEDS_APPROVAL", "value_out_usd": 9, "warnings": [] }
    }
  }
}
```

The owner approves the way they approve any other Leeway request: Telegram, `npx leeway-mcp approve <id>` (with the owner passphrase when an owner key is configured), or the admin endpoint. The client then sends **the same request again**, in one of three ways:

1. **Unchanged.** An approved, unused approval whose parameters match the request exactly is used automatically. This is the way for clients that cannot add headers, such as AgentKit.
2. **With the header** `X-Leeway-Approval: <approval_id>`. This works for single requests, not batches.
3. **With a member in the JSON-RPC request object:** `{"jsonrpc":"2.0","id":7,"method":"eth_sendTransaction","params":[...],"leeway":{"approval_id":"5AA3C09CC49497A1"}}`. This works in batches too. The `leeway` member is stripped before the request is forwarded.

An approval covers one exact request, once, within its use window (`LEEWAY_APPROVAL_USE_MIN`):

| Request | What the approval is bound to |
|---|---|
| `eth_sendTransaction` / `eth_signTransaction` | Chain, method, `from`, `to`, `data` and `value`. Gas, fees and nonce are left to the upstream. |
| `eth_sendRawTransaction` | The keccak-256 of the exact signed bytes. Re-signing with new fees or a new nonce makes a different transaction that needs its own approval. Keep the signed hex and send the same bytes again (see the snippets). |
| `wallet_sendCalls` | Chain, `from` and every call's `to`, `data` and `value`, in order. |
| Signatures | Method, `from` and a hash of the canonical typed data (or of the message). |

A deny (deny list, flagged counterparty, hard cap, allow list) holds even with an approval.

### Idempotency keys

A client that loses the answer to a send (a timeout, a dropped connection, its own crash) cannot know whether the firewall forwarded it. Since 1.0.1 a send (`eth_sendTransaction`, `eth_signTransaction`, `eth_sendRawTransaction`, `wallet_sendCalls`) may carry a key: the header `X-Leeway-Idempotency-Key: <key>` (single requests only; on a batch body the header is refused with `-32600`, never dropped), or `"leeway": {"idempotency_key": "<key>"}` in the request object (batches too; `approval_id` may sit next to it). 1 to 128 characters, letters, digits, `_ . : -`, one key per intended send.

- The decision and the forward run **once per key** (scoped to the agent in multi-agent mode and to the client token's name). The outcome is recorded the moment the upstream answers, **before** the ledger write: if the ledger cannot be written afterwards the record is flagged `ledger_write_failed` (`leeway-mcp doctor` reports the gap), the client still gets the hash, and the key keeps answering with it. If the record itself cannot be completed (the store locked or unwritable), the ledger entry is still written, the ledger gets `idempotency_commit_failed`, and the key stays refused as outcome unknown: it is never forwarded again.
- The same request with the same key again gets the recorded answer (the transaction hash, the signed transaction of an `eth_signTransaction`, the call bundle of a `wallet_sendCalls`, the upstream's error, or the `-32040` with the **same approval id**), the result exactly as the first answer had it (kept whole up to 256 Ki characters; a larger result is kept only as its SHA-256 and its replay is `-32050` "outcome retained only as a hash", never a success with other data), with the response header `X-Leeway-Idempotency: replayed` and, on errors, `data.idempotency: {state: "replayed"}`; nothing is forwarded again. Presenting the approval id with the same key forwards the approved request once; asked again, it is replayed.
- Refused, never "nothing was forwarded": the same key with other parameters (`-32041`, `data.idempotency.state: "conflict"`); a key whose first request is still running (`"in_flight"`) or was left running by a process that is gone, or for longer than 15 minutes (`"unknown"`); a record that cannot be read, or a key whose record is missing while an interrupted write left its `.tmp` or `.bak` (`"store_unreadable"`); a scope at its quota (`"store_full"`). A first request that failed with an error after it may have been forwarded is replayed as `-32050` "outcome unknown". All of these are recorded in the ledger (`idempotency_refused`) and mean: check the ledger or the chain, then use a new key.
- An `eth_sendRawTransaction` key binds to the canonical unsigned transaction (chain, sender, recipient, value, calldata, nonce, gas, fees): a deterministic re-sign of the same transaction is the same request, other fees are another one (the approval stays bound to the exact signed bytes). `leeway_idempotency` with params `["<key>"]` returns what the caller's own scope recorded under a key (`state`, `approval_id`, the compact `outcome`) or `null`, read-only and never forwarded, so a client can ask before it signs again. `GET /health` answers `idempotency_keys: true` from 1.0.1 on: the adapters send a key again only to a firewall that says so.
- Records live in the `idempotency/` folder next to `approvals.json` (one file per key, mode 0600; a write goes to a `.tmp`, copies the live version to `.bak` and replaces the live file in one rename, so the live record is never moved away), shared with the MCP server: 24 hours after they finished, 7 days with a transaction hash, a kept firewall answer or an unknown outcome, open-ended while running or parked. Nothing un-expired is ever evicted for room: a scope holding 1 000 records gets `store_full` for new keys until its own records expire (a ledger event, a `doctor` warning). Once the store holds 5 000 records, a scope holding its share (5 000 divided by the scopes present) or more is refused too, even below its own quota; every scope keeps 50 keys that a full store never takes away, so other agents filling the store never lock a new or quiet agent out. The quota is checked from cached counts (a full scope is refused without a scan or a wait), and expiry passes run at most once a minute. The store is bounded by about 5 000 records plus 50 per scope (scopes are the configured agents and clients); a record keeps at most 256 Ki characters of result, so a store of large results can take a few GB of disk. A send whose answer could not be recorded under its key is answered all the same; an error after a forward whose record could not be written is `-32050` "outcome unknown", never "nothing was forwarded". Signature requests ignore the key.

### Error codes

| Code | Meaning |
|---|---|
| `-32040` | Parked: needs owner approval. `data.approval_id`, `data.reason` |
| `-32041` | Refused by policy or by the firewall's rules. `data.reason` and the message carry the real reason (for a policy deny: `DO_NOT_SIGN: policy denied: <reasons>`). Every refusal by the policy, the firewall's rules or the simulation's verdict (`WILL_REVERT`, `DO_NOT_SIGN`: from 1.14.0, with the simulation's reason, which the message quotes too) is recorded in the ledger as `policy_denied` (with the client and agent), so spend radar (`denial_burst`) and the circuit breaker count it. A call the simulation says would revert is the exception: it is recorded with `verdict: "WILL_REVERT"` and counts for neither. While spending is stopped, the simulation still runs first: a request it refuses gets the simulation's reason and is recorded as above (a drainer pattern then counts for radar and the breaker, a revert does not); every other request is refused as stopped and not recorded, because the stop itself is in the ledger |
| `-32042` | The method is not allowed through the firewall |
| `-32050` | The upstream did not answer, or answered without a JSON-RPC response |
| `-32001` | Unauthorized (HTTP 401): token missing or wrong |
| `-32602` | Invalid params for an intercepted method (for example, no `from`) |

An error the upstream returns (a revert, insufficient funds, a nonce problem) is passed back unchanged. In that case the reservation is released, because nothing was sent.

## Binding, tokens and browsers

- **Loopback by default.** The proxy binds `127.0.0.1:8545`. Without a token, any local process can use it, which is what a local agent needs.
- **A non-loopback bind needs a token.** `--host 0.0.0.0` (or any other non-loopback address) is refused unless `LEEWAY_PROXY_TOKEN` or `LEEWAY_PROXY_CLIENT_TOKENS` is set. Every token needs 16+ characters. A proxy token equal to `LEEWAY_ADMIN_TOKEN` or `LEEWAY_HTTP_TOKEN` is refused. The proxy has no TLS, so put a TLS reverse proxy in front of anything that leaves the machine.
- **Per-client tokens.** `LEEWAY_PROXY_CLIENT_TOKENS="trader=<token>,research=<token>"` gives each agent its own token. The client name, never the token, appears in the log, the approval message and the ledger memo. Clients send `Authorization: Bearer <token>`. A client that only takes a URL can put the token in it as HTTP Basic credentials, `http://agent:<token>@127.0.0.1:8545` (since 1.14.0; the user name is ignored; viem and other HTTP clients send them as `Authorization: Basic`), or in the URL path, `http://127.0.0.1:8545/<token>`. viem prints the transport URL in its error messages: a path token always appears there; URL credentials are stripped by viem 2.57.17 (Leeway's) but printed by older releases such as 2.47.4, the one `@coinbase/agentkit` 0.11.0 pins (the AgentKit adapter's `leewayAgentKitActions` masks them in what the model reads). Wrong tokens are throttled per address (20 a minute).
- **Browsers.** Requests that carry an `Origin` header are refused unless that origin is listed in `LEEWAY_PROXY_ALLOWED_ORIGINS`. `Content-Type` must be `application/json`, so a web page cannot send a "simple" cross-site POST. On a loopback bind the `Host` header must name a loopback address, which blocks DNS rebinding. To use the proxy as a MetaMask custom network, list the extension's origin, for example `LEEWAY_PROXY_ALLOWED_ORIGINS=chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn`.
- **No loops.** At start, an upstream that resolves to this machine on the proxy's own port is refused. Every forwarded request carries a random per-process hop marker. If the upstream sends a request back to the proxy (through another hop), the proxy refuses to start.
- **The upstream must match.** At start the proxy asks the upstream for `eth_chainId`. The answer must match `--chain` when one is given, and must be a chain Leeway supports. Otherwise the proxy refuses to start. From 1.14.0 the proxy answers `eth_chainId` and `net_version` itself, with the chain it guards, and names that chain id in every `eth_sendTransaction` / `eth_signTransaction` it forwards when the client left it out, so what the upstream signs is valid only on the guarded chain.
- **It says what it is.** Every answer, JSON-RPC and `GET /health`, carries an `x-leeway-firewall: <version>` header. The adapters (`leeway-mcp/adapters/firewall`, [ADAPTERS.md](ADAPTERS.md)) refuse any answer without it, so a plain node at the configured URL is never mistaken for the firewall.
- **No secrets in logs.** The log line, `doctor` and errors show the upstream as scheme and host only, because API keys live in the path, query or userinfo. Tokens are never printed, and `doctor` masks them.

## Multi-agent mode

The start line says `auth agent tokens required` in this mode.

With an agent registry (`LEEWAY_AGENTS` or `LEEWAY_AGENTS_FILE`, see [MULTI_AGENT.md](MULTI_AGENT.md)) every firewall client is one registered agent: it authenticates with its own agent token (`Authorization: Bearer <agent token>`, HTTP Basic `http://agent:<agent token>@host:port`, or `http://host:port/<agent token>`), always, even on loopback. The shared proxy tokens (`LEEWAY_PROXY_TOKEN`, `LEEWAY_PROXY_CLIENT_TOKENS`) are refused in this mode. Each request is evaluated against that agent's own limits and the treasury's, a parked request creates an approval bound to that agent (only it can use the approval, also when the identical request is resent), and its ledger entries carry the agent id. Without a registry, `LEEWAY_AGENT_ID` labels the firewall's ledger entries.

## Same checks as `send_transaction`

The firewall runs `execute.js` `guardCalls` / `gate`, so the 0.7.5 hardening applies to proxied traffic as well: value that leaves any account of the wrapper chain (a Safe or smart account the client calls `execute`, `executeBatch` or `execTransaction` on) counts toward the limits and its recipients go through the denylist and reputation checks, and calls an allowlisted account makes to other contracts follow the strict contract rule. From 1.14.0 the denylist also refuses a listed address the calldata of a proxied transaction or batch names, though nothing moves to it, and with `LEEWAY_ALLOWLIST_PARTIES=on` the addresses the calldata names are parties of the spend ([POLICY.md](POLICY.md#the-allowlist-and-the-parties-of-a-spend), "Addresses the calldata names"). Spend radar records refused and parked proxy requests, the policy file and the radar pause apply, and intent mandates never cover firewall traffic.

## Configuration

| Setting | Default | Meaning | In `config.env` (untrusted) |
|---|---|---|---|
| `--upstream` / `LEEWAY_PROXY_UPSTREAM` | (required) | The real RPC URL (http or https) | ignored: environment only |
| `--port` / `LEEWAY_PROXY_PORT` | `8545` | Listen port | fills in when the environment leaves it unset |
| `--host` / `LEEWAY_PROXY_HOST` | `127.0.0.1` | Bind address. Non-loopback needs a token | ignored: environment only |
| `--chain` / `LEEWAY_PROXY_CHAIN` | from the upstream | Expected chain (`base`, `base-sepolia`, ...). The upstream must serve it | fills in (only adds a constraint) |
| `LEEWAY_PROXY_TOKEN` | (empty) | Shared client token, 16+ characters | ignored: environment only |
| `LEEWAY_PROXY_CLIENT_TOKENS` | (empty) | `name=token,name=token`: per-client tokens | ignored: environment only |
| `LEEWAY_PROXY_ALLOWED_ORIGINS` | (empty) | Browser origins allowed to call the proxy | ignored: environment only |
| `LEEWAY_PROXY_PERSONAL_SIGN` | `approve` | `approve` (a human decides) or `refuse` | can only move to `refuse` |
| `LEEWAY_PROXY_TYPED_DATA` | `approve` | Typed data the firewall cannot decode: `approve` or `refuse` | can only move to `refuse` |
| `LEEWAY_PROXY_AUTH_MAX_SECONDS` | `3600` | How long (seconds from now, 1 to 2592000) an EIP-3009 transfer authorization may stay valid and still be signed without a human | can only be lowered |

An invalid signature mode or `LEEWAY_PROXY_AUTH_MAX_SECONDS` stops the proxy and every other command, like any other invalid setting. Limits, lists, the contract allowlist, approvals, the owner key and state paths are the normal Leeway settings ([README](../README.md#security-model)).

`leeway-mcp doctor` shows the proxy settings, any problem with them, and whether a proxy is running on the configured port (`GET /health`, which returns no secrets).

## Integration

Start the proxy, then point the client's transport at it. Use the chain the upstream serves.

> **The firewall must be the only RPC in the send path.** Never put it inside viem `fallback()`, ethers `FallbackProvider`, or any retry or rotation wrapper with another RPC. On a refusal (`-32041`) or a hold (`-32040`), those try the next URL, and the next URL broadcasts the transaction the firewall stopped (for a JSON-RPC account, the next node signs it). Check at start-up: `walletClient.transport.type !== 'fallback'` (viem), `!(provider instanceof FallbackProvider)` (ethers).

### viem

```ts
import { createWalletClient, http, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';

const transport = http('http://127.0.0.1:8545', {
  // only when the proxy has tokens:
  fetchOptions: { headers: { Authorization: `Bearer ${process.env.LEEWAY_PROXY_TOKEN}` } },
});
const wallet = createWalletClient({ account: privateKeyToAccount(process.env.AGENT_KEY), chain: baseSepolia, transport });

// Sign once and keep the bytes: the approval of a raw transaction is bound to them.
const request = await wallet.prepareTransactionRequest({ to: '0x1234…', value: parseEther('0.001') });
const serializedTransaction = await wallet.signTransaction(request);
try {
  await wallet.sendRawTransaction({ serializedTransaction });
} catch (e) {
  const parked = e.walk?.((x) => x?.code === -32040);
  if (parked) {
    console.log('waiting for the owner:', parked.data?.approval_id, parked.data?.reason);
    // after the owner approves: send the SAME bytes again
    // await wallet.sendRawTransaction({ serializedTransaction });
  } else throw e;
}
```

When the upstream holds the key (a node with a managed account, or a wallet backend), use `account: '0x…'` (a JSON-RPC account) and `wallet.sendTransaction(...)`. The firewall then sees `eth_sendTransaction`, and a plain retry with the same `to`, `value` and `data` matches the approval.

### ethers v6

```js
import { JsonRpcProvider, FetchRequest, Wallet, parseEther } from 'ethers';

const req = new FetchRequest('http://127.0.0.1:8545');
if (process.env.LEEWAY_PROXY_TOKEN) req.setHeader('Authorization', `Bearer ${process.env.LEEWAY_PROXY_TOKEN}`);
const provider = new JsonRpcProvider(req, 84532, { staticNetwork: true });
const wallet = new Wallet(process.env.AGENT_KEY, provider);

const signed = await wallet.signTransaction(await wallet.populateTransaction({ to: '0x1234…', value: parseEther('0.001') }));
try {
  await provider.broadcastTransaction(signed);
} catch (e) {
  const err = e.error ?? e.info?.error;
  if (err?.code === -32040) console.log('waiting for the owner:', err.data?.approval_id, err.data?.reason);
  else throw e;
  // after the owner approves: await provider.broadcastTransaction(signed);
}
```

For a URL-only setup, put the token in the path: `new JsonRpcProvider('http://127.0.0.1:8545/<token>')`.

### Coinbase AgentKit

Give AgentKit a wallet provider that broadcasts through an RPC URL, and set that URL to the proxy.

TypeScript, with the viem wallet provider:

```ts
import { AgentKit, ViemWalletProvider } from '@coinbase/agentkit';
import { createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';

const client = createWalletClient({ account: privateKeyToAccount(process.env.AGENT_KEY), chain: baseSepolia, transport: http('http://127.0.0.1:8545') });
const agentkit = await AgentKit.from({ walletProvider: new ViemWalletProvider(client) });
```

Python, with the eth-account wallet provider (check the option names of your AgentKit version):

```python
from coinbase_agentkit import AgentKit, AgentKitConfig, EthAccountWalletProvider, EthAccountWalletProviderConfig
from eth_account import Account

provider = EthAccountWalletProvider(EthAccountWalletProviderConfig(
    account=Account.from_key(os.environ["AGENT_KEY"]), chain_id="84532", rpc_url="http://127.0.0.1:8545"))
agentkit = AgentKit(AgentKitConfig(wallet_provider=provider))
```

A parked action shows up as a failed tool call. Its error message carries the approval id and the reason. The agent can retry the action after the owner approves. A raw transaction approval is bound to the exact signed bytes, though, and AgentKit re-signs on a retry (new gas and fees). Approve those with a spend grant for the counterparty (Telegram "Approve + grant", or `leeway-mcp grant`), or keep amounts under your limits. Wallet providers that sign and send through a hosted API, such as CDP server wallets, do not send through your RPC URL, so the firewall does not see them. Set AgentKit's `rpcUrl` (or `RPC_URL`) to the firewall too, with the token as Basic credentials (`http://agent:<token>@127.0.0.1:8545`): `ViemWalletProvider` estimates fees and gas and waits for receipts on a separate public client that otherwise uses the chain's public RPC. Which AgentKit, CDP and Wallet MCP modes the firewall can and cannot see, the sign-only CDP path, and an offline example: [GUARD_COINBASE_AGENTKIT.md](GUARD_COINBASE_AGENTKIT.md).

### MetaMask (custom network)

Add a network with the RPC URL `http://127.0.0.1:8545` and the upstream's chain id, and list MetaMask's extension origin in `LEEWAY_PROXY_ALLOWED_ORIGINS`. MetaMask signs locally and sends `eth_sendRawTransaction`, which the firewall evaluates. A parked transaction shows in MetaMask as a failed send with the firewall's message. Signature requests (`personal_sign`, typed data) are handled inside MetaMask and never reach an RPC, so the firewall does not see them. Leeway Guard (the browser extension) covers those.

## Threat model and limits

**What it protects against.** Prompt injection, a confused or looping agent, a malicious dApp or plugin, and a tool that builds the wrong transaction. In each case the firewall stops a bad request **that goes through it**: an over-limit transfer, a drainer approval hidden in a batch, a Permit2 signature for an attacker, an ownership change, or a loop of small spends. The limits, approvals and ledger work the same as in Leeway's own wallet.

**What it does not protect against, and how to close the gap.**

1. **It only sees the traffic that goes through it, and only when it is the sole route.** A viem `fallback()` or ethers `FallbackProvider` that lists another RPC next to the firewall re-sends a refused or held transaction there (see [Integration](#integration)). An agent that holds its own private key can sign a transaction and send it to any other RPC, or to a public mempool, and the firewall never sees it. The firewall is a real boundary only when the agent cannot reach the network another way, or cannot sign on its own:
   - **Isolate the agent.** Run it in a container or VM whose only network route is the proxy, for example a Docker network marked `internal` (no route out) that the agent and the proxy share, with only the proxy also attached to a network that reaches the upstream.
   - **Keep the key behind the proxy.** The upstream holds the key (a node with a managed account, a wallet backend, a remote signer) and the agent only sends `eth_sendTransaction`. The agent never sees a key it could use elsewhere. Protect that upstream's credentials from the agent too. [SIDECAR.md](SIDECAR.md) does both in one compose file, with Leeway's own `signer-rpc` as the upstream that holds the key.
   - Without either, treat the firewall as a seatbelt against mistakes and injected instructions, not against an agent that is actively trying to get around it.
2. **The same OS user can change it.** As with the MCP server, a process running as the same OS user as the proxy can edit the ledger and approvals, change `LEEWAY_*` settings and restart it, or approve its own requests when no owner key is set. Use an owner key, and run the proxy as a separate OS user or in its own container (threat model L2).
3. **Simulation trusts its data sources.** The firewall simulates through Leeway's RPC for the chain, not through the upstream. It prices with DefiLlama and CoinGecko and reads reputation from GoPlus. A local fork or devnet upstream whose state differs from the real chain is simulated against the real chain (threat model L5).
4. **Fees.** On `eth_sendTransaction` / `eth_signTransaction` the upstream signs whatever fee fields it is given, so the fee fields a client sets (`gas`, `gasPrice`, `maxFeePerGas`, `maxPriorityFeePerGas`) are valued: their maximum, gas limit x fee cap, counts as native leaving the sender, priced like any outflow and counted against every limit (a field the client left out is the node's: twice the simulated gas and twice the current gas price). A request that sets none of them is valued without a fee, as before. For raw transactions the agent chose the gas limit and fee caps and holds the key, so it can already spend its gas balance anyway (item 1): their fee cap is not valued.
5. **Signatures beyond the decoders.** Only Permit, Permit2, marketplace orders, EIP-3009 and the shapes of ERC-7710 delegations and EIP-7702 tuples are understood. Every other typed-data signature and every `personal_sign` needs a human (or is refused), which is safe but can be noisy; one whose `spender`, `operator` or delegation field names a public executor that calls any contract for any caller is refused (1.14.0). `eth_sign` is always refused.
6. **Not covered yet:** ERC-4337 user operations (`eth_sendUserOperation` is refused), contract deployments (refused), EIP-7702 delegations (refused in every form the firewall sees; a delegation a wallet makes in its own UI, such as an upgrade while running a `wallet_sendCalls` batch, is not seen), and requests that never go to an RPC: hosted-API wallets, and signatures handled inside the wallet UI.
7. **No TLS.** It is meant for loopback. Expose it only behind a TLS reverse proxy, with tokens.

See also [THREAT_MODEL.md](THREAT_MODEL.md) §4.4.
