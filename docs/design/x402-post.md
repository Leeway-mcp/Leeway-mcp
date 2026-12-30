# x402 POST: design (1.13)

Status: design for 1.13, on top of the 1.10 preview (`LEEWAY_X402_POST=preview`, [docs/X402_POST.md](../X402_POST.md)).
Nothing here is released. Whether POST leaves preview is the owner's call (open question 1).

## Why

Through 1.9.1 (the version on npm), `x402_pay` takes only a `url` and always sends a GET, and the response body it
returns is cut at 4,000 characters. Some x402 merchants sell on POST routes: a backtest, an image model, a transcription
job. Agents need to pay them without Leeway becoming an unbounded POST relay, and without the owner approving one body
while the agent pays with another. Agents that read long paid answers also need a larger, explicit response cap.

1.10 added the POST preview (method, body, content type, host list, binding, no redirects). 1.13 closes the gaps:
an explicit response cap with a truncation flag, a smaller body cap, the body size in the ledger, a structured
request line on every approval card, and a redacted body preview.

## Arguments

| Argument | Tools | Rule |
|---|---|---|
| `method` | `x402_pay`, `x402_quote` | `"GET"` (default) or `"POST"`, exact case. **PUT, PATCH and DELETE are refused**: no x402 merchant we know of sells on them, and they modify or remove resources (a payment that deletes is a bad default). Adding one later is a schema change |
| `body` | both | POST only. A JSON object (sent as canonical JSON: keys sorted, no whitespace, depth at most 32) or a string (sent as written, UTF-8). At most **16,384 bytes** after serialisation (1.10: 64 KiB) |
| `content_type` | both | POST with a body only. Allowlist: `application/json` (default), `text/plain`, `application/x-www-form-urlencoded`. Multipart and everything else are refused |
| `max_response_chars` | `x402_pay` | Integer 1 to **32,000**, default **4,000** (the 1.9.1 cut). Available with the POST preview on or off, for GET too |

Method, body and content type stay behind `LEEWAY_X402_POST=preview`, and a POST goes only to a host in
`LEEWAY_X402_POST_HOSTS` (unset: no POST at all). With the preview off, a call that asks for POST is refused and nothing
is requested; a POST is never sent as a GET.

Why 16 KiB: the routes we target (JSON parameters for a backtest, a prompt, an audio URL) are far below it; a smaller cap
narrows what one call can carry to a merchant (THREAT_MODEL S70) and keeps the part of the body the owner can read on a
card (up to 4,096 characters) a larger share of what is sent. Base64 audio did not fit 64 KiB either.

## Security questions

### What binds the payment

The payment requirements come from the 402 answer to the unpaid request, and Leeway builds that request once
(`x402-post.js x402Request`): the method, the exact body bytes and the content type. The paid request reuses the same
object, so it has the identical method, URL, bytes and content type, plus the payment header (`PAYMENT-SIGNATURE` for
v2, `X-PAYMENT` for v1). It is sent once: never retried after signing, never redirected.

### Body hash in the ledger, quote, approval and idempotency

| Where | GET | POST |
|---|---|---|
| Approval parameters (hashed into `paramsHash`) | url, pay-to, asset, amount, network (+ scheme and rail fields) | + `method: "POST"`, `bodySha256`, `contentType` |
| Ledger entry (spend, denial, parked request, reservation) | unchanged | `httpMethod: "POST"`, `bodyDigest` (SHA-256, 64 hex), **`bodyBytes` (new in 1.13)**. Never the body |
| `x402_quote` result | unchanged | `method`, `body_sha256`, `body_bytes` (the same normaliser, so the quoted digest is the one paid) |
| `x402_pay` result | unchanged | `method`, `body_sha256` |
| Idempotency key | every argument but `approval_id`, `idempotency_key` and (1.13) `max_response_chars` | the body, method and content type are arguments: the same key with another body is refused before anything is sent |

An owner approval granted for one body never pays another: the approval's parameters differ ("granted for different
parameters"), the approval is not used up, and nothing is signed. The URL is part of the parameters too.

`max_response_chars` is presentation only: it is not in the approval parameters and not in the idempotency hash, so the
same key retried with another response cap replays the recorded outcome instead of being refused (a replay never
returns paid content anyway).

Privacy: the body may hold secrets (an API key the merchant wants, a user's text). The ledger and its exports hold its
SHA-256 and size only. A plain SHA-256 lets whoever has an export confirm a guessed short body (`{"prompt":"yes"}`); an
HMAC keyed per install would stop that but would also stop the owner from matching a merchant's own body hash. We keep
the plain SHA-256 (open question 3).

### Owner-facing views

Every approval card (Telegram, Slack, Discord, email, the decision page, the MCP Apps card, the Owner Console payload
the Mini App reads, and `leeway-mcp approvals`) gets one server-written line from a structured `details.request`:

`Request: POST · body 123 bytes application/json · sha256 <64 hex> · preview hides 2 secret-looking values (api_key, token)`

The body preview stays on the existing Arguments line, escaped and cut per channel (Telegram 1,500 characters, Discord
700, others 4,096; each says how many bytes it does not show), but it is now **redacted**: values that look like
secrets are replaced with `[hidden: N chars]` in the preview and in the copy the approval record keeps for
`leeway-mcp approvals <id>`. The bytes sent, their size and their digest are unchanged; only the text shown and stored
is redacted, so a secret never reaches a chat service or the approval store. What is hidden:

- In a JSON body (an object, or a string that is JSON): the value under a key whose name is a secret word (password,
  pass, passphrase, secret, api key, private key, mnemonic, seed phrase, access/refresh token, client secret,
  authorization, cookie, credential, cvv, pin, otp, jwt): a scalar, or the items of an array under it; the members of an
  object under it are judged by their own names (round 2). A value of 16+ characters under a weaker name (token, auth,
  session, signature, sig), unless it is an EVM address or a plain number. A two-string array is a header pair.
- In a form body: the value of a pair whose decoded name is a secret word, by the same rules.
- In any body: substrings with a well-known credential shape: a JWT, `sk-`/`sk_live_`-style API keys, GitHub, Slack,
  AWS and Google key prefixes, a Telegram bot token, `Bearer <token>`, a 32-byte hex string with or without 0x (a
  private key has that shape; not under a key named like a hash, tx, block or root), checked on the decoded value too;
  and a whole value or line of 12, 15, 18, 21 or 24 BIP-39 words.

"If safe" (round 2, fail closed): a POST is only sent when its preview was built. A body nested deeper than 32 levels
(object or string) and any body the redactor fails on are refused before anything is requested. The count is the
server's; the hidden key names come from the body, so only names of `A-Z a-z 0-9 _ -` (no dot: none reads as a link),
at most 32 characters, at most 5, are shown, in code formatting and labelled as key names from the body. The limit of this: the owner does not read the hidden values. The digest still binds
them, and the owner can deny.

### `x402_quote`

Takes the same `method`, `body` and `content_type`, through the same normaliser and host list, so an agent can quote a
POST first; the result names the method, digest and size. It never pays. With the preview on it is not annotated
read-only (it sends the unpaid POST).

### Redirects

None is followed, on either request. The unpaid request uses `redirect: 'manual'` and any 3xx is refused before anything
is signed (a 301, 302 or 303 would turn the POST into a GET in a browser-style client; a 307 or 308 would re-send the
body to the Location). The paid request uses `redirect: 'error'`: a 3xx is `payment_failed`, recorded against the limits,
and neither the body nor the signature reaches the Location. The SSRF guard checks the address actually connected to.

### Response handling

The paid body is read only after the spend is recorded (unchanged since 1.5.4: a reset or stalled body loses the content,
never the spend). It is cut to `max_response_chars` characters, counted as Unicode code points (never half a surrogate pair); a cut result says
`truncated: true` and `body_chars` (the full length read). Leeway reads at most 1 MiB of any merchant answer; when that
read cap was hit, the result also says `body_capped_at_bytes: 1048576` and `body_chars` is a lower bound. The same rule
applies to a "free" (non-402) answer and to an MPP payment.

### MPP, upto and Circle Gateway

- x402 v2 and v1 `exact`, `upto` (held and charged at the maximum) and Circle Gateway: POST works, with the same
  binding. The tests cover each.
- MPP: refused for POST (`protocol: "mpp"` with POST is refused before anything is requested; with `auto`, MPP
  challenges are ignored for a POST). An MPP credential binds a body digest of its own that Leeway does not compute yet.
- Intent and portable mandates: never cover a POST (a mandate names no method or body).
- `x402_authorize` (payments from code): unchanged; Leeway does not see that body.

## Adapters

The framework adapters (`server/src/adapters/*`: Vercel AI, OpenAI Agents, LangChain, Mastra, ADK, ElizaOS, AgentKit)
build each tool's model schema from the server's live `inputSchema` and pass the model's arguments through; nothing is
hard-coded per argument. 1.13 adds a test that `method`, `body`, `content_type` and `max_response_chars` reach the
server unchanged through the generic guard and the ElizaOS adapter.

## Tests

`server/test/x402-post-113.js` (offline, a loopback merchant that sells on POST and echoes the SHA-256 of the body it
received): GET unchanged; POST paid with the same bytes both times; a body that differs from the approval refused;
idempotency per body; the 16 KiB cap; the content-type allowlist and PUT/PATCH refused; redirects (303 and 307/308 on
either request) never followed and the body never sent to another host; `max_response_chars` and the truncation flag;
the ledger holds the hash and size, never body text; the Request line and redaction on Telegram, plain, CLI and the
MCP Apps card.

## Open questions for the owner

1. Leave preview? POST could become available without `LEEWAY_X402_POST=preview`, still only to hosts in
   `LEEWAY_X402_POST_HOSTS` (which remains the opt-in). Recommendation: after one real merchant run.
2. The 16 KiB cap: enough for the routes we know. Raise only for a real merchant need.
3. Ledger digest: plain SHA-256 (kept) or a per-install HMAC.
4. Ledger export: `bodyBytes` is in the ledger but not yet an export column (export v3 is unchanged). Add it in a v4?
