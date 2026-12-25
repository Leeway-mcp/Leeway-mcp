# Leeway for the x402 client SDKs (`@x402/fetch`, `@x402/axios`): design

Status: preview, planned for 1.11 ("Pay from code", branch `feat/1.11-pay-from-code`, from the prototype on
`rt/1.10-x402-hook`). Server side behind `LEEWAY_X402_CLIENT=preview` (off by default: the tool list is byte-identical
to 1.10's). Client side: `packages/x402-guard` (working name `leeway-x402`, not published). User guide:
[PAY-FROM-CODE.md](../PAY-FROM-CODE.md).

1.11 changes over the prototype: a POST follows the 1.10 x402 POST rules (§4.5), and a refusal says when the merchant
told Leeway of options the client did not see.

## 1. Problem

Developers who pay x402 APIs **from code** use `@x402/fetch` (`wrapFetchWithPayment`) or `@x402/axios`
(`wrapAxiosWithPayment`). Since `@x402/*` 2.23.0 the SDK has `spendControls`: recognized assets only, $1 per payment by
default. There is no daily budget, no per-merchant session, no owner approval and no ledger. Leeway has all four, but
only behind MCP (`x402_pay`) or a framework adapter. This design puts Leeway in the SDK's own flow, so such a developer
gets Leeway with about three lines and no change to how requests are made.

## 2. The SDK API used (read 2026-12-25, nothing installed or run)

`@x402/fetch` 2.35.0, `@x402/axios` 2.35.0, `@x402/core` 2.35.0 (the latest). Read from the published files on unpkg:
[fetch `index.mjs`](https://unpkg.com/@x402/fetch@2.35.0/dist/esm/index.mjs),
[fetch `index.d.mts`](https://unpkg.com/@x402/fetch@2.35.0/dist/esm/index.d.mts),
[axios `index.mjs`](https://unpkg.com/@x402/axios@2.35.0/dist/esm/index.mjs),
[core client `index.d.mts`](https://unpkg.com/@x402/core@2.35.0/dist/esm/client/index.d.mts),
[core `x402Client` types](https://unpkg.com/@x402/core@2.35.0/dist/esm/x402Client-DfqZIl4a.d.mts).

What `wrapFetchWithPayment(fetch, client)` does on a 402 (axios does the same in a response interceptor):

1. parses the requirements (`getPaymentRequiredResponse`: v2 `PAYMENT-REQUIRED` header, else the v1 body);
2. **`httpClient.handlePaymentRequired(paymentRequired, requestUrl)`**: runs the `onPaymentRequired` hooks in order;
   the first that returns `{ headers }` wins; the SDK then resends the request with those headers and **returns that
   response unless it is a 402**. A hook that throws: the error propagates out of the wrapped `fetch` unchanged (the
   call is outside any `try`);
3. only then: `client.createPaymentPayload(paymentRequired)`: scheme filter, `spendControls`, policies, selector,
   `onBeforePaymentCreation` (may abort), the registered scheme's signer;
4. paid retry, `processPaymentResult`, and one "recovered" retry with a fresh payload if an `onPaymentResponse` hook
   asks for it.

Candidate hook points and why `onPaymentRequired` is the one:

| Hook | Sees | Fit |
|---|---|---|
| `x402HTTPClient.onPaymentRequired` | the PaymentRequired **and the request URL**; returns headers | Leeway can decide on the merchant host (sessions, counterparty), sign, and hand back the header. Runs before any SDK selection or signing |
| `x402Client.registerPolicy` / `spendControls` | requirements only, no URL; filters, cannot pay | no merchant, no approvals: cannot carry sessions or the ledger. `spendControls` is not a callback (bet 1 asked to check: it is a static config) |
| `onBeforePaymentCreation` | requirements, no URL; can only abort | used as a backstop that aborts (below) |
| a custom `SchemeNetworkClient` | one requirement, no URL; must return a payload | no merchant host; would make Leeway a raw signer |

## 3. Where Leeway runs, and what each mode protects

| | remote (recommended) | local (convenience) |
|---|---|---|
| Leeway process | `leeway-mcp http`, started by the owner, ideally isolated (Docker, another OS user, another machine: [ISOLATION.md](../ISOLATION.md)) | a child of the app process (`connectLeeway` over stdio), same OS user |
| Wallet key | in Leeway's process and state only | in the app user's files (`~/.leeway-mcp`) |
| App edits its own process or this package | can only call `x402_authorize`; Leeway decides and signs | same, but the app user can also read the key and change Leeway's settings and files |
| Trust | the boundary is the OS boundary around Leeway | the same as Leeway's non-isolated profile: **not a boundary** |

`connect()` and `withLeeway()` expose `mode` and an `isolation` sentence, and the README says the same. A literal
in-process mode (Leeway's modules imported into the app process) was considered and not built: it has the same trust as
the stdio child, but loads the keystore into the app's heap and runs Leeway's boot (config file, owner-state anchor) in a
process Leeway does not own. The child gives the same convenience with the code path MCP agents use.

## 4. Server side: `x402_authorize` (server/src/x402client.js)

Input: `url`, `method` (GET or POST), `accepts` (the 402's options the client saw, 1 to 8), `max_usd`, `approval_id`,
`idempotency_key`. Registered only with `LEEWAY_X402_CLIENT=preview` (a config file can only set it off), in the
`payments` and `full` profiles, never `readonly`. It is a signing tool for the adapters (a lost answer is never
"nothing was sent"), a decision tool for OpenTelemetry, a money tool for the MCP gateway.

1. **Provenance.** Leeway requests the URL itself: the client's method, no body, none of the client's headers, through
   the outbound guard (public https only unless `LEEWAY_X402_ALLOW_LOOPBACK`), redirects refused. It pays only an option
   in **both** its own answer and `accepts`. Without this an agent in remote mode could hand Leeway a 402 it wrote
   (its own pay-to under the URL of a merchant the owner gave a budget session) and have it signed.
2. **The gate is `payX402`.** The probe and the paid request go through a synthetic fetch: the first answers with the
   merchant's challenge narrowed to the shared options, the second captures the signed header instead of sending it.
   So everything `x402_pay` checks runs unchanged, in the same order, and builds the same objects: the policy action
   (`x402Action`, with `via: "sdk"`), the reservation, the ledger meta. The approval parameters
   `{ kind: 'x402', url, payTo, asset, amount, network[, scheme, facilitator], via: 'sdk' }` are their own hash domain
   (red team 1.11 RT-4): an `x402_pay` approval never releases a header and an `x402_authorize` approval never pays
   through `x402_pay`; the card says "the header for your app's HTTP client". The ledger row carries `via: "sdk"`
   (`policy.js` keeps `via` for x402 rows: `mcp` or `sdk`) and the method the caller declared. No intent mandate
   covers a payment from code.
   **Option selection (RT-3):** payX402 selects as for `x402_pay` (the merchant's order, the first payable option);
   the client's `accepts` can only confirm that option (`ctx.x402OptionRefusal`), otherwise the call is refused.
   **The method is the caller's statement (RT-1):** for `via: sdk` the policy engine's `http_method` value is both GET
   and POST (every `http_method` rule matches), the policy file has a `via` condition (`http`, `mcp`, `sdk`), every
   payment from code goes through `sdkHostRefusal` (`LEEWAY_X402_POST_HOSTS`), and the bare package hook refuses a
   request whose method it does not know.
3. **Leeway does not send the paid request.** It returns `result: { header, value, payload }`, `PAYMENT-SIGNATURE` for
   v2, `X-PAYMENT` for v1. The spend is recorded when the header is returned (the merchant can settle it until it
   expires, whatever it answers), as with `x402_mcp_pay`. A merchant that rejects the header leaves a recorded spend that
   may never settle: conservative, the same trade-off as paid MCP. The package reports a non-2xx answer (or none)
   with `x402_authorize_outcome` (RT-6): the record is flagged once and an `x402_client_failed` ledger entry (HTTP
   status, merchant, amount) feeds the breaker's `failed_payments` signal and the radar's `failedPayments`. A report
   can only add a failure.
4. **Idempotency.** The existing store: the same key and arguments return the recorded outcome, including `result`
   (the same header, the same EIP-3009 nonce); the same key with other arguments is refused; a parked call resumes with
   the same key and the approval id; an approval id presented before the owner decided comes back as
   `approval_pending: { approval_id }` (a structured field, never parsed from text, RT-10). The header stays at rest
   only until `valid_until` plus `HEADER_GRACE_MS` (60 s, RT-7): then the record and its `.bak` lose `result`, and the
   same key answers "authorized, header expired" (a tombstone, never a second payment).
5. **POST (1.11, on the 1.10 x402 POST rules, x402-post.js).** Leeway's probe of a POST is itself a request with an
   effect, so it goes only to a host listed in `LEEWAY_X402_POST_HOSTS` (an unlisted host: refused before anything is
   sent, an `outbound_refused` entry with guard `post_host`), and never while spending is stopped. The policy action
   carries `httpMethod: POST` (a policy file's `http_method` condition applies), and no intent mandate covers it. No
   payment from code, GET or POST, is allowed without the owner (`ctx.x402Hold`: no micro-allowance, grant, session or
   intent; RT-5, and red team 2 N1: a declared GET can be sent as a POST) unless a policy file `allow` rule names
   `via: sdk` and a `merchant` list that matches (`sdkAllowedByPolicy`, policy-core `liftsClientHold`; an
   `http_method` that leaves POST out lifts nothing). That rule is the policy file's one loosening: the validator,
   the policy-check action and doctor treat it as such (N4). The
   body stays with the client and is never bound: payX402 takes a `clientRequest` (`clientPostRequest()`, only from
   this module, never from a tool's arguments) whose approval parameters are `{ method: 'POST', body: 'client' }` (so
   never the hash of an `x402_pay` POST, which binds the SHA-256 of the body it sends), whose ledger fields are
   `httpMethod: POST` without a digest, and whose card says the body was not seen by Leeway. `LEEWAY_X402_POST` is not
   needed: it only adds the POST arguments to `x402_quote` and `x402_pay`.

Shared budget: the hook and MCP agents that use the same Leeway (the same remote server, or the same state files in
local mode) draw on one daily limit, micro-allowance, micro daily cap, sessions and per-agent budget. With an agent
registry (`LEEWAY_AGENTS`), the hook's token should be an agent like any other (per-agent budget and scope); not
tested in this prototype.

## 5. Client side: `leeway-x402` (packages/x402-guard)

- `withLeeway(fetch, { x402, url, token | mode: 'local' })`: builds `new x402Client()` with **no scheme** and an
  `onBeforePaymentCreation` hook that always aborts, an `x402HTTPClient` around it with the Leeway hook, and wraps it
  with `x402.wrapFetchWithPayment`. Per request (`init.leeway`): idempotency key, approval id. The method and keys
  reach the hook through `AsyncLocalStorage`.
- `withLeewayAxios(instance, { x402, ... })`: the same with `wrapAxiosWithPayment`. The axios hook sees only the URL,
  so a request interceptor notes method and keys per URL (120 s, 64 per URL) and a response interceptor drops the note
  when the request finishes (kept on a first 402). The hook pairs a 402 only with the one pending note for its URL and
  refuses when there are none or several (RT-2); `api.leeway.run()` gives an exact pairing.
- `createX402Guard({ leeway, maxUsd, waitForApprovalMs, pollMs, onApprovalRequired })`: `authorize()`, `hook`, `run()`,
  `current()`, `reportOutcome()`. The bare `hook` refuses a request whose method is unknown.
- Remote mode uses the hook token `LEEWAY_X402_CLIENT_TOKEN` (RT-9): a request with it sees only `x402_authorize`,
  `x402_authorize_outcome` and `approval_status` (`createServer({ hook: true })`: no resources, its own idempotency
  scope `agent:…|hook`, approval_status only for approvals stored with `via: 'sdk'`; red team 2 K1-K3). Every `/mcp`
  request, whatever its token, is checked for `Origin` (refused unless in `LEEWAY_HTTP_ALLOWED_ORIGINS`) and, on a
  loopback bind (127.x short forms and the hosts-file aliases included, H2), for a `Host` that names this machine
  (`LEEWAY_HTTP_ALLOWED_HOSTS` replaces the list; `_` in names, ports on IPv6 entries, H3/H4). On `0.0.0.0` the list
  is the only Host check (H1, documented in ISOLATION.md). The first refusal of each kind goes to stderr once (R1),
  server/src/httpguard.js.
- Outcomes: header (allow); `LeewayApprovalRequired` (parked, `approvalId`; optional wait, then the approved retry under
  the same key); `LeewayPaymentDenied`; `LeewayUnavailable` (fail closed); `LeewayOutcomeUnknown` (Leeway may have
  signed: retry with the same key).
- No runtime dependency beyond `leeway-mcp` (its `connectLeeway`, imported lazily, injectable). The SDK module is passed
  in or imported lazily (optional peer dependencies).

### Failure modes

| Case | Result |
|---|---|
| Leeway down / unreachable | `LeewayUnavailable`; the SDK call rejects; nothing paid |
| Leeway's answer lost (timeout) | `LeewayOutcomeUnknown`; Leeway may have recorded a spend, but no header left; the same key returns it |
| Merchant answers Leeway's header with 402 | SDK falls back to the empty `x402Client`: "Failed to create payment payload"; one recorded spend (the header left), reported as `x402_client_failed` |
| Merchant changes price or pay-to between the client's request and Leeway's | refused ("not the ones the client saw"), nothing signed |
| Merchant needs the client's own headers (auth) to show the price | Leeway's probe does not carry them: it sees another answer and refuses, or reports `free`. Known limit |
| Merchant answers 402 only with a request body | Leeway's probe has no body: refused. Known limit |
| Same URL, concurrent axios requests | the 402 is refused (several notes pending); use `api.leeway.run()` |
| Merchant shows Leeway's probe another price than the app's request (it can tell the two clients apart, RT-8) | no option in both answers: refused. Documented in PAY-FROM-CODE.md |

## 6. Not in this prototype

MPP challenges (the hook path is x402 only), Circle Gateway options beyond what `payX402` already does, a PyPI hook for
`x402` Python clients (`x402_requests`, `x402HttpxClient`), Console/MCP-Apps card wiring for `x402_authorize` (it is
not a card or elicitation tool yet), a `leeway-mcp new x402-fetch` template, the nightly run against the real SDK.

## 7. Before a release

1. Run the suite once against the real `@x402/fetch`, `@x402/axios`, `@x402/core` (owner decision: they are
   third-party code), and against a real seller (`@x402/express` or `@x402/hono`) on Base Sepolia.
2. Hands-on reviewer and a red-team pass on provenance (the probe), `via: "sdk"` and the axios pairing.
3. Package name, publish and registry listings: owner decisions.
