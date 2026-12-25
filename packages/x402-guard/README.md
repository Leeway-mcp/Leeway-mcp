# leeway-x402 (preview, working name)

Leeway's spend limits, owner approvals and hash-chained ledger for code that pays x402 APIs with the x402 client
SDKs, [`@x402/fetch`](https://www.npmjs.com/package/@x402/fetch) and [`@x402/axios`](https://www.npmjs.com/package/@x402/axios).
No MCP client needed: your code keeps calling `fetch` or axios, and every payment goes through
[Leeway](https://github.com/Leeway-mcp/Leeway-mcp) first.

> Preview. Not published. Written and tested against local stand-ins of `@x402/fetch` 2.35.0, `@x402/axios` 2.35.0 and
> `@x402/core` 2.35.0 (see [What was verified](#what-was-verified-and-what-was-not)). Needs leeway-mcp 1.11+ with
> `LEEWAY_X402_CLIENT=preview` in the Leeway server's environment.

## Quickstart

### Remote mode (recommended): Leeway runs on its own, your process holds no key

Run Leeway as a separate server, ideally isolated (Docker or another OS user, see
[ISOLATION.md](../../docs/ISOLATION.md)), with `LEEWAY_X402_CLIENT=preview` and a hook token for your app (`LEEWAY_X402_CLIENT_TOKEN`, besides the agent token
`LEEWAY_HTTP_TOKEN`). Then:

```js
import * as x402 from '@x402/fetch';
import { withLeeway } from 'leeway-x402';
const pay = await withLeeway(fetch, { x402, url: 'http://127.0.0.1:3333/mcp', token: process.env.LEEWAY_X402_CLIENT_TOKEN });

const res = await pay('https://api.example.com/paid-endpoint'); // a 402 is paid only if Leeway allows it
```

### Local mode (convenience, not isolated)

```js
import * as x402 from '@x402/fetch';
import { withLeeway } from 'leeway-x402';
const pay = await withLeeway(fetch, { x402, mode: 'local' }); // starts leeway-mcp as a child of this process

const res = await pay('https://api.example.com/paid-endpoint');
```

Local mode starts leeway-mcp as a child process, as **your** OS user, with your `LEEWAY_*` settings and files. That is
the same trust as Leeway's non-isolated setup: code running as your user (including an agent with a shell) can read
the wallet key and change the settings. Use it for development and testnets. `pay.isolation` says which mode you are
in.

### axios

```js
import axios from 'axios';
import * as x402 from '@x402/axios';
import { withLeewayAxios } from 'leeway-x402';
const api = await withLeewayAxios(axios.create(), { x402, url: 'http://127.0.0.1:3333/mcp', token: process.env.LEEWAY_X402_CLIENT_TOKEN });
const res = await api.get('https://api.example.com/paid-endpoint');
```

## What happens on a 402

1. Your request gets `402 Payment Required`. The SDK runs its `onPaymentRequired` hooks before it selects or signs
   anything (`x402HTTPClient.onPaymentRequired`, `@x402/core` 2.35.0).
2. The hook sends the URL, the method your code states and the 402's `accepts` to Leeway's `x402_authorize` tool.
   Leeway does not see your request, so the method is only your code's statement: every payment from code follows
   the x402 POST rules (the merchant host must be in `LEEWAY_X402_POST_HOSTS`), and a policy rule on `http_method`
   matches it whichever method the rule names.
3. Leeway requests the URL itself (the same method, no body, none of your headers) and picks the option `x402_pay`
   would pick (the merchant's order, the first it can pay). Your client's `accepts` can only confirm that option:
   otherwise the payment is refused. So a 402 that did not come from the merchant is refused.
4. Leeway runs the same checks as its own `x402_pay`: pinned USDC or USDG, schemes `exact` and `upto`, pay-to
   reputation and look-alikes, recipient screening, policy file, budget sessions, approvals, the ledger (the row says
   `via: "sdk"`; a policy file can match it with `via`). Its approvals are its own: an `x402_pay` approval never
   releases a header, and the card says the header is for your app's HTTP client and that Leeway does not see that
   request. **Every payment from code asks the owner**, GET or POST, also inside the micro-allowance, a grant or a
   budget session, unless the owner's policy file has an `allow` rule that names `via: sdk` and the merchant (it may
   name `http_method`, but a rule that leaves POST out lifts nothing: the method is only declared). Details:
   [docs/PAY-FROM-CODE.md](../../docs/PAY-FROM-CODE.md#letting-payments-from-code-go-without-the-owner). Budgets are shared with your MCP
   agents when they use the same Leeway.
5. The outcome:

| Leeway decides | What your code sees |
|---|---|
| allow | the SDK retries with Leeway's `PAYMENT-SIGNATURE` (v2) or `X-PAYMENT` (v1) header and you get the paid response |
| needs approval | `LeewayApprovalRequired` with `approvalId`. Nothing was signed. Leeway notifies the owner on the channels they configured (Telegram, Slack, Discord, email; the CLI always works) |
| deny | `LeewayPaymentDenied` with Leeway's reason. Nothing was signed |
| Leeway unreachable or unreadable | `LeewayUnavailable` (fail closed) |
| answer lost after Leeway may have signed | `LeewayOutcomeUnknown`: retry with the same `idempotencyKey` |

The SDK's own signer is never used: the guard gives the SDK an `x402Client` with no payment scheme and a
before-creation hook that aborts. If a merchant answers Leeway's header with another 402, the SDK falls back to that
client and fails with `Failed to create payment payload`. Nothing is paid twice.

When the merchant answers the paid request with anything but 2xx (or not at all), the guard tells Leeway
(`x402_authorize_outcome`, also `guard.reportOutcome()`): the payment is recorded as failed in the ledger, and the
circuit breaker and the spend radar count it. Leeway keeps a signed header only until it expires (plus 60 seconds);
the same key afterwards is refused with "header expired".

The SDK's built-in `spendControls` (a $1 cap per payment by default) do not run on this path, because the hook answers
before selection. Leeway's limits apply instead. Pass `maxUsd` for a per-request cap of your own.

## POST endpoints

Leeway's own price check of a POST is a POST without your body, and the merchant host must be listed in
`LEEWAY_X402_POST_HOSTS` in Leeway's environment (unlisted: refused, nothing sent). A POST from code asks the
owner like every payment from code (the same `allow` rule lifts it). Leeway never sees your
body, so the approval and the ledger say POST and bind nothing about the body. Details:
[docs/PAY-FROM-CODE.md](../../docs/PAY-FROM-CODE.md#post-endpoints).

## Approvals

```js
import { LeewayApprovalRequired } from 'leeway-x402';
try {
  await pay(url, { leeway: { idempotencyKey: 'report-42' } });
} catch (e) {
  if (!(e instanceof LeewayApprovalRequired)) throw e;
  console.log(`Waiting for the owner: approval ${e.approvalId}`);
  // later, after the owner approved (Telegram, a decision link or `npx leeway-mcp approve <id>`):
  await pay(url, { leeway: { idempotencyKey: 'report-42', approvalId: e.approvalId } });
}
```

Or wait inside the call: `withLeeway(fetch, { ..., waitForApprovalMs: 120_000, onApprovalRequired: (e) => show(e.approvalId) })`.
The approval is single use and bound to the exact payment (merchant URL, pay-to, asset, amount, network). Your code
cannot approve anything: only the owner can, in Leeway.

## Idempotency

Each request gets a fresh idempotency key unless you pass one (`init.leeway.idempotencyKey`, axios
`config.leeway.idempotencyKey`). With the same key and the same 402, Leeway returns the same signed header (same
nonce), never a second payment. Use one key per intended purchase.

## API

- `withLeeway(fetch, options)` → a `fetch` with Leeway as payer. `pay.guard`, `pay.mode`, `pay.isolation`, `pay.close()`.
- `withLeewayAxios(instance, options)` → the instance with Leeway as payer, `instance.leeway`.
- `connect({ mode, url, token, env })` → `{ leeway, mode, isolation, close }`.
- `createX402Guard({ leeway, maxUsd, waitForApprovalMs, pollMs, onApprovalRequired, timeoutMs })` →
  `{ authorize, hook, run, current, reportOutcome }`. `guard.hook` plugs into an `x402HTTPClient` you build yourself
  (`http.onPaymentRequired(guard.hook)`). Only do that with an `x402Client` that has **no** scheme registered, or a
  merchant that answers Leeway's header with a 402 makes the SDK fall back to your own signer. The bare hook refuses a
  payment whose method it does not know: call it inside `guard.run({ method }, fn)`.
- Errors: `LeewayX402Error` and its subclasses above, each with `status`, `reason`, `outcome`, `idempotencyKey`.

Options of `withLeeway` / `withLeewayAxios`: the `connect` options, or `leeway` (an existing connection), or `guard`;
the guard options; `x402` (the SDK module; imported if omitted).

Remote mode: give the package the hook token (`LEEWAY_X402_CLIENT_TOKEN` on the server), not the agent token. It
reaches only `x402_authorize`, `x402_authorize_outcome` and `approval_status` (for `x402_authorize` approvals), no
resource, and keeps its own idempotency keys. Behind a reverse proxy or a tunnel, see
[docs/PAY-FROM-CODE.md](../../docs/PAY-FROM-CODE.md#behind-a-reverse-proxy-or-a-tunnel).

axios: the SDK's hook sees only the URL, so the guard notes each request's method and keys by URL, drops the note when
the request finishes, and pairs a 402 with the one pending note for its URL. When several requests to one URL are in
flight at once, the 402 is refused rather than guessed. For concurrency, wrap each call:
`api.leeway.run({ method: 'POST', idempotencyKey }, () => api.post(url, body))`.

## What was verified and what was not

Targeted: `@x402/fetch` 2.35.0, `@x402/axios` 2.35.0, `@x402/core` 2.35.0 (client), the latest on npm on 2026-12-25.
Sources read (not installed, not run):

- [@x402/fetch 2.35.0 `dist/esm/index.d.mts`](https://unpkg.com/@x402/fetch@2.35.0/dist/esm/index.d.mts) and
  [`dist/esm/index.mjs`](https://unpkg.com/@x402/fetch@2.35.0/dist/esm/index.mjs) (`wrapFetchWithPayment`)
- [@x402/axios 2.35.0 `dist/esm/index.mjs`](https://unpkg.com/@x402/axios@2.35.0/dist/esm/index.mjs) (`wrapAxiosWithPayment`)
- [@x402/core 2.35.0 `dist/esm/client/index.d.mts`](https://unpkg.com/@x402/core@2.35.0/dist/esm/client/index.d.mts)
  (`x402HTTPClient.onPaymentRequired`, `PaymentRequiredHook`) and the shared
  [`x402Client` types](https://unpkg.com/@x402/core@2.35.0/dist/esm/x402Client-DfqZIl4a.d.mts)
  (`onBeforePaymentCreation`, `SpendControls`, `DEFAULT_MAX_AMOUNT_PER_PAYMENT`)

Tested with local stand-ins of those interfaces (`test/standins/`, re-implemented from the published code) and
Leeway's own x402 mocks. Before a release, verify against the real SDK:

1. `wrapFetchWithPayment` and `wrapAxiosWithPayment` call `handlePaymentRequired` before `createPaymentPayload`, return
   the hook request's response when it is not 402, and let an error thrown by a hook propagate unchanged.
2. `x402HTTPClient.handlePaymentRequired` runs manual hooks first and returns the first `{ headers }`.
3. An `x402Client` with no scheme registered throws in `createPaymentPayload`, and an aborting `onBeforePaymentCreation`
   hook aborts.
4. `encodePaymentSignatureHeader` produces the header names Leeway returns (`PAYMENT-SIGNATURE` v2, `X-PAYMENT` v1), and
   a real seller (`@x402/express` or `@x402/hono` with a testnet facilitator) accepts Leeway's payload.
5. The axios `requestUrl` (from `response.request.responseURL`) equals the URL the request interceptor saw.
6. A nightly job against the latest `@x402/*` (the API moved between 2.2x releases).

## Licence

MIT, like leeway-mcp.
