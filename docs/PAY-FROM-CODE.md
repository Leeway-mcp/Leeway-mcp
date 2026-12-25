# Pay from code: Leeway for `@x402/fetch` and `@x402/axios` · preview

Status: **preview, off by default, not on npm yet (planned for 1.11).** With `LEEWAY_X402_CLIENT` unset or `off`, the
tool list is byte-identical to 1.10's and nothing on this page runs. The client package is `leeway-x402` (working name),
in this repository under [`packages/x402-guard`](../packages/x402-guard), `"private": true` until it is published.

Code that pays x402 APIs with the x402 client SDKs, [`@x402/fetch`](https://www.npmjs.com/package/@x402/fetch) or
[`@x402/axios`](https://www.npmjs.com/package/@x402/axios), has no MCP client in the loop, so Leeway's limits, owner
approvals and ledger did not apply to it. With this preview they do: your code keeps calling `fetch` or axios, and
every 402 is paid only if Leeway allows it. Leeway signs; the SDK's own signer never runs.

## How a payment goes

1. Your request gets `402 Payment Required`. The SDK runs its `onPaymentRequired` hooks before it selects or signs
   anything (`x402HTTPClient.onPaymentRequired`, `@x402/core` 2.35.0).
2. The hook sends the URL, the method your code states and the 402's `accepts` to Leeway's `x402_authorize` tool.
3. **Leeway reads the price itself.** It requests the URL again (the same method, no body, none of your headers,
   redirects refused, public https only). It picks the option the way `x402_pay` would: the merchant's order, the
   first one it can pay. The `accepts` your client saw can only confirm that option: if your client did not list it,
   or lists only another one, the payment is refused. A 402 that did not come from the merchant (a pay-to swapped on
   the way, a price the caller wrote) is refused with nothing signed.
4. Leeway runs the same checks as `x402_pay`: pinned USDC or USDG, schemes `exact` and `upto`, the 1.10 pay-to check
   (a seller that changed its pay-to, a look-alike pay-to), pay-to reputation, recipient screening, the policy file,
   budget sessions, approvals, the hash-chained ledger and reservations. Intent mandates do not cover a payment from
   code. Its approvals are its own: an approval made for `x402_pay` never releases a header, and an approval made for
   `x402_authorize` never pays through `x402_pay`. The approval card says the header is for your app's HTTP client
   and that Leeway does not see that request.
   **Every payment from code asks the owner**, GET or POST, also inside the micro-allowance, a grant, a budget session
   or a mandate, unless the owner's policy file has an `allow` rule that names `via: sdk` and the merchant
   ([below](#letting-payments-from-code-go-without-the-owner)).
5. Allowed: Leeway signs and returns the payment header (`PAYMENT-SIGNATURE` for x402 v2, `X-PAYMENT` for v1); the SDK
   retries your request with it. The spend is recorded when the header leaves Leeway, with `via: "sdk"` on the ledger
   row. Needs the owner: nothing is signed and your call rejects with `LeewayApprovalRequired`. Refused: nothing is
   signed and your call rejects with `LeewayPaymentDenied`.

Leeway does not send your paid request; your client does. Your body and headers never reach Leeway.

### The method is your code's statement

Leeway does not see the request your app sends with the header, so the HTTP method in `x402_authorize` is only what
the caller says. Leeway treats it that way:

- Every payment from code follows the x402 POST rules for the merchant host: it must be listed in
  `LEEWAY_X402_POST_HOSTS`, whatever method the caller states (below).
- A policy file rule on `http_method` treats a payment from code as possibly either method: a `POST` rule (a deny,
  a hold or a budget) matches every payment from code, and so does a `GET` rule. A policy file can name these
  payments with the `via` condition: `sdk` (from code, this page), `mcp` (`x402_mcp_pay`) or `http` (`x402_pay`).
- The owner hold does not follow the method either: a declared GET asks the owner like a POST (below).
- The bare hook (`guard.hook` in an `x402HTTPClient` you build yourself) refuses a payment when it does not know the
  method of the request. `withLeeway` and `withLeewayAxios` pass the method.

### Letting payments from code go without the owner

Leeway does not see the request your app sends with the header: a payment declared GET can be sent as a POST with any
body (or with an `X-HTTP-Method-Override` header). So every payment from code asks the owner, whatever method it
declares, also inside the micro-allowance, a grant, a budget session or a mandate. The owner lifts that for the
merchants they trust with an `allow` rule in the policy file that names `via: sdk` and a merchant list:

```json
{ "name": "reports-api", "effect": "allow",
  "when": { "action": "x402", "via": "sdk", "merchant": "api.example.com" },
  "budget": { "daily_usd": 5 } }
```

- The payments it matches then follow the environment's limits again (micro-allowance, daily limit, sessions), and the
  rule's own budget if it has one. A payment it does not match (another merchant, above its `usd` range, past its
  budget) asks the owner.
- The rule may name `http_method`, but the method is only declared, so it lifts the hold only when POST is in its list:
  `"http_method": "GET"` alone lifts nothing, and `"http_method": "POST"` lifts it for every payment from code to that
  merchant, a declared GET included.
- It is the one policy file rule that loosens ([POLICY.md](POLICY.md#why-the-file-can-only-restrict)): the validator
  does not call it a no-op, `leeway-mcp doctor` counts it, and the policy-check action reports adding it as a
  loosening and removing it as a tightening. Keep the policy file where the agent cannot write it.

## Two modes, and what each one protects

| | Remote (recommended) | Local (convenience) |
|---|---|---|
| Where Leeway runs | a separate `leeway-mcp http` server that you start | a child process of your app, started by the package |
| Where the wallet key is | in Leeway's process and state only | in your OS user's files (`~/.leeway-mcp`) |
| What code in your app can do | ask for a payment (`x402_authorize`). Leeway decides and signs | the same, and also read the key and change Leeway's settings and files |
| Is it a boundary? | yes, **when Leeway runs isolated**: Docker, another OS user or another machine ([ISOLATION.md](ISOLATION.md)) | **not a boundary.** The same trust as running Leeway as your own user |

`pay.isolation` (fetch) and `api.leeway.isolation` (axios) say which mode you are in, in one sentence.

### Remote mode: the app never holds the key

1. Start Leeway on its own, ideally isolated ([ISOLATION.md](ISOLATION.md) has Docker and separate-user setups). In
   Leeway's environment (the client config env, not a `config.env` file, which can only turn the preview off):

   ```sh
   LEEWAY_X402_CLIENT=preview \
   LEEWAY_HTTP_TOKEN=<agent token, 16+ characters> \
   LEEWAY_X402_CLIENT_TOKEN=<hook token, 16+ characters, not the agent token> \
   LEEWAY_X402_POST_HOSTS=api.example.com \
   npx leeway-mcp http --port 3333 --host 127.0.0.1
   ```

   Keep the owner side where the owner is: owner key, Telegram or another approval channel, `leeway-mcp approve <id>`
   in the owner's terminal.
2. In your app, give the package the MCP endpoint and the **hook token**. Nothing else.

The hook token (`LEEWAY_X402_CLIENT_TOKEN`, single-agent mode) reaches only what the package needs:
- the tools `x402_authorize`, `x402_authorize_outcome` and `approval_status`, never `x402_pay`, `send_transaction` or
  any other tool;
- no resource (not `leeway://policy` or `leeway://my-budget`);
- its own idempotency keys: it cannot replay a header the agent's token obtained, or report that payment's outcome;
- `approval_status` for `x402_authorize` approvals only, not the agent's other approvals.

The server refuses to start when the hook token equals the agent or admin token, is shorter than 16 characters, or is
set while the preview is off. In multi-agent mode, register an agent for the app whose tools are those three.

The `/mcp` endpoint also checks every request after the token, preview on or off:
- A request with an `Origin` header (a web page) is refused unless that origin is in `LEEWAY_HTTP_ALLOWED_ORIGINS`.
  There is no default list: Leeway sends no CORS headers, so a page on another origin could not send the token anyway.
- On a loopback bind (`127.0.0.1`, `127.1`, `localhost`, `::1`) the `Host` header must name this machine (`localhost`,
  `127.x`, `[::1]` and the usual hosts-file aliases, on the server's port), so a DNS-rebinding page cannot reach it.
  `LEEWAY_HTTP_ALLOWED_HOSTS` (comma separated, `host` or `host:port`, `[v6]:port`; an entry with a port matches that
  port only) replaces that list.
- **Bound to `0.0.0.0` or `::` (Docker, a container) there is no Host check unless you set
  `LEEWAY_HTTP_ALLOWED_HOSTS`**: set it to the names your clients use (the container name, `localhost:3333`). The
  Origin check still holds there.
- The first refusal of each kind is logged once to stderr, with the setting to use (never a token).

### Behind a reverse proxy or a tunnel

A proxy or tunnel in front of a loopback Leeway (for TLS, or to reach it from another machine) passes the public name
in `Host`, which is not this machine: every request gets `403 Forbidden: the Host header does not name this machine`.
Either list that name, or have the proxy send `localhost` as the Host:

| In front of Leeway | What to do |
|---|---|
| Caddy (`reverse_proxy 127.0.0.1:3333`, passes the public Host) | `LEEWAY_HTTP_ALLOWED_HOSTS=leeway.example.com`, or `header_up Host {upstream_hostport}` |
| nginx (`proxy_pass http://127.0.0.1:3333`) | nothing by default (nginx sends `127.0.0.1:3333`); with `proxy_set_header Host $host`, list the public name |
| cloudflared (`cloudflared tunnel --url http://127.0.0.1:3333`) | `LEEWAY_HTTP_ALLOWED_HOSTS=<the tunnel hostname>`, or `--http-host-header localhost:3333` |
| ngrok (`ngrok http 3333`) | `LEEWAY_HTTP_ALLOWED_HOSTS=<the ngrok hostname>`, or `ngrok http 3333 --host-header=rewrite` |

The flags are those of the tools' current documentation; check your version's. When in doubt, read the first 403 in
Leeway's stderr: it names the Host it received.

Keep the agent token and the hook token secret either way: the Host check is depth against rebinding pages, not
access control. A public tunnel exposes the endpoint to anyone who has a token.

### Local mode: not a boundary

`mode: 'local'` starts `leeway-mcp` as a child of your process over stdio, as your OS user, with your `LEEWAY_*`
settings and files. Code running as your user (an agent with a shell included) can read the wallet key and change
the limits. Use it for development and testnets, with a wallet that holds only what you can lose.

## Copy-paste examples

### fetch, remote

```js
import * as x402 from '@x402/fetch';
import { withLeeway, LeewayApprovalRequired, LeewayPaymentDenied } from 'leeway-x402';

const pay = await withLeeway(fetch, {
  x402,
  url: 'http://127.0.0.1:3333/mcp',           // the Leeway server you started
  token: process.env.LEEWAY_X402_CLIENT_TOKEN,  // its hook token (reaches x402_authorize only)
  waitForApprovalMs: 120_000,                   // optional: wait up to 2 minutes for the owner
  onApprovalRequired: (e) => console.log(`waiting for the owner: approval ${e.approvalId}`),
});

try {
  const res = await pay('https://api.example.com/paid-endpoint');
  console.log(res.status, await res.text());
} catch (e) {
  if (e instanceof LeewayApprovalRequired) console.log(`ask again later with { leeway: { idempotencyKey: '${e.idempotencyKey}', approvalId: '${e.approvalId}' } }`);
  else if (e instanceof LeewayPaymentDenied) console.log(`Leeway refused: ${e.reason}`);
  else throw e;
} finally {
  await pay.close();
}
```

### axios, remote

```js
import axios from 'axios';
import * as x402 from '@x402/axios';
import { withLeewayAxios } from 'leeway-x402';

const api = await withLeewayAxios(axios.create(), {
  x402,
  url: 'http://127.0.0.1:3333/mcp',
  token: process.env.LEEWAY_X402_CLIENT_TOKEN,
});

const res = await api.get('https://api.example.com/paid-endpoint', { leeway: { idempotencyKey: 'report-2026-12-25' } });
console.log(res.status, res.data);
```

The axios hook sees only the URL, so the package pairs a 402 with its request by URL: each request leaves a note
(method and keys) that is dropped when the request finishes. When several requests to one URL are in flight at once,
the 402 is refused rather than paired by guess. Wrap each call for an exact pairing:

```js
await api.leeway.run({ method: 'POST', idempotencyKey: 'job-41' }, () => api.post(url, { prompt: 'hello' }));
```

### fetch, local (development and testnets only)

```js
import * as x402 from '@x402/fetch';
import { withLeeway } from 'leeway-x402';

// starts leeway-mcp as a child of this process: not a boundary
const pay = await withLeeway(fetch, { x402, mode: 'local' });
console.log(pay.isolation);
const res = await pay('https://api.example.com/paid-endpoint');
```

With `LEEWAY_EXECUTION=on` and `LEEWAY_EXECUTION_CHAINS=base-sepolia` in your environment, after
`npx leeway-mcp init-wallet` and funding that address on Base Sepolia.

### Retries: one key per request

Every request gets a fresh idempotency key unless you pass one. Pass your own when you may retry:

```js
const res = await pay(url, { leeway: { idempotencyKey: 'order-1234' } });
```

The same key with the same arguments returns the same header (the same signature and nonce), never a second payment.
If an answer from Leeway is lost (`LeewayOutcomeUnknown`), retry with the same key.

Leeway keeps the header only as long as that retry can need it: until the header's own validity ends (`valid_until`
in Leeway's answer) plus 60 seconds. Then it removes the header from its idempotency store and its backup
copy. The same key afterwards gets "authorized, header expired" (no header, never a second payment), which the package
reads as `LeewayPaymentDenied`: use a new key for a new purchase.

### How the merchant answered

The package tells Leeway how the merchant answered the paid request (`x402_authorize_outcome`): when the answer is not
2xx, or no answer came, the payment is recorded as failed (`x402_client_failed` in the ledger, with the HTTP status).
The spend stays recorded, since the merchant may still settle the header until it expires. The circuit breaker's
`failed_payments` signal and the spend radar count these failures like a failed `x402_pay`. A report can only add a
failure, once per payment; it never removes a spend.

## POST endpoints

Every payment from code follows the 1.10 x402 POST rules ([X402_POST.md](X402_POST.md)), since its method is only
the caller's statement:

- The merchant host must be listed in `LEEWAY_X402_POST_HOSTS` in Leeway's environment, for a GET as for a POST
  (Leeway's own price check of a POST is a POST, without your body). Unlisted: refused before anything is sent, and
  the refusal is in the ledger (`outbound_refused`, guard `post_host`).
- Nothing is sent while spending is stopped. No intent mandate covers it.
- A POST from code asks the owner like every payment from code, and the same `allow` rule (`via: sdk` and the
  merchant) lifts that ([above](#letting-payments-from-code-go-without-the-owner)).
- Leeway never sees your body, so it binds nothing about it: the approval card says "body sent by your app, not seen
  by Leeway", and the ledger row has `httpMethod: "POST"` and no body digest. (`x402_pay` with a POST body binds the
  body's SHA-256; its approvals never release a header here.)

`LEEWAY_X402_POST=preview` is not needed for this path: it only adds the POST arguments to `x402_quote` and `x402_pay`.

## Errors

| Error | What happened | What to do |
|---|---|---|
| `LeewayApprovalRequired` | Leeway parked the payment for the owner. Nothing was signed | The owner approves; repeat with the same `idempotencyKey` and `approvalId` (or use `waitForApprovalMs`) |
| `LeewayPaymentDenied` | Leeway refused (policy, a refused merchant, an unlisted host, above `maxUsd`, a 402 that differs from what Leeway saw, an option your client did not list, a key whose header expired, an `approvalId` of another request). Nothing was signed | Read `e.reason` |
| `LeewayUnavailable` | Leeway could not be reached. Nothing was paid | Fail closed: the request is not paid |
| `LeewayOutcomeUnknown` | The answer from Leeway was lost. Leeway may have signed | Retry with the same `idempotencyKey`: you get the same header, never a second payment |

## Known limits

- Leeway's price check carries no body and none of your headers. A merchant that shows its price only with them is
  refused (or answers "free" to Leeway). Fail safe, but it will not pay.
- A merchant that rejects Leeway's header leaves one recorded spend that may never settle (the header left Leeway and
  could still be settled until it expires), marked failed in the ledger. The SDK does not ask Leeway again for the
  same request.
- Leeway's price check is a different client from your app: no body, none of your headers, its own (an `Accept` of
  its own, for one). A merchant can tell the two requests apart and show the probe another price than your app. Leeway pays
  only what the merchant quoted to its own probe and what your client also saw, so such a merchant gets a refusal,
  never a higher payment.
- `x402_authorize_outcome` is your app's statement, like the method: Leeway cannot check what the merchant answered. A
  failure reported for a payment that did settle is recorded as failed; reports are once per payment and cannot be
  taken back. With the circuit breaker on (`LEEWAY_BREAKER`), its `failed_payments` signal counts these reports, so
  code that reports failures it made up can trip the breaker, which stops spending for every agent until the owner
  resumes. That fails safe (code can already stop spending with refusals or `stop_spending`), but it is a stop.
- axios: an interceptor of your app registered **before** `withLeewayAxios` runs after Leeway's, and a request it fails
  keeps its note; the next request to that URL within 120 s is refused (several pending notes). It fails closed. Add
  your interceptors after `withLeewayAxios`, or use `api.leeway.run()`.
- x402 only (no MPP on this path). Not wired into MCP Apps cards or elicitation yet.
- With an agent registry (`LEEWAY_AGENTS`), the hook's token should be a registered agent whose tools are
  `x402_authorize`, `x402_authorize_outcome` and `approval_status`; not tested yet.

## What was verified, and what was not

Verified offline, with local stand-ins of `@x402/fetch` 2.35.0, `@x402/axios` 2.35.0 and `@x402/core` 2.35.0 written
from their published code: the suites in `packages/x402-guard/test/` (allow, hold, deny, provenance, a recorded 402,
concurrency, reservations, the pay-to check, local and remote mode).

**Not verified yet:** a run with the real `@x402/*` packages and a real seller on a testnet. Until then the hook order,
error propagation and header names are what the published code says, not what was observed. This page stays a preview
until that run.
