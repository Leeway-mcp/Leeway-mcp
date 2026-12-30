# x402 POST bodies · preview

Status: **preview, off by default, not on npm yet (since 1.10; changed in 1.13, see below).** With it off, every request
Leeway sends and every approval hash are the same as in 1.9.0, and `x402_pay` takes only the 1.13 `max_response_chars`
in addition ([Response size](#response-size-max_response_chars), not part of the preview). Design: [design/x402-post.md](design/x402-post.md).

Some merchants sell x402 only on a `POST` route that takes a JSON body (an image model, a transcription job). Before
this preview `x402_pay` always sent a GET, so such a route answered 401, 404 or 405 and nothing could be paid. With the
preview on, `x402_quote` and `x402_pay` can send a POST with a body the agent writes, and the body is bound to the
payment: the owner sees it, the approval covers exactly those bytes, and the ledger records their SHA-256.

## Turning it on

Both settings go in the `env` block of the Leeway entry in your MCP client config. A `config.env` file cannot turn the
preview on or widen the host list (it can only set `LEEWAY_X402_POST=off`).

| Setting | Value |
|---|---|
| `LEEWAY_X402_POST` | `preview` turns it on. Anything else is off |
| `LEEWAY_X402_POST_HOSTS` | The merchant hosts a POST may go to, comma separated: `host` or `host:port` exactly as the URL names it (case and spaces ignored, no scheme, path or wildcard; `https://api.example:443/` is `api.example`). **Unset or empty: no POST is sent at all**, to any host |

With the preview off, a call that gives `method: "POST"`, a `body` or a `content_type` is refused with a message that
names `LEEWAY_X402_POST`, and nothing is requested: a POST is never sent as a GET. (The MCP SDK drops arguments a tool
does not declare; Leeway reads them from the call first.) The same refusal, naming `x402_pay`, comes from `x402_quote`
on a server whose tools have no `x402_pay`. `method: "GET"` alone is what the tools do anyway and runs.

That check runs inside the MCP SDK's call path, so Leeway proves it once per process: a throwaway in-memory server
with the same check takes one call with an undeclared `method: "POST"` and must see it. If it does not (an SDK
version that no longer passes calls that way), every x402 call that asks for POST is refused, the server start prints
a WARNING and `doctor` shows an `x402 POST` problem row; with the preview off, a method an agent passes then cannot be
seen at all, which the warning says. Reinstall the SDK version the release was built with (`npm ci`).

`leeway-mcp doctor` shows an `x402 POST` line when either is set: the hosts listed, a preview that is on with no host
(nothing can be sent), a list with the preview off (not used), and any entry that is not `host[:port]` (it never
matches).

```json
"env": {
  "LEEWAY_X402_POST": "preview",
  "LEEWAY_X402_POST_HOSTS": "images.example,api.transcribe.example"
}
```

## The arguments

With the preview on, `x402_pay` and `x402_quote` take three more optional arguments. `x402_quote` takes them only on a
server where `x402_pay` is visible too (not with `LEEWAY_PROFILE=readonly`, for example).

| Argument | Rule |
|---|---|
| `method` | `"GET"` (the default) or `"POST"`, exactly in that case. Nothing else: `PUT`, `PATCH` and `DELETE` are refused |
| `body` | POST only. A JSON object is sent as canonical JSON (keys sorted, no whitespace, at most 32 levels deep, no `__proto__`); a string is sent as written (UTF-8). At most **16,384 bytes** after serialisation (64 KiB before 1.13) |
| `content_type` | POST with a body only: `application/json` (the default), `text/plain` or `application/x-www-form-urlencoded`. Multipart and every other type are refused |

Refused before anything is requested, with the reason:

- a body or a content type without `method: "POST"`, a GET with a body, a content type off the list, a body over 16 KiB,
  a method other than GET or POST;
- a POST to a host not in `LEEWAY_X402_POST_HOSTS` (recorded in the ledger as `outbound_refused`, class `post_host`,
  with the host only, so spend radar and `doctor` show an agent that tries to POST elsewhere);
- a JSON body (or a `text/plain` body that is JSON) that two readers could read differently: a duplicate key, two keys
  equal up to Unicode case folding (`prompt` and `Prompt`, `s` and `ſ`), or `__proto__`, at any depth;
- a form body that two readers could read differently: a repeated name (in any percent-encoding), two names equal up to
  case, or a raw `;`;
- a POST with `protocol: "mpp"` (a POST is paid over x402 only), and any POST while spending is stopped.

## What is bound to what

| Where | A POST adds |
|---|---|
| The approval's bound parameters | `method: "POST"`, the SHA-256 of the exact bytes sent, the content type |
| The approval card (every channel) | The summary says `for POST <url> (body N bytes <type>, sha256 0123…cdef)`; a Request line (1.13) says `Request: POST · body N bytes <type> · sha256 <full digest>` and what the preview hides; the first warning carries the full SHA-256 and says the body was written by the agent; the body itself is on the "Body (written by the agent)" line, escaped (bidi, zero-width and line-separator characters are shown as `\uXXXX`), with secret-looking values hidden (below), and cut per channel with the number of bytes not shown. `leeway-mcp approvals <id>` shows up to 64 Ki characters of it, redacted the same way |
| The ledger entry (spend, denial, parked request, reservation) | `httpMethod: "POST"`, `bodyDigest` (64 hex) and, since 1.13, `bodyBytes` (the size). Never the body |
| The tool result | `method: "POST"` and `body_sha256` |
| The idempotency key | The body, method and content type are arguments: the same key with another body is refused (`max_response_chars` is not: the same key with another response cap replays the outcome) |

An approved POST used with another body, another content type or as a GET is refused ("granted for different
parameters"), and the approval is not used up, so it still pays its own body. Approvals are single use. An object body
given again with its keys in another order is the same canonical body.

What the owner approves is the URL, the method and the body digest, plus the price, pay-to, asset and network the 402
named. It is not "this body buys this output": the merchant decides what the body buys.

### Secret-looking values in the preview (1.13)

The body is written by the agent and may carry a secret (an API key the merchant asks for, a password, a key a prompt
injection asked the agent to send). The preview goes to chat services and into the approval store, so Leeway replaces
values that look like secrets with `[hidden: N chars]` there:

- in a JSON body: the value under a name such as `password`, `pass`, `secret`, `api_key`, `private_key`, `mnemonic`,
  `seed_phrase`, `access_token`, `client_secret`, `authorization`, `cookie`, `credential`, `cvv`, `pin` or `otp` (names
  written with `\u` escapes are read decoded): a scalar, or the items of an array under it. The members of an object
  under such a name are judged by their own names, so `{"credentials": {"order": …}}` still shows the order. A value of
  16 or more characters under `token`, `auth`, `session` or `signature` is hidden too (not an address or a number, so
  `"token": "USDC"` stays). A header pair written as an array (`["X-Api-Key", "…"]`) uses its first item as the name;
- in a form body: the value of such a name;
- anywhere (also once a `\u`- or percent-escaped value is decoded): text shaped like a JWT, a provider API key (`sk-…`,
  GitHub, Slack, AWS, Google), a Telegram bot token, `Bearer <token>` or a 32-byte hex string with or without `0x` (the
  shape of a private key; not under a name like `tx_hash`);
- a seed phrase: a whole value, or a whole line of plain text, of 12, 15, 18, 21 or 24 BIP-39 words. BIP-39 words
  inside prose are shown.

The Request line counts what was hidden. It names the body's key names whose values it hid only when they are made of
letters, digits, `_` and `-` (never a dot, so no name reads as a link), in code formatting and labelled "key names from
the body"; the count always includes every hidden value. The bytes sent, their size and their digest do not change, so
the approval still binds the exact body, hidden values included.

A body that cannot be shown to the owner is not sent: a body (object or string) that nests deeper than 32 levels is
refused, and so is any body the preview cannot be built for. A `text/plain` body that starts with a byte order mark, or
holds a JSON value followed by more text (two JSON values back to back), is refused too.

The rules are a heuristic, not a boundary (the digest is). Known gaps: a secret in an unusual shape under an ordinary
name is shown; a 32-byte hex value under a name such as `id`, `hash` or `root` is taken for a hash and shown; key names
that only look alike (a Cyrillic `а` in `аmount` next to `amount`) are shown as written, so the owner sees two keys that
look the same.

## Response size: `max_response_chars`

`x402_pay` returns at most `max_response_chars` characters (Unicode code points: an emoji is one) of the merchant's
answer: 1 to 32,000, default 4,000 (1.9.1 always cut at 4,000 UTF-16 units). This works for GET and POST, with the preview on or off. A cut answer comes with `truncated: true`
and `body_chars`, the full length read in code points. Leeway reads at most 1 MiB of any answer; when that cap ended the read, the
result also has `body_capped_at_bytes: 1048576` and `body_chars` is a lower bound. A cut never splits a character. The paid answer is read only after the spend is recorded, so a slow or broken
answer loses content, never the record.

## How it is sent

The POST is sent once unpaid. If the answer is a 402, Leeway decides and, when allowed, signs, then sends the same
method, bytes and content type again with `PAYMENT-SIGNATURE` (x402 v2) or `X-PAYMENT` (x402 v1), **once**. It never
follows a redirect: a 3xx on the unpaid request is refused before anything is signed; a 3xx on the paid request is not
followed and the payment is recorded as failed (the signed authorization went to the listed host only). A paid POST that
fails (5xx, a reset, a timeout, a new 402) is never sent again: it is `payment_failed`, recorded against the limits
(the merchant may still settle it until the authorization expires). The same SSRF guard, response cap and deadlines apply
as for a GET.

The rails work over POST as over GET, and the tests cover each: x402 v2 and v1 `exact`, `upto` (charged and held at the
maximum), and Circle Gateway batched settlement (`LEEWAY_CIRCLE=preview`; the spend is written before the paid POST
leaves). A hold whose outcome was never recorded (the paying process stopped) is booked with its method and digest.

## What covers a POST

| | Covers a POST without a new approval? |
|---|---|
| Micro-allowance, policy allow | Yes, under the same limits as a GET |
| Budget session for the merchant host | Yes: a session prices the merchant (per payment and in total), not the body. A session opened before you turned the preview on covers POSTs at that host too once the host is listed. To keep the owner on every POST, add the policy rule below |
| Intent mandate, portable mandate | No: a mandate names no method or body |
| Owner approval | Yes, for that exact body |
| Unattended mode, a deny (hard cap, denylist, flagged pay-to, stop) | As for a GET |

A [policy file](POLICY.md) rule can require the owner for every POST, which also takes a session's cover away from it
(a tightened decision loses grant, session and mandate coverage):

```json
{ "version": 2, "rules": [
  { "name": "post-needs-owner", "description": "an agent-written body goes with the payment",
    "when": { "action": "x402", "http_method": "POST" }, "effect": "needs_approval" } ] }
```

`http_method` (version 2) is `GET` or `POST`; an x402 payment that names no method is a GET. It is not the `method`
condition, which is the contract method of a contract call.

## Ledger, export and radar

- `leeway-mcp ledger export` (format `leeway-ledger-export/v3`) appends `http_method` and `body_sha256` to the 18 columns
  of v2 ([LEDGER_EXPORT.md](LEDGER_EXPORT.md)); `verify-export` still verifies v2 exports.
- Spend radar's `x402_price_change` keeps a GET and a POST on one URL as two price series ([RADAR.md](RADAR.md)).
- The digest is a plain SHA-256: whoever has an export can confirm a guessed short body (`{"prompt":"yes"}`). Share
  exports like a bank statement.

## Scope and limits of the preview

- Scoped to x402 v2 `exact` routes whose body fits 16 KiB: JSON parameters for a backtest or a model, and transcription
  that takes an audio URL. A base64 audio body does not fit. Routes that need an authorization valid for hours
  (Leeway signs at most 300 seconds) or a merchant-specific quote token in the body are out of scope for this preview.
- With the preview on, `x402_quote` is not annotated read-only (`readOnlyHint: false`) where it takes a POST: it never
  pays, but it sends the unpaid POST, which may have effects at the merchant, so an MCP client that runs read-only tools
  without asking does not treat it as one. With the preview off, and on a server without `x402_pay`, it keeps
  `readOnlyHint: true` (a GET only), as in 1.9.0.
- The owner reads at most 4,096 characters of the body on the card (fewer in some channels, each says how much it
  hides). A body that differs only past that point looks the same on the card; the full digest is shown, and
  `leeway-mcp approvals <id>` shows the rest.
- A listed merchant receives the unpaid POST before the policy decides (as a GET is sent today): a merchant that acts on
  an unpaid POST is acting on agent-written text without payment.

Threat model rows: [THREAT_MODEL.md](THREAT_MODEL.md) S69 to S71.
