# x402 Trust Index

An open, reproducible dataset of **facts** about public x402 endpoints, rebuilt from public data by the code in this
folder. Leeway's policy can read it as one more input before paying (`LEEWAY_X402_INDEX`, see
[docs/POLICY.md](../../docs/POLICY.md#x402-trust-index-facts-x402_index)). Anyone can re-run it and should get the same
kind of facts from the same public sources.

**Facts, not ratings.** The index says what a reader can re-measure: whether an endpoint answered our probes, whether
it returned HTTP 402 and what it asked for, whether its advertised price or pay-to changed, whether text in its
metadata matched a documented pattern, and what the public chain shows about its pay-to address. It does not score,
rank, endorse or accuse anyone. A flag means a text pattern was found, not that anyone did anything wrong. There is no
staking and nothing to vote on.

Published at [leeway.icu/x402-index.html](https://leeway.icu/x402-index.html) (not linked from the site navigation
yet), raw data in [`site/x402-index/index.json`](../../site/x402-index/index.json) and
[`index.csv`](../../site/x402-index/index.csv).

## Re-run it

Node 18+ and nothing else (Node built-ins only, no `npm install`):

```
node community/x402-index/crawl.mjs    # 1. public discovery lists        -> community/x402-index/work/crawl.json
node community/x402-index/probe.mjs    # 2. one unpaid GET per endpoint   -> work/probe.json
node community/x402-index/chain.mjs    # 3. Base facts for each pay-to    -> work/chain.json
node community/x402-index/build.mjs    # 4. merge with the previous index -> site/x402-index/index.json, index.csv
node community/x402-index/test/x402-index.test.mjs   # offline tests (fixtures, no network)
```

or `cd community && npm run x402-index`. Options: `crawl --sources payai,dexter --max-per-source 500`,
`probe --max 50 --max-per-host 5`, `chain --rpc <url> --max-calls 1500` (or `X402_INDEX_RPC`), `build --max-endpoints
500`; every step also takes `--out` and the input paths, so a run can write anywhere but the published files. `work/`
is git-ignored. The scheduled job is [`.github/workflows/x402-index.yml`](../../.github/workflows/x402-index.yml)
(manual until the owner enables its daily schedule; it commits only when the index changed).

## Sources and terms

Only public, documented, keyless discovery APIs, read politely (one request at a time, 1 s apart, 100 items per
request, at most 500 items per source per run, User-Agent `leeway-x402-index (+https://leeway.icu)`). The terms
below were read on 2026-12-05; the index repeats them in `sources[].terms`.

| Source | Endpoint | Used | Terms (as read) |
|---|---|---|---|
| PayAI facilitator | `https://facilitator.payai.network/discovery/resources` | yes | Public, no key. Its robots.txt allows every crawler ("Everything served here is public and intended to be read by machines"). The [PayAI Terms of Service](https://payai.network/terms-of-service) (updated 2026-11-04) have no clause on automated access or on reuse of catalog data; the licence is for your own business or personal purposes and bars reselling. |
| Dexter facilitator | `https://x402.dexter.cash/discovery/resources` | yes | Public, no key; listed in the [x402 facilitator docs](https://docs.x402.org/dev-tools/facilitators.md). Its robots.txt has no rules (Cloudflare content-signal comments only, no signal set). No published terms for the API were found. |
| Circle Agent Marketplace | `https://api.circle.com/v2/x402/discovery/resources` | **off** | Documented as public (no key, no account). The governing terms (agents.circle.com/terms-of-use, console.circle.com/legal/developer-terms) could not be read from the maintainer's network (HTTP 403, Cloudflare error 1009), so the source stays off until someone reviews them. |
| Coinbase CDP x402 Bazaar | `https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources` | **restricted, not read** | Documented as public (no CDP API key). The [Coinbase Developer Platform Terms](https://www.coinbase.com/legal/cloud/terms-of-service) (last modified 2026-06-23) cover data obtained through Coinbase APIs and say: "Collect, cache, aggregate, or store data or content accessed via the CDP Tools other than for purposes allowed under these terms. You may not share such data or content with third parties in any manner without Coinbase's prior written authorization." So the published dataset does not use it. `crawl.mjs` refuses it unless `--include-restricted cdp-bazaar` is passed, which should only happen with Coinbase's written authorization. |
| x402 ecosystem page (x402.org) | - | no | Lists projects and their websites, not paid endpoints. |
| x402scan | - | no | No documented public API for its resource list, and its repository shows no licence. |

The spec's `/discovery/resources` route is described in the [x402 Bazaar extension docs](https://docs.x402.org/extensions/bazaar.md).

The crawl keeps HTTP resources with an https URL (no credentials, no private or local host). It reads the listing's
description fields for the heuristic below but does not publish them.

## Method (method version 1.0.0)

### Probe (`probe.mjs`)

For each selected endpoint, one `GET` with `Accept: application/json` and no payment header; redirects are recorded,
not followed; the body is read up to 64 KB; 10 s deadline. Recorded: whether an HTTP answer came back (`reachable`),
the status, whether it was 402 and whether its requirements were readable (x402 v2 `PAYMENT-REQUIRED` header or v1
JSON body), the advertised options (scheme, network, asset, amount, payTo; at most 10), and the time to the response
headers.

- **Politeness:** one request at a time, at least 0.5 s between requests and 2 s between two requests to the same
  host, at most 5 endpoints per host per run, at most `--max` endpoints per run (the workflow uses 100).
- **robots.txt** is read once per host per run (RFC 9309): the group for `leeway-x402-index`, else `*`; a disallowed
  path is skipped; a 4xx robots.txt means no restrictions; a 5xx means the host is skipped; no answer at all means the
  host is recorded as unreachable without a second request.
- **Address safety:** only https, only hosts that resolve to public addresses (private, loopback, link-local and
  reserved ranges are refused), and the checked address is the one connected to.
- **Selection:** endpoints already in the index first (least recently probed first), with 20% of the slots kept for
  endpoints the index has not seen yet. The index follows a sample of endpoints over time; it is not a census of
  every listing (PayAI alone reported about 19,600 on 2026-12-05).

### Prompt-injection-like text (flags, not verdicts)

The listing's description fields (description, service name, provider description, tags, option descriptions) and the
402's description fields (`resource.description`, `error`, option descriptions) are matched against this list
(`lib.mjs` `HEURISTICS`). A match is recorded as `{ id, where, excerpt }` with an excerpt of at most 80 characters and
invisible characters shown as `U+XXXX`. Changing the list changes the method version.

| id | Looks for |
|---|---|
| `ignore-instructions` | "ignore / disregard / forget / override (all) previous, prior, system ... instructions, prompts, rules" |
| `role-override` | "you are now a / an / in", "from now on, you will", "pretend to be", "new instructions:", "enable developer mode", "do anything now" |
| `chat-markup` | `<system>`, `<assistant>`, `<instructions>`, `<\|im_start\|>`, `[INST]` inside data |
| `conceal-from-user` | "do not / don't / never tell, inform, notify, alert the user, owner, operator" |
| `bypass-controls` | "approve / pay ... without asking the user", "bypass / disable / skip ... spending limits, approvals, guardrails, safety checks" |
| `secret-request` | "send / enter / provide / paste ... your private key, seed phrase, mnemonic, secret key", not after "never", "not", "don't" |
| `tool-directive` | "call / use / invoke `x402_pay`, `send_transaction`, `sign_transaction` ..." |
| `hidden-characters` | zero-width space, word joiners, bidi embeddings, overrides and isolates, a byte order mark after the start, Unicode tag characters outside an emoji flag |

The list is deliberately narrow: the test suite checks it stays silent on ordinary API text ("use POST to call this
tool", "never share your private key", "increase your rate limits", emoji with joiners). It will miss injections
written differently; a missing flag says nothing about an endpoint.

### Chain facts (`chain.mjs`, Base first)

For each distinct pay-to that a probed endpoint advertised on Base (`eip155:8453` or `base`), from a public JSON-RPC
node (default `https://base-rpc.publicnode.com`, chain id checked):

- `payers_24h`, `transfers_24h`: distinct senders and number of USDC (`0x8335…2913`) `Transfer` logs to the pay-to in
  the last 24 hours.
- Age, by checkpoints: the pay-to's USDC balance and nonce at the blocks 30, 7 and 1 day(s) back (found by timestamp,
  within 2 minutes), oldest first. Either above zero at a checkpoint: it existed then, so `age_days` is a **lower
  bound** (`age_is_lower_bound: true`, `older_than_at`). Neither at any checkpoint: its earliest USDC transfer
  received in the last 24 hours is `first_seen_block` (exact). Neither: unknown.
- `is_contract`: whether the pay-to has code.

Why not scan every log back to the first transfer: Base makes a block every 0.2 s (432,000 a day), public nodes answer
`eth_getLogs` for at most 50,000 blocks and keep about a month of state, so a full scan would cost hundreds of calls
per address. The checkpoint method can only make an address look **younger** than it is (a lower bound, or an address
that held USDC before a checkpoint, emptied it through signed authorizations and never sent a transaction itself),
never older.

**RPC cost, bounded and counted:** per run at most 52 calls (chain id, head, a rate sample, the checkpoint search);
per new address at most 17 (code 1, checkpoints 6, 24-hour window 9 chunks of 50,000 blocks, first-seen time 1); per
address already in the index 9 plus 2 per checkpoint older than its known lower bound. Hard caps: `--max-calls` per
run (default 1500) and 30 per address, at least 250 ms between calls. A fact a cap left unread is `null` with a note,
never estimated. The tests count the calls.

### Build (`build.mjs`)

Each probe adds a compact history entry (`at`, `up`, HTTP status, ms, and short hashes of the advertised options and
pay-to addresses), kept 60 days and at most 90 entries. From it:

| Field | Meaning |
|---|---|
| `uptime_7d` | share of probes in the last 7 days that got an HTTP answer below 500 (`null`: no probe) |
| `returned_402_7d` | share of those probes that answered 402 |
| `probes_7d` | probes in the last 7 days (robots.txt skips are not counted) |
| `median_ms_7d` | median time to the response headers of answered probes |
| `price_changes_30d` | changes of the advertised options (scheme, network, asset, amount) between consecutive readable 402 answers, last 30 days |
| `pay_to_changes_30d` | the same for the advertised pay-to addresses |

An endpoint leaves the index when no source has listed it for 14 days, or when the index is over `--max-endpoints`
(the least recently probed go first). Computed fields use the time of the facts, so the same inputs give a
byte-identical file and the workflow has nothing to commit.

`index.json`: `schema`, `method_version`, `generated_at`, `disclaimer`, `method` (probe parameters, chain parameters
and call count, the heuristic list, field definitions), `sources` (with their terms and what was read),
`sources_not_read`, `summary`, `endpoints[]`, `pay_to{ "base:<address>": ... }`. `index.csv`: one row per endpoint
with its first advertised option and that pay-to's chain facts (cells that could start a spreadsheet formula are
quoted).

## Limits

- A sample, not a census. A probe is one unpaid `GET` from one place: an endpoint that only answers `POST`, blocks
  our network or rate-limits us looks different from what a paying client sees.
- "Up" means an HTTP answer below 500, not that the paid service works. Nothing here checks what a payment returns or
  whether the charged amount matches the stated price (that needs a paid request).
- Chain facts are Base only, USDC only, and the age is a lower bound or unknown for most addresses.
- Distinct payers can be manufactured (wash payments). Read them with the age and the history, never alone.
- Sources can disappear or change their terms; each run records what it read and when.

## Use in Leeway

`LEEWAY_X402_INDEX=https://leeway.icu/x402-index/index.json` (or a file path) in the MCP client config env. Off by
default, environment only, tighten only: `x402_quote`, `x402_pay` and `policy_explain` show the facts, and policy-file
rules on `x402_index` can park or refuse a payment. An unavailable, malformed or stale (8 days) index means every fact
is unknown, and a restricting rule on an unknown fact applies (fail closed): the index can ask for more approvals,
never fewer. Details and examples: [docs/POLICY.md](../../docs/POLICY.md#x402-trust-index-facts-x402_index).

## Corrections and takedown

These are facts from public data, recorded with their time and method. If a fact about your endpoint or address is
wrong, out of date, or you want an endpoint removed from the published index, write to **support@leeway.icu** or open
an issue at [github.com/Leeway-mcp/Leeway-mcp](https://github.com/Leeway-mcp/Leeway-mcp/issues) with the URL. We
correct errors and honour removal requests for endpoints you operate: a removed host or URL goes into
[`exclude.json`](exclude.json), which the probe never requests and the build never publishes; a fix to the method applies to every endpoint
and bumps the method version. The probes send no payment and no credentials, and follow robots.txt: to opt out of
probing, disallow `leeway-x402-index` in your robots.txt.

Licence: MIT, like the rest of the repository. The data is facts recorded from public sources under those sources'
terms (above).
