# Paid MCP tools: Leeway as the payer (preview)

Status: preview, off by default (`LEEWAY_PAID_MCP=preview`), on branch `feat/paid-mcp` from `next/1.1.0`. Target: 1.3.0. A first internal red team (AJ, 2026-12-09) found one P2 and seven P3 issues; the fixes are on this branch (see [Red team AJ fixes](#red-team-aj-fixes)). **The owner's release gate still applies: a hands-on review of the fixed branch before any release.**

Idea #6 of the ideas list: MCP servers have started to charge per tool call over x402. Agents then need a payer. Leeway becomes that payer, so every paid tool call goes through Leeway's limits, approvals and ledger, and the agent's process holds no key.

## 1. What exists today (read 2026-12-08)

### The x402 MCP transport

Spec: [`specs/transports-v2/mcp.md`](https://raw.githubusercontent.com/coinbase/x402/main/specs/transports-v2/mcp.md) in the x402 repo (now under the x402 Foundation, [x402-foundation/x402](https://github.com/x402-foundation/x402)).

| Step | Where |
|---|---|
| Payment required | A normal tool result with `isError: true`. The x402 v2 `PaymentRequired` is in `structuredContent` **and**, JSON-encoded, in `content[0].text` (both required, identical). Clients prefer `structuredContent` when it has `x402Version` and `accepts`. No JSON-RPC error, no HTTP 402. |
| Payment | The client repeats the same `tools/call` with the `PaymentPayload` (`x402Version`, `resource`, `accepted`, `payload`) in `params._meta["x402/payment"]`. |
| Settlement | A normal result; `result._meta["x402/payment-response"]` holds the `SettleResponse` (`success`, `transaction`, `network`, `payer`). |
| Failure | Invalid payment and failed settlement: again `isError: true` with a `PaymentRequired`; after a failed settlement the server omits the tool output. |
| Resource | `resource.url` is `mcp://tool/<name>` in the examples (no rule). |
| Not in the spec | Idempotency, retries, what a client should do when asked again after paying. |

The transport is x402 **v2 only**. Nothing is carried in an HTTP header: the payment is in the MCP request itself, so it works the same over stdio and Streamable HTTP (Cloudflare's server also accepts a `PAYMENT-SIGNATURE` / `X-PAYMENT` header on the HTTP transport, see below).

### `@x402/mcp` 2.33.0 (x402 Foundation): the reference client and server

npm [`@x402/mcp`](https://www.npmjs.com/package/@x402/mcp) (12.6k downloads in the week to 2026-12-07; depends on `@x402/core` ~2.33.0 and `@modelcontextprotocol/sdk` ^1.32.0). Docs: [CDP: MCP payments (buyer)](https://docs.cdp.coinbase.com/x402/buyer/mcp-payments.md), [CDP: MCP payments (seller)](https://docs.cdp.coinbase.com/x402/seller/mcp-payments). Types read from `dist/esm/index.d.mts` in `D:\leeway-tmp\paidmcp\src`.

- Client: `x402MCPClient` (also `wrapMCPClientWithPayment(client, paymentClient, options)`, `createx402MCPClient(config)`). `callTool(name, args)` calls once, reads a `PaymentRequired` from the result (`structuredContent`, then `content[0].text`) **or** from a thrown JSON-RPC error with code `402` or `-32042` (SEP-1036 URL elicitation; `error.data` or `error.data.x402`), then pays and calls again with `_meta["x402/payment"]`.
- **The payer hook:** `onPaymentRequired(hook)`. The hook gets `{ toolName, arguments, paymentRequired }` and returns `{ payment: PaymentPayload }` (used as is), `{ abort: true }`, or nothing (then the client's own `x402Client` signs, if `autoPayment` is on). Also `onBeforePayment`, `onAfterPayment` (sees the result and `SettleResponse`), and `onPaymentRequested` (a yes/no confirmation).
- The signer path it replaces: `x402Client` from `@x402/core/client` with `register(network, new ExactEvmScheme(account))` (a viem account, i.e. a key in the agent process). `SchemeNetworkClient.createPaymentPayload(version, requirements)` is the scheme-level hook; it sees the requirements but not which server or tool asked.
- **Corrective retry:** after a paid call, if the result is a new `PaymentRequired` and a `x402Client.onPaymentResponse` hook says "recovered", `callToolWithPayment` runs the hooks again with the **new** requirements and pays once more, inside the same `callTool`. A payer must treat this as "the server asks again" (see the threat model).
- Server: `createPaymentWrapper(resourceServer, { accepts, resource, hooks })` wraps a tool handler; answers with the spec's `isError` result; verifies, runs the tool, settles, attaches `x402/payment-response`.
- Default spend control in `x402Client`: `$1` per payment, default assets only (`spendControls`); `paymentRequirementsSelector` defaults to the server's `accepts[0]`.

### Cloudflare Agents SDK (`agents` 0.35.1, `agents/x402`)

npm [`agents`](https://www.npmjs.com/package/agents) (3.8M downloads a week, for the whole Agents SDK; the x402 part is one entry point, `agents/x402`). Docs: [Pay from Agents SDK](https://developers.cloudflare.com/agents/tools/payments/x402/pay-from-agents-sdk/), [Charge for MCP tools](https://developers.cloudflare.com/agents/x402/charge-for-mcp-tools/). Source read from `dist/mcp/client/x402.js`.

- Server: `withX402(server, { network, recipient, facilitator })` adds `paidTool(name, description, priceUSD, schema, annotations, cb)`. Its challenge is **not** the spec form: `isError: true`, the `PaymentRequired` in `result._meta["x402/error"]` (and as JSON text), `resource.url` = `x402://<name>`. It reads the payment from `_meta["x402/payment"]` **as a base64 string**, or from a `PAYMENT-SIGNATURE` / `X-PAYMENT` HTTP header. Scheme `exact` only; default facilitator `https://x402.org/facilitator`.
- Client: `withX402Client(client, { account, network, maxPaymentValue, confirmationCallback })` replaces `client.callTool` with `callTool(confirmationCallback | null, params)`. It registers `ExactEvmScheme` with the given `account` (a `ClientEvmSigner`: an address and `signTypedData`), caps a payment at `maxPaymentValue` (default 0.10 USDC), and with `null` as the callback **pays without asking**. There is no payload hook: the only places to plug in are the signer (`signTypedData`, which sees typed data but not the server or tool) and the yes/no callback.

### Others, for the record

- MPP over MCP: [`mppx` `McpClient.wrap`](https://mpp.dev/sdk/typescript/client/McpClient.wrap): challenges as JSON-RPC errors `-32042` / `-32043`, hooks `onPaymentRequired`, `authorize`, `funders`, `methods`. Leeway's MPP support is itself a preview over HTTP; MCP-borne MPP is out of scope here.
- Go and Rust x402 MCP libraries use the same `_meta` keys ([x402-avm/go/mcp](https://pkg.go.dev/github.com/GoPlausible/x402-avm/go/mcp), [r402-mcp](https://docs.rs/r402-mcp)).
- Small packages: `x402-mcp` (94 downloads a week), `mcpay` (176).

**Choice for the prototype:** `@x402/mcp`. It is the dedicated package, it follows the spec, and it has a real payer hook that sees the server's request (`onPaymentRequired`). Cloudflare's client has far more installs through the Agents SDK as a whole, but its only hook is a raw signer, which cannot bind a payment to a server or tool; Cloudflare-built **servers** are covered by the generic path below.

## 2. Where Leeway sits

Two placements were considered.

| | A. Client-side payer hook (chosen) | B. Leeway as a proxy MCP server in front of paid servers |
|---|---|---|
| Shape | The agent keeps its own MCP client and connection to the paid server. The `@x402/mcp` hook asks Leeway (`x402_mcp_pay`) for the payment and gets a `PaymentPayload` back. | The agent connects to Leeway, which connects to the paid servers, re-exports their tools and pays on the way through. |
| Who sees the 402 | Both: the client (from its call) and Leeway (from its own call, see "provenance"). | Leeway only. |
| Fit with the packages | Drops into `x402MCPClient.onPaymentRequired`; no change to how apps build clients. | Replaces the client side entirely; every server's tools, schemas, resources, prompts and notifications have to be proxied. |
| Key | In Leeway only. | In Leeway only. |
| Cost | One extra unpaid call per payment (Leeway's own price check). | A full MCP proxy (sessions, streaming, auth to the upstream, tool-name collisions). |

A is what the packages are built for and is small. B is the stronger isolation story (Leeway picks the server and the transport) and stays on the table for a later step; A's provenance rule gives most of B's guarantee for the payment itself.

### The flow (A)

```
agent ── tools/call weather ─────────────────────────────► paid MCP server
agent ◄─ isError + PaymentRequired (accepts) ───────────── paid MCP server
agent: x402MCPClient.onPaymentRequired → Leeway hook
  hook ── x402_mcp_pay {server_url, tool, arguments, accepts, idempotency_key} ──► Leeway
          Leeway ── tools/call weather (same arguments, no payment, own connection) ──► paid MCP server
          Leeway ◄─ PaymentRequired ─────────────────────────────────────────────── paid MCP server
          Leeway: options = server's answer ∩ client's accepts; pins; payX402 gate → sign
  hook ◄─ { status: authorized, result: PaymentPayload } or pending_approval / blocked
agent ── tools/call weather + _meta["x402/payment"] ─────► paid MCP server (verifies, runs, settles)
```

The hook never returns nothing: it returns the payment or throws `LeewayPaymentError` (parked with an approval id, refused). `withLeewayPayments()` also builds `x402MCPClient` with an `x402Client` that has **no scheme registered** and `autoPayment: false`, so `@x402/mcp` has nothing to fall back on.

### Code

| File | What |
|---|---|
| `server/src/paidmcp.js` | Flag, the server URL rules, Leeway's own price check (`probeTool`, its own MCP client over Streamable HTTP, redirects refused), the pins, `payMcpTool` (the `x402_mcp_pay` executor). |
| `server/src/paidmcp-core.js` | Reading the challenge from a result or a JSON-RPC error (spec form, Cloudflare form, `402` / `-32042`). Shared with the adapter; imports nothing of Leeway's state. |
| `server/src/execute.js` | One addition to `payX402`: an optional `ctx.x402Hold` (unset for `x402_pay`) that turns a pin change into `needs_approval` with no grant, session or mandate, and no session offered from the approval. |
| `server/src/tools.js`, `profiles.js`, `configfile.js` | `x402_mcp_pay` registered only with the flag (profiles `payments` and `full`, never `readonly`); a config file can only set the flag to `off`. |
| `server/src/adapters/x402-mcp.js` | `leeway-mcp/adapters/x402-mcp`: `leewayPaymentHook`, `withLeewayPayments` (for `@x402/mcp`), `callPaidTool` (any MCP SDK client, including Cloudflare-built servers: base64 payment when the server answered in its form), `LeewayPaymentError`. |
| `examples/paid-mcp/` | A local paid MCP server built with `@x402/mcp`'s own `createPaymentWrapper` and a stub facilitator, and an agent using `withLeewayPayments`. |

### Every payment goes through the existing x402 path

`payMcpTool` does not sign. It calls `payX402` with a fetch that hands it the challenge Leeway read from the server (as a v2 `PAYMENT-REQUIRED` header) and captures the signed `PAYMENT-SIGNATURE` instead of sending it anywhere. So the MCP path inherits, unchanged: schemes `exact` and `upto` only (`batch-settlement`, `auth-capture`, unknown, case-changed and hidden-character schemes refused by name), `extra.splits` refused, `extra.paymentFlow` other than `authorization` refused, Circle USDC at its pinned address with the EIP-712 domain read from the chain, the `upto` rules (Permit2 only, charged at the maximum), `max_usd`, the signer capability check (a Safe cannot pay), pay-to reputation (unknown reputation needs a human), look-alike pay-tos, recipient screening, the policy file, spend radar, budget sessions, grants, intent mandates, owner approvals bound to the exact parameters, the hash-chained ledger and its reservation under the ledger lock, and authorizations valid for at most 300 seconds.

## 3. How the policy sees a tool-call payment

| Field | Value |
|---|---|
| Counterparty (policy, denylist, allowlist, counterparty budgets, ledger `counterparty`) | The paid server's host, as for `x402_pay` (`normCounterparty`, no port). |
| Session host (budget sessions) | `host[:port]` of `server_url`, exact, like `x402_pay`; `https` only (plain `http` only on loopback with `LEEWAY_SESSION_HTTP_LOOPBACK`). The owner can start a budget session for a paid MCP server from the approval like for any merchant. |
| Parties (look-alike, screening) | The option's `payTo` (and, for `upto`, the facilitator address). |
| Action (policy file) | `type: x402`, the chain, the asset, `protocol: x402`, exactly as `x402_pay`; a `merchant` condition matches the server host. |
| URL the approval binds | `server_url` with `#tool=<name>`: an approval for one tool never pays another. The ledger's `urlKey` is the hash of the URL without the fragment (one key per server endpoint). |
| x402 Endpoint Facts | Looked up as for `x402_pay` with that URL and the pay-to: the pay-to facts (age, payers) apply; the index has no entries for MCP endpoints today, so endpoint facts are "unknown" and a rule that requires them fails closed. Adding MCP endpoints to the index (keyed by server URL and tool) is a follow-up for the index sources. |
| Ledger | A normal x402 spend entry (`tool: x402`, `payTo`, `urlKey`, `amount`), recorded **when the payload is returned** (from then on the server can settle it until it expires, whatever it answers), never on the server's word. |

### Provenance: Leeway checks the price itself

The `accepts` a caller passes are never trusted. Leeway opens its own MCP connection to `server_url`, calls the same tool with the same arguments without payment, and reads the server's `PaymentRequired`. It pays only an option that is in **both** that answer and the caller's `accepts` (matched on scheme, network, asset, amount, pay-to and the `upto` facilitator). This is the MCP counterpart of `x402_pay` fetching the URL itself: the host the policy names is the host that set the price and the pay-to. A client (or anything between the client and the server) that shows a cheaper price or another pay-to gets a refusal (`policy_denied` event), and an agent that names an allow-listed server while talking to another one only ever gets a payment to the allow-listed server's own pay-to.

Server URL rules: Streamable HTTP; `https`; no credentials, no fragment, no address-shaped host; redirects refused on Leeway's call. This machine and private networks (plain `http` on loopback; private, loopback, link-local, CGNAT and ULA IP literals and `*.localhost` on `https`) only with `LEEWAY_PAID_MCP_LOCAL=on` in the client environment (a config file can only set it to `off`), for local servers and tests. A host **name** that resolves to a private address is not caught (nothing is resolved before the request). A stdio server has no host the policy could name and is not supported.

The price check is bounded: one deadline for the whole probe (30 s: connect, the initialized notification, the call), every request aborted with it, every answer cut at 1 MiB, a challenge over 64 KiB refused. When it fails, the caller is told Leeway's own reason or the HTTP / MCP status, never the server's text.

### Pins: price and pay-to "mid-session"

MCP has no payment session: each call is priced on its own. Leeway keeps pins per agent (multi-agent bind id) in `paid-mcp-pins.json` next to the sessions file (`LEEWAY_PAID_MCP_PINS`, in the same config group as the other state paths):

- the **pay-to of a server** (`host:port` as the URL parser writes it, whatever the path), set by the first paid call;
- the **price of a tool** per Leeway chain and asset, on what `payX402` signs: the atomic amount, for `upto` the maximum (an `upto` maximum is compared with an `exact` pin), never the merchant's spelling (legacy network names, `maxAmountRequired`, zero-padded amounts). The last paid price.

The check (inside `payX402`) and the pin write run under a per-server lock in the process, so parallel first payments cannot each see "no pin yet". A pin that another process changed meanwhile is not replaced, by an owner-approved payment either. An unreadable pins file, pinned price or price holds for the owner; a corrupt file is never reset by a payment (the owner repairs or removes it). The pins file is written through an exclusive temporary file.

On a later call, a different pay-to ("pay-to switch") or a higher price than the pin ("price raised") makes the payment `needs_approval` with the reason, even under the micro-allowance, and no grant, budget session or intent mandate covers it (`ctx.x402Hold`); the approval offers no session. A lower or equal price passes as usual. A payment the owner approves updates the pins; a parked or refused one does not. An owner approval is bound to the pins in force when it was asked (the pay-to and price values, part of the approved parameters): when the pay-to or price pins changed since it was asked (another payment moved them), the approval is refused as granted for different parameters, nothing is signed, and the next call without `approval_id` asks the owner about the current terms. Since 1.11 an approval refused this way for exactly the terms it was asked for (the request's `approval_requested` ledger entry records a hash of its terms without the pins, the agent included) is also settled unused: an `approval_voided` ledger entry (reason `stale pins`) is written, `approvals.json` reads it `expired` with `voided`, and it is never used later, also if the pins return to the values it was asked against within its use-by time; a rolled-back `approvals.json` is completed from the ledger, and the ledger refuses its use in any process. Only the ledger settles it: the recorded terms, the owner's approve decision of the stored parameters (with the owner signature where an owner key is set), and that it is neither used nor settled already; nothing written into `approvals.json` alone settles an approval, releases a key or shows a void (the void shown is the ledger's). A request asked before 1.11 (no terms recorded), a pending one, or one presented while the pins file could not be read (another program holding it open; it is read again for about 200 ms first) is refused as in 1.10 and left as it is. The request it parked under an `idempotency_key` is released, so the same key asks the owner again (in 1.10 the same key returned the parked request, and the note asked for a new key). An approval of another request presented by mistake (an `x402_pay` approval, another tool's, other terms) is refused and left as it is. An approval asked under 1.9.x or earlier (before approvals were bound to the pins) is refused, not settled, and the note says it came from an older version.

Since 1.12 a payment that moves a pin settles the requests asked against the old one at once, so an approval does not
need to be presented while the pins differ to be settled (in 1.11, pins moved away and back with no refusal in
between left the approval usable):

- **What the ledger records.** A paid MCP request's `approval_requested` entry carries `paidMcp`: `terms` (the hash of
  the terms without the pins, the agent included), `server` and `price` (the pin keys: `scope|host` and
  `scope|host|tool|chain|asset`, `price` null when no price was read) and `pins` (the pay-to and price values it was
  asked against, null where nothing was pinned). It replaces the 1.11 top-level `termsHash`. A request asked while the
  pins file could not be read records neither (it binds `unreadable`, as before) and is never settled.
- **What the owner signs.** The approved parameters of such a request are that record and the agent
  (`approvals.js paidMcpApprovalParams`), so the parameters hash the owner signs (the decision payload is unchanged:
  id, parameters hash, use-by) is the hash of what the ledger records. A settle checks that the record it acts on hashes
  to the parameters the owner approved: a forged first `approval_requested` of another agent's request id, with the
  forger's terms, settles nothing (red team RT-F3 round 2, N1). In 1.11 the first entry's `termsHash` was trusted as
  written. An approval asked by 1.11 (the terms with the pins as its parameters) is still used for exactly those, as
  before; it binds no ledger record, so 1.12 refuses it for other pins without settling it (as 1.10), and a moving
  payment does not settle it. Every new request is asked in the 1.12 format, also one re-parked from a 1.11 approval
  presented with something new (a drift): the 1.11 format is kept only to check and use the id presented. So once every
  process runs 1.12 this lasts at most `LEEWAY_APPROVAL_TTL_MIN` + `LEEWAY_APPROVAL_USE_MIN` after the upgrade (a 1.11
  request still pending then can be approved until it expires, and used for `LEEWAY_APPROVAL_USE_MIN` after that). While
  a 1.11 process keeps running next to 1.12 it keeps asking requests in the 1.11 format, so mixed versions have no bound.
- **When a payment moves the pins.** After a payment (owner-approved or by policy) writes a pay-to or price pin with
  another value (`pinAfterPayment`), every open request of that server and agent scope is read from the ledger (its
  `paidMcp` record, never `approvals.json`), and each one whose recorded pins differ from what it would bind now is
  settled unused: an `approval_voided` entry (reason `pins moved`), `approvals.json` reads `expired` with `voided`, the
  same views, and a parked idempotency key is released. Open means approved and unused, or still pending: a pending
  request approved later would be bound to pins that no longer hold, so the owner is told it was settled and the agent
  asks again. It is settled only when nothing contradicts its record: the parameters hash of the ledger's first approve
  (or, undecided, of the quorum record or the stored request) must be the hash of the recorded record. A denied, used,
  settled or lapsed request is left alone. Lapsed is read from what the owner signed, not from the expiry the first
  `approval_requested` entry states (which no signature covers): the latest of the use-by of the first decision and of
  the stored approval, and the ledger's and the store's expiry plus `LEEWAY_APPROVAL_USE_MIN`, so a forged first entry
  with a past expiry does not stop the sweep. A payment that rewrites a pin with the same value settles nothing (scenario
  D), and a move of one tool's price pin leaves the other tools' requests alone (their pins did not change).
- **A policy payment that lowers the price pin settles too** (decided for 1.12). An approval asked against the
  higher pin is refused fail closed while the pins differ in any case (since 1.10), and the only way it could become
  usable again is the pin returning to that value: one rule for every move of a pin, whoever moved it.
- **Not settled by the move** (still refused while the pins differ, and settled if presented then): pins changed by
  something that is not a payment of 1.12 (an edit or a restored copy of the pins file, a 1.11 process paying the same
  server), and a request whose settle failed (it is best effort after the payment; the payment stands). A 1.11 request is
  not settled at all (see above).
- **Known limits.** An agent that can write the ledger can stop the move from settling a request, its own or any other
  agent's: a forged first `approval_requested` with other terms leaves the request with a record that does not hash to
  what the owner approved, so neither the sweep nor a refusal settles it (it is still refused while the pins differ), and a
  forged entry in the 1.11 shape keeps one usable as a 1.11 approval. It cannot make the new code settle (void) anyone's
  approval: a settle needs the record to hash to the parameters the owner approved, and the agent is part of them. A
  forged `approval_voided` entry is the older, known class.
- **Team mode.** Both the refusal path (`voidApproval`) and the sweep after a moving payment settle team requests. The
  team's decision is its quorum of signed votes recorded in the ledger, against the quorum recorded when the request was
  created (`approval_quorum`, written before the request exists); the `approval_decided` entry the server writes when the
  quorum is met carries no signature and decides nothing here, so a first one written by someone else (a deny before the
  team's) keeps no request open. The refusal path settles only a request whose votes carry its quorum; the sweep settles
  pending ones too and leaves alone a request an approver denied with a vote recorded in the ledger. A request whose votes no longer
  carry its quorum (an approver removed since, rules raised) is refused and not settled by the refusal path.
- **Mixed versions.** A 1.11 process presented with a 1.12 approval computes other parameters and refuses it; it finds no
  top-level `termsHash`, so it never settles it, and the approval still pays through 1.12. Older versions skip the
  `paidMcp` field and verify the ledger as before.
- **Reading the pins.** A payment reads the pins file with a retry that waits without blocking the event loop (an HTTP
  server's other agents and the Owner Console keep running while another program holds the file open; red team RT-F3
  round 2, N3). The approvals store reads the ledger's use and void records once per read of the store, not once per
  record shown or checked (N2).

## 4. Idempotency and retries

- One `idempotency_key` per tool call (the adapter makes one per `callTool`, or takes `{ idempotencyKey }`). It is Leeway's existing idempotency store (`idempotency.js`), bound to `server_url`, `tool`, `arguments`, `accepts` and `max_usd`.
- **Same key, same arguments:** the recorded outcome comes back, nothing runs again. For an authorized payment that includes the **same `PaymentPayload`** (`result` is kept whole in the record, ≤ 256 KiB): same EIP-3009 nonce, so the server can settle it at most once. A lost answer between Leeway and the hook, or between the client and the server, costs at most one payment. A parked call stays parked under the same approval id; presenting the approval id with the same key runs it once.
- **Same key, other `accepts`:** refused (`idempotency_refused`). This is exactly `@x402/mcp`'s corrective retry when the server asks again **at another price or pay-to inside one call**: the hook reuses the call's key, so the second payment is refused, never signed. If the server asks again with the same option, the same payment comes back (and the server's nonce check makes it a no-op).
- `callPaidTool` (generic path) retries at most once after paying, under the same key, then gives up with `payment_failed` (the payment is recorded as spent: it may have been settled).
- A replayed payload expires with the authorization (at most 300 s): after that the client needs a new key, and a new payment goes through the gate again (pins, limits, approvals).
- Without a key (a direct call of `x402_mcp_pay` with none): every call is a new payment, as for `x402_pay`.

## 5. Threat model

Assets: the agent wallet's USDC; the owner's limits and approvals; the ledger's truth. Attackers: a malicious or compromised paid MCP server; something between the client and the server; a prompt-injected agent (the model can call `x402_mcp_pay` directly when the profile exposes it); a buggy client library.

| # | Threat | Mitigation | Test |
|---|---|---|---|
| P1 | **The server raises its price mid-session** (cheap first calls, then more) | Price pin per tool: a higher price parks for the owner, even under the micro-allowance; no session, grant or mandate covers it. Inside one call (corrective retry at a new price): the same key with other `accepts` is refused. Policy limits apply to every payment anyway. | `paid-mcp.js`: "a raised price mid-session is parked even under the micro-allowance", "price change mid-call … refused, paid once" |
| P2 | **Pay-to switch** (the server, or whoever controls its config, starts sending the money elsewhere) | Pay-to pin per server: a different pay-to parks for the owner with both full addresses; nothing covers it automatically; a parked switch does not move the pin. Inside one call: refused by the key. | "a pay-to switch is parked", "a parked switch does not move the pin", "pay-to switch mid-call … refused" |
| P3 | **Look-alike pay-to** (address poisoning: same first and last hex characters as a pay-to paid before) | The existing look-alike rule (`lookalike-core.js`, threat model S42) applies to the pay-to through `payX402` (`parties: [payTo]`), on top of the pin. Same caveat as S42: an address becomes "known" only through an owner approval, a grant/session/mandate spend the owner made, or payments on two UTC days. | "a look-alike of the pay-to paid before: parked by the look-alike rule as well" |
| P4 | **Replay** (the server, or a client bug, submits one payment twice; a lost answer leads to a second signature) | EIP-3009 single-use nonce, validity at most 300 s; the idempotency key returns the same payload (same nonce) instead of signing again; one ledger entry. | "a retry with the same key returns the same payment (same nonce)", "one spend in the ledger", "cannot be settled twice" |
| P5 | **Forged requirements** (the client, a proxy on the path, or a prompt-injected agent passes a cheaper price or another pay-to, or names an allow-listed host while talking to another server) | Provenance: Leeway asks `server_url` itself and pays only an option in both answers; the counterparty is the host Leeway called. The worst a lying caller achieves is a refusal, or a payment to the named server's own pay-to at its own price, under policy. | "the client claims another price … refused", "the client names another pay-to … refused" |
| P6 | **Unsupported or dangerous schemes** (`batch-settlement` escrow, `auth-capture`, splits, unknown `paymentFlow`, a non-pinned asset or domain) | The same refusals as `x402_pay`, since the same code decides. | "scheme batch-settlement: refused with the x402_pay reason", "exact with extra.splits: refused" |
| P7 | **A redirect or downgrade on Leeway's price check** | `https` only (loopback http only with `LEEWAY_PAID_MCP_LOCAL=on`), redirects refused on the probe, no credentials in the URL. | "server_url: https or loopback http only" |
| P8 | **The hook falls through to another signer** (`@x402/mcp` signs with its own `x402Client` when a hook returns nothing) | The hook returns a payment or throws; `withLeewayPayments` uses an `x402Client` with no scheme and `autoPayment: false`. | "the hook never returns nothing" |
| P9 | **Denylisted or flagged server** | Policy deny on the host (a deny holds even with an approval); pay-to reputation from `payX402`. | "a denylisted server host is denied" |
| P10 | **The preview turned on behind the owner's back** | `LEEWAY_PAID_MCP` from the client environment only; a config file (trusted or not) can only set `off`; an invalid value stops the server (configuration error). Off: no tool, no profile change, the executor refuses. | "preview off" section |
| P11 | **The payload is shown to the model** (a direct `x402_mcp_pay` call returns it as text) | The authorization pays the evaluated pay-to the evaluated amount, once, within 300 s; whoever submits it, the money goes there. It cannot be redirected. Not hidden from the model in this preview. | design note |
| P12 | **Leeway's price check as a side channel** (the probe calls the tool: a free tool runs, arguments reach the server twice; Leeway POSTs to agent-chosen URLs; a huge or endless answer; a server that never answers) | Answered `free` with a note, nothing signed; https only; loopback and private IP literals only with `LEEWAY_PAID_MCP_LOCAL=on`; errors report the status only; one 30 s deadline, 1 MiB per answer, 64 KiB per challenge. Not covered: a public host name resolving to a private address. | AJ-7, AJ-8, AJ-9 checks |
| P14 | **A server's answers drive Leeway's own alarms** (refusals it causes counted as policy denials, so spend radar's denial_burst or a radar pause hits the agent's other spends) | Refusals caused by the server's answer are `x402_mcp_refused` events (tool `x402_mcp`, the MCP tool name kept), capped per hour like `x402_unsupported`, never counted by denial_burst. | AJ-4 checks |
| P15 | **The bare hook pays twice for one call** (used on an `x402MCPClient` of the app's own, a corrective retry calls it again) | The hook keys a call by the arguments object `@x402/mcp` passes for both payments of one `callTool` (5 minutes). Only the wrapped forms (`withLeewayPayments`, `callPaidTool`) guarantee one payment per call; reusing one arguments object for two calls makes the second replay the first payment (refused by the server: fails closed). | AJ-5 checks |
| P16 | **A guard tells the model "nothing was sent" after Leeway signed** (a lost answer of `x402_mcp_pay` through `createLeewayGuard` or the Python guard) | `x402_mcp_pay` is in `SIGNING_TOOLS` (JS and Python, kept equal by a test): keyed by the tool call id, the signing timeout, a lost answer is "outcome unknown". Also a card tool, and named by `doctor` as a tool that can sign. | AJ-6 check, `test/python-guard.js` |
| P17 | **A team approval used after the pins move away and back** (team mode: the approvers approved it against pins that changed since) | Settled like an owner's approval when it is refused for the changed pins (1.13): one `approval_voided` entry, from the ledger's record of the terms and the team's quorum of signed votes recorded in the ledger, never from the unsigned `approval_decided` entry or `approvals.json`; no quorum, no settle ([TEAM_APPROVALS.md](../TEAM_APPROVALS.md#deciding)). | `test/paidmcp-void-stale-team.js` |
| P13 | **Price differs between Leeway's call and the client's** (dynamic or per-session pricing, a race) | Refused (no common option); the agent retries. Fail closed. | provenance tests |

Not covered by this preview: stdio paid servers; servers that need client credentials (headers) for the MCP connection, since Leeway's own call carries none; MPP over MCP; the Cloudflare **client** (`withX402Client`) as such (its only hook is a raw signer); MCP endpoints in x402 Endpoint Facts.

## 6. Limits of the prototype

- The per-server lock is per process. Two Leeway processes sharing one pins file (stdio and HTTP) can still race on a first payment to the same server: each may pass "no pin yet" once (the payments are still reserved under the ledger lock, and a pin another process wrote is not overwritten). Pins do not expire; an owner approval asked against the current pins moves them. A tool the server renames starts with no price pin. A missing pins file is "no pins yet" only while the ledger holds no paid MCP spend (those carry `via: "mcp"`); after that it holds every payment for the owner, like a corrupt file, until it is restored or the owner writes an empty version 2 file.
- `LEEWAY_PAID_MCP_LOCAL` checks IP literals only: a public host name that resolves to a private address is not refused.
- A paid server's identity is its `host:port` (pins, the per-server lock, the counterparty): several servers that one host routes by path (a multi-tenant gateway) are one server to Leeway.
- One extra unpaid tool call per payment (Leeway's price check), and its latency.
- The ledger memo says `x402 <host>`; the tool name is only in the approval and the `urlKey`'s URL fragment (not stored). A `tool: x402_mcp` marker in the ledger is a follow-up.
- Under `LEEWAY_UNATTENDED=deny`, a payment that only a pin change would park is refused as `x402_mcp_refused` (the server's doing, capped per hour), never `policy_denied`.
- The idempotency record keeps the signed payload (until the record expires, 24 h): it is useless after its 300 s validity, but it is a signed authorization on disk in the meantime, next to the approvals file.
- The example runs the paid server and Leeway on loopback; nothing was tested against a live paid MCP server or a real facilitator (by design: no real payment).

## Red team AJ fixes

Internal red team AJ (2026-12-09, on b1d6b95): P2 1, P3 7, info 7. Fixed on this branch: the price pin on what is signed (AJ-1, P2); the per-server lock (AJ-2, in process); pins per host:port (AJ-3); `x402_mcp_refused` (AJ-4); the bare hook's per-call key (AJ-5, with the limit above); `x402_mcp_pay` in `SIGNING_TOOLS`, the card tools and `doctor` (AJ-6); `LEEWAY_PAID_MCP_LOCAL` and status-only errors (AJ-7); size caps (AJ-8); the probe deadline (AJ-9); a corrupt pins file fails closed and the write is exclusive (I-2); the pins path in the state config group (I-6). Each has a check in `test/paid-mcp.js`. The remaining info items (the payload in the idempotency record, the ledger `urlKey` without the tool, an approval not bound to the tool arguments, a renamed tool) are listed under the limits above.

## What the red team must try

Before any release (owner's release gate), a hands-on red team on this branch, at least:

1. Make Leeway sign for a pay-to or price the server did not give Leeway (proxy between client and server, DNS tricks on `server_url`, `accepts` with duplicate or near-duplicate options, `extra` games, `upto` with a different facilitator).
2. Get two payments for one tool call (corrective retries, parallel hook calls with and without keys, key reuse across agents, store full or corrupt).
3. Move a pin without the owner (parallel calls, a cheaper-then-dearer ladder, a pay-to switch hidden in a second option, two server URLs for one host).
4. Use the price check against Leeway or the network (slow or huge answers, streaming responses, SSE, redirects, private addresses).
5. Turn the preview on without the owner, or reach `x402_mcp_pay` from a `readonly` profile.
6. Make the hook or `callPaidTool` fall through to a client-side signer.
