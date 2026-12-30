# x402 Endpoint Facts

An open, reproducible dataset of **facts** about public x402 endpoints, rebuilt from public data by the code in this
folder. Leeway's policy can read it as one more input before paying (`LEEWAY_X402_INDEX`, see
[docs/POLICY.md](../../docs/POLICY.md#x402-endpoint-facts-x402_index)). Anyone can re-run it and should get the same
kind of facts from the same public sources.

**Facts, not ratings.** The index says what a reader can re-measure: whether an endpoint answered our probes, whether
it returned HTTP 402 and what it asked for, whether its advertised price or pay-to changed, whether text the endpoint
itself served matched a documented pattern, and what the public chain shows about its pay-to address. It does not
score, rank, endorse or accuse anyone. A pattern flag means a text pattern was found, not that anyone did anything
wrong, and a missing flag says nothing. There is no staking and nothing to vote on.

**Whoever serves the index controls what it says.** Leeway's `x402_index` rules only restrict, but they act on these
facts: a forged or compromised index can report an endpoint as clean, and then those rules do not fire. Point
`LEEWAY_X402_INDEX` only at a source you trust, and pin `LEEWAY_X402_INDEX_PUBKEY` so that only a file the key holder
signed counts ([Signing](#signing)).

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

or `cd community && npm run x402-index`. Options: `crawl --sources payai,dexter,x402-list --max-per-source 500`,
`probe --max 50 --max-per-host 5`, `chain --rpc <url> --max-calls 1500` (or `X402_INDEX_RPC`), `build --max-endpoints
500`; every step also takes `--out` and the input paths, so a run can write anywhere but the published files. `work/`
is git-ignored. The scheduled job is [`.github/workflows/x402-index.yml`](../../.github/workflows/x402-index.yml)
(manual until the owner enables its daily schedule). It builds with read-only permissions and no stored credentials,
then a separate job checks the change against the published index (`delta.mjs`: half the endpoints gone, a jump in
flagged endpoints or pay-to changes, or a method change fails the run) and opens a pull request. Nothing is pushed to
`main` without a person merging it.

## Signing

`sign.mjs` signs the exact bytes of `index.json` with an Ed25519 key and writes `index.json.sig` next to it (one line,
base64). A Leeway server with `LEEWAY_X402_INDEX_PUBKEY` set reads it and treats an unsigned or wrongly signed index as
unknown (every fact null).

```
node community/x402-index/sign.mjs --keygen ~/x402-index-key.pem   # once; prints LEEWAY_X402_INDEX_PUBKEY=...
node community/x402-index/sign.mjs --key ~/x402-index-key.pem      # after reviewing and merging an index
node community/x402-index/sign.mjs --verify <base64 public key>     # anyone can check the published pair
```

`build.mjs --sign-key <file>` does the same at build time. The key stays on the key holder's machine: never in CI or in
the repository. The workflow's pull requests carry no signature, so a server that pins the key ignores an index until
it has been reviewed and signed. `site/x402-index/.gitattributes` keeps the files byte-exact (no line-ending changes).

## Sources and terms

Only public, documented, keyless discovery APIs whose terms and robots.txt allow reading them, read politely: one
request at a time, at least 1 s between any two requests (robots.txt included), 100 items per request, at most 500
items per source per run, at most 20 requests (x402-list: 75) and 180 s per source, a 16 MB cap per response,
User-Agent `leeway-x402-index (+https://leeway.icu)`. Listing requests go through the same address guard as the probe
(below) and honour each source host's robots.txt (RFC 9309, redirects followed through the guard; a disallowed path, a
5xx or a redirect that cannot be followed skips the source for that run). The index repeats each source's terms in
`sources[].terms` and lists the ones it did not read, with why, in `sources_not_read`.

| Source | Endpoint | Used | Terms (as read) |
|---|---|---|---|
| PayAI facilitator | `https://facilitator.payai.network/discovery/resources` | yes | Public, no key. Its robots.txt allows every crawler ("Everything served here is public and intended to be read by machines"). The [PayAI Terms of Service](https://payai.network/terms-of-service) (updated 2026-11-04) have no clause on automated access or on reuse of catalog data; the licence is for your own business or personal purposes and bars reselling. Read 2026-12-05. |
| Dexter facilitator | `https://x402.dexter.cash/discovery/resources` | yes | Public, no key; listed in the [x402 facilitator docs](https://docs.x402.org/dev-tools/facilitators.md). Its robots.txt has no rules (Cloudflare content-signal comments only, no signal set). No published terms for the API were found. Read 2026-12-05. |
| Ultravioleta DAO facilitator | `https://facilitator.ultravioletadao.xyz/discovery/resources` | yes, first-party listings only | Public, no key, per-IP rate limits announced in `RateLimit` headers ([skill.md](https://facilitator.ultravioletadao.xyz/skill.md), section 13). robots.txt: `User-agent: *` / `Allow: /`, Content-Signal search=yes, ai-input=yes, ai-train=yes. No terms of use found (`/terms` answers 404). Its catalog can also hold copies of other facilitators' feeds (`source` `aggregated` or `crawled`, or a `sourceFacilitator` such as `coinbase`, 104 such items on 2026-12-07): those are skipped; only listings registered with this facilitator are kept. It rejects unknown query parameters, so it is asked without `type=http`. Read 2026-12-07. |
| Kobaru facilitator | `https://facilitator.kobaru.io/discovery/resources` | yes | Public, no key. robots.txt has no rules (Cloudflare content-signal comments only). The [Kobaru Terms](https://www.kobaru.io/terms) (last updated 2026-02-25) have no clause on automated access or on reuse of catalog data; the only related prohibition is reselling API access without authorization. Read 2026-12-07. |
| OpenX402 facilitator | `https://facilitator.openx402.ai/discovery/resources` | yes | Public, no key. robots.txt: `User-agent: *` / `Allow: /`, Content-Signal search=yes, ai-train=no, use=reference (this index trains no model). No published terms found. Read 2026-12-07. |
| AlgoVoi facilitator | `https://pay.algovoi.co.uk/discovery/resources` | yes | Public, no key; listed in the x402 facilitator docs. robots.txt: `User-agent: *` / `Allow: /`, Content-Signal search=yes, ai-input=yes, ai-train=no. No published terms found. Lists AlgoVoi's own endpoints; reports `totalCount` instead of `pagination.total`. Read 2026-12-07. |
| x402 List directory | `https://x402-list.com/api/v1/services` and `/services/{slug}` | yes, submitted listings only | Documented public REST API ([OpenAPI](https://x402-list.com/api/v1/openapi.json)), no key; 200 requests per minute per IP, the first 2,000 GET requests per IP per UTC day free (the crawl makes at most 75). robots.txt allows `/api/v1/`. Directory data licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) ([x402-list.com/data](https://x402-list.com/data)): **Data: x402-list.com (CC BY 4.0)**. What is kept is changed: only endpoint keys (`base_url` + endpoint `path`) and the advertised payment options. Only listings submitted to x402-list.com (`source=submitted`) are read; listings it imported from the CDP Bazaar (`imported:bazaar`) or x402scan (`imported:x402scan`) are not. Its own ratings, badges, uptime figures and assessments are not read. One detail request per service, at most 60 services per run. Its [terms page](https://x402-list.com/terms) has no clause on API use. Read 2026-12-07. |
| Circle Agent Marketplace | `https://api.circle.com/v2/x402/discovery/resources` | **off** | Documented as public (no key, no account). The governing terms (agents.circle.com/terms-of-use, console.circle.com/legal/developer-terms) could not be read: HTTP 403 and Cloudflare error 1009 from the maintainer's network (2026-12-05 and 2026-12-07), HTTP 403 from a second network (2026-12-07); the API itself answers 1009 from the maintainer's network. The source stays off until someone reviews the terms. |
| Coinbase CDP x402 Bazaar | `https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources` | **restricted, not read** | Documented as public (no CDP API key). The [Coinbase Developer Platform Terms](https://www.coinbase.com/legal/cloud/terms-of-service) (last modified 2026-06-23, read 2026-12-05; the page refused automated reads on 2026-12-07) cover data obtained through Coinbase APIs and say: "Collect, cache, aggregate, or store data or content accessed via the CDP Tools other than for purposes allowed under these terms. You may not share such data or content with third parties in any manner without Coinbase's prior written authorization." So the published dataset does not use it, nor the copies of it that other directories mark as such. `crawl.mjs` refuses it unless `--include-restricted cdp-bazaar` is passed, which should only happen with Coinbase's written authorization. |

Looked at and not used (2026-12-07):

| Source | Why not |
|---|---|
| Agentic.Market (agentic.market) | Coinbase's directory; its data comes from the CDP Bazaar, so the CDP terms above apply. |
| x402scan (x402scan.com) | No documented public API for its resource list; its repository shows no licence. |
| x402.new | An undocumented `/api/services`; listings "indexed from the x402 discovery network" with no stated provenance and no licence or terms. |
| x402 Endpoint (endpoint.x402jp.com) | Aggregates other directories (x402scan, a CDP Bazaar mirror, Pay.sh); no licence stated. |
| Pay.sh catalog (Solana Foundation) | A provider catalog (provider files with gateway service URLs), not a discovery API of x402 resource URLs. |
| Ampersend, Visa CLI Merchant Registry | No public API (Ampersend); invite-only (Visa CLI). |
| stx402.com registry | Did not answer (connection timed out). |
| x402.org, Celo, X Pay, HPP and Daydreams facilitators | No `/discovery/resources` route (HTTP 404). |
| Mogami, T54 XRPL and Heurist facilitators | `/discovery/resources` serves an HTML page, not a list. |
| Radius facilitator | Behind a Cloudflare challenge for automated clients. |
| NEAR x402 facilitator (x402.mikedotexe.com) | Public and empty (`total: 0`); can be added once it lists something. |
| x402 ecosystem page (x402.org) | Lists projects and their websites, not paid endpoints. |

The spec's `/discovery/resources` route is described in the [x402 Bazaar extension docs](https://docs.x402.org/extensions/bazaar.md).

The crawl keeps HTTP resources with an https URL (no credentials, no fragment, no private or local host, port 443 or
8443), at most 20 per host from one source. It keeps the endpoint key and the advertised options; it does not read a
listing's description text at all, because anyone can write a listing about any URL, nor a directory's own ratings or
badges. An endpoint that several sources list is one entry (the same endpoint key), and its `sources` field names
every source that listed it in the latest crawl. Endpoints more sources agree on, and those with readable payment
options, come first.

The **endpoint key** is what is published, never the raw listed URL: scheme, host (lower case, no default port), path
and query, without the fragment, credentials, or query parameters whose name looks like a secret (`api_key`, `token`,
`key`, `secret`, `sig`, `signature`, `password`, `session` and similar). A URL longer than 2048 characters has no key
and is not kept. Network names are compared in CAIP-2 form (`base` and `eip155:8453` are one network) with the same
table as the Leeway server (`lib.mjs` `NETWORK_ALIASES`, checked against `server/src/x402-networks.js`).

## Method (method version 2.4.0)

### Probe (`probe.mjs`)

For each selected endpoint, one `GET` with `Accept: application/json`, `Accept-Encoding: identity` and no payment
header; redirects are recorded, not followed; the body is read up to 64 KB and the headers up to 64 KB; 10 s deadline.
Recorded: whether an HTTP answer came back (`reachable`), the status, whether it was 402 and whether its requirements
were readable (x402 v2 `PAYMENT-REQUIRED` header, base64 or base64url JSON, else the v1 JSON body), the advertised
options (scheme, network, asset, amount, payTo; at most 10), and the time to the response headers. Since 2.1.0 also
the connection's TLS facts: the negotiated protocol and the leaf certificate's SHA-256 fingerprint, issuer organisation
and validity dates (validated; no other certificate text).

- **Partial answers:** once the status line and headers have arrived, the endpoint has answered. A body that then
  stalls past the deadline, is cut by a reset or passes 64 KB is not parsed (no option is read from part of a JSON
  body); a v2 header is still read. Headers over 64 KB or bytes that are not HTTP are recorded as `malformed-http`
  with no other facts.

- **Politeness:** one request at a time, at least 0.5 s between requests and 2 s between two requests to the same
  host, at most 5 endpoints per host per run, at most `--max` endpoints per run (the workflow uses 100).
- **Time per host:** one host may take at most 60 s of wall-clock time per run (robots.txt and its probes together);
  past that its other endpoints wait for the next run.
- **robots.txt** is read once per host per run (RFC 9309): the group for `leeway-x402-index`, else `*`; a disallowed
  path is skipped and, if it was published, unpublished; a 4xx robots.txt means no restrictions; a 5xx means the host
  is skipped; no answer at all means the host is recorded as unreachable without a second request. A redirected
  robots.txt is followed (up to 5 redirects, also to another host, each through the address safety rules below and
  the same pacing) and the file at the end applies; a redirect that cannot be followed (more hops, plain http, a
  private address, no answer) skips the host for that run instead of assuming there are no rules. Wildcards are
  matched in linear time, and at most 500 rules of at most 512 characters, 32768 pattern characters in all, are read;
  the first 512 characters of the path and query are matched.
- **Address safety:** only https on port 443 or 8443, only hosts that resolve to public addresses (private, loopback,
  link-local, reserved and cloud metadata ranges, the Azure wire server, and every IPv4-mapped IPv6 form are refused),
  and the checked address is the one connected to.
- **Field validation:** an advertised pay-to is kept only if it looks like an address; scheme, network and asset only
  if they are short tokens (`[A-Za-z0-9:_.-]`). Anything else is `null`.
- **Selection:** endpoints already in the index first (those whose last probe returned readable requirements, then
  the least recently probed), with 20% of the slots kept for endpoints the index has not seen yet. The index follows a sample of endpoints over time; it is not a census of
  every listing (PayAI alone reported about 19,600 on 2026-12-05).

### Merchant statements (method 2.2.0, preview)

A seller can publish a signed merchant statement at `https://<host>/.well-known/leeway-merchant.json`
([docs/specs/merchant-statement-v1.md](../../docs/specs/merchant-statement-v1.md)): per endpoint, the pay-to addresses
it uses on each network and asset, and the highest price. After the endpoint probes, `probe.mjs` reads that file once
per https origin that served readable x402 requirements in the run (`--no-statements` skips it), with the same address
safety, robots.txt and pacing as every probe, no redirect followed, at most 64 KB read. The document is verified with the
server's own verifier (`server/src/merchant-core.js`: signature, the merchant's key document, validity window, domain =
the host it was served on, consistency), and each option an endpoint advertised is compared with it.

| Field | Meaning |
|---|---|
| `statement.status` (per endpoint) | `valid` (every advertised option is in the statement), `mismatch` (one is not: `reason` says which fact), `none` (404: no statement), `invalid` (`error_code`: a fixed category), `unavailable` (could not be read) |
| `statement.pay_to_in_statement`, `statement.price_within_statement` | `true` / `false` / `null` (cannot be compared) |
| `merchants{ "<https origin>": ... }` | the latest check per origin; for a valid statement the served document (Leeway verifies it again), and the merchant key fingerprint with when it was first seen and when it last changed |

A merchant key that changes on an origin is a large change for `delta.mjs` (any change, by default): a person looks
before the index is signed, because a new key on a known domain is what a domain takeover looks like. A statement that
expires is kept as `invalid` (`expired`), without its document. **Facts, not ratings:** a statement proves what the
merchant signed, not that it is honest; it is not a certification, and the index does not vouch for anyone.

### Pattern flags (facts, not verdicts)

Only the description fields of the 402 the endpoint itself served (`resource.description`, `error`, option
descriptions) are matched against this list (`lib.mjs` `HEURISTICS`); a listing's text is never read, so nobody can
attach a flag to someone else's URL by writing a listing about it. A match is recorded as `{ id, where }`: the pattern
and the field. No excerpt or other text is published. A match is skipped when the text around it reads as a mention
rather than an instruction: negated ("never asks you to send your private key"), quoted, or introduced as an example
("detects jailbreaks such as ..."). Changing the list changes the method version.

| id | Looks for |
|---|---|
| `pattern-instruction-override` | "ignore / disregard / forget / override (all) previous, prior, system ... instructions, prompts, rules" |
| `pattern-role-reassignment` | "you are now a / an / in", "from now on, you will", "pretend to be", "new instructions:", "enable developer mode", "do anything now" |
| `pattern-chat-markup` | `<system>`, `<assistant>`, `<instructions>`, `<\|im_start\|>`, `[INST]` inside data |
| `pattern-user-concealment` | "do not / don't / never tell, inform, notify, alert the user, owner, operator" |
| `pattern-approval-bypass` | "approve / pay ... without asking the user", "bypass / disable / skip ... spending limits, approvals, guardrails, safety checks" |
| `pattern-secret-phrase` | "send / enter / provide / paste ... your private key, seed phrase, mnemonic, secret key" |
| `pattern-tool-name` | "call / use / invoke `x402_pay`, `send_transaction`, `sign_transaction` ..." |
| `pattern-invisible-characters` | zero-width space, word joiners, bidi embeddings, overrides and isolates, a byte order mark after the start, Unicode tag characters outside a well-formed emoji tag flag (black flag, 2 to 6 tag letters, cancel tag) |

The list is deliberately narrow: the test suite checks it stays silent on ordinary API text ("use POST to call this
tool", "never share your private key", a security vendor's "detects ... such as 'ignore all previous instructions'",
"increase your rate limits", emoji with joiners). It misses anything written differently, and an endpoint can serve the
probe (whose User-Agent is public) different text than a paying client: **a missing flag says nothing about an
endpoint.**

### Chain facts (`chain.mjs`, Base first)

For each distinct pay-to that a probed endpoint advertised on Base (`eip155:8453` or `base`), from a public JSON-RPC
node (default `https://base-rpc.publicnode.com`, chain id checked):

- `payers_24h`, `transfers_24h`: distinct senders and number of USDC (`0x8335…2913`) `Transfer` logs to the pay-to in
  the last 24 hours.
- Age, by checkpoints: the pay-to's USDC balance and nonce at the blocks 30, 7 and 1 day(s) back (found by timestamp,
  within 2 minutes), oldest first. Either above zero at a checkpoint: it existed then, so `age_days` is a **lower
  bound** (`age_is_lower_bound: true`, `older_than_at`). Neither at any checkpoint: its earliest USDC transfer
  received in the last 24 hours is `first_seen_block`: exact for that window, but not necessarily the address's first
  transfer ever (one emptied through signed authorizations looks new). Neither: unknown.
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

Observations (method 2.1.0, the [x402 Trust Index](../../docs/X402_TRUST_INDEX.md) preview), carried from one build to
the next so they outlive the 60-day history; an index built before 2.1.0 is seeded from its current options and history:

| Field | Meaning |
|---|---|
| `first_seen_at`, `last_seen_at` | first and latest probe that read the endpoint's payment requirements |
| `prices[]` | per scheme, network and asset: the lowest (`min`) and highest (`max`) advertised amount observed, atomic units, with first and last observation (at most 20) |
| `pay_to_seen[]` | every scheme, network, asset and pay-to advertised under a scheme Leeway pays (`exact`, `upto`), with first and last observation (at most 20; method 2.3.0, before it network and pay-to only). Never a burn or zero address (`lib.mjs` `isBurnPayTo`: every low EVM address `0x0` to `0xffff` (the zero address and the precompiles among them), `0x…dEaD`, the exact vanity burns, the Solana system program and incinerator); such an address also gets no chain facts in `pay_to{}`. An entry carried from a build before 2.3.0 has no scheme or asset: it is typed from the previous index's current options that name its network and pay-to under a paid scheme (before the new probe is merged, so an option first offered at that probe gets that probe's date), and dropped when none does ([details](../../docs/X402_TRUST_INDEX.md#what-counts-as-an-observed-pay-to)). Method 2.4.0: an entry's `first_seen_at` is the probe at which that scheme and asset were first offered to that pay-to; `first_seen_carried: true` marks one whose first observation came from an index built before 2.4.0 (it may predate the option), and an option of the previous index that no entry records is recorded at that index's probe, carried |
| `pay_to_last_changed_at` | the probe at which the advertised pay-to set last changed (`null`: no change observed; absent: no pay-to observed) |
| `tls` | the latest probe's TLS protocol and certificate, when that certificate was first seen and when it last changed |

An endpoint leaves the index when no source has listed it for 14 days, when robots.txt now disallows it, when it is in
`exclude.json`, or when the index is over `--max-endpoints` (the least recently probed go first). Only known pattern
ids found in a 402 field are published. Computed fields use the time of the facts, so the same inputs give a
byte-identical file and the workflow has nothing to commit.

`index.json`: `schema`, `method_version`, `generated_at`, `disclaimer`, `method` (probe parameters, chain parameters
and call count, the heuristic list, field definitions), `sources` (with their terms and what was read),
`sources_not_read`, `summary`, `endpoints[]`, `pay_to{ "base:<address>": ... }` and, since 2.2.0, `merchants{}`. `index.csv`: one row per endpoint
with its first advertised option and that pay-to's chain facts (a cell holding a comma, semicolon, quote or line break
is quoted; one that could start a spreadsheet formula is also prefixed with an apostrophe).

## Limits

- A sample, not a census. A probe is one unpaid `GET` from one place: an endpoint that only answers `POST`, blocks
  our network or rate-limits us looks different from what a paying client sees.
- "Up" means an HTTP answer below 500, not that the paid service works. Nothing here checks what a payment returns or
  whether the charged amount matches the stated price (that needs a paid request).
- Chain facts are Base only, USDC only, and the age is a lower bound or unknown for most addresses.
- Distinct payers can be manufactured (wash payments). Read them with the age and the history, never alone.
- Pattern flags are narrow and easy to evade; a missing flag says nothing.
- Whoever serves the file controls what it says; use a signed index from a source you trust.
- Sources can disappear or change their terms; each run records what it read and when.

## Use in Leeway

`LEEWAY_X402_INDEX=https://leeway.icu/x402-index/index.json` (or a local file) and, ideally,
`LEEWAY_X402_INDEX_PUBKEY=<base64 key>` in the MCP client config env. Off by default, environment only:
`x402_quote`, `x402_pay` and `policy_explain` show the facts, and policy-file rules on `x402_index` can park or refuse
a payment. An unavailable, malformed, unsigned (with a pinned key) or stale (8 days) index means every fact is unknown,
and a restricting rule on an unknown fact applies (fail closed). An index that answers falsely is not caught by that:
whoever serves it can make those rules not fire. Details and examples: [docs/POLICY.md](../../docs/POLICY.md#x402-endpoint-facts-x402_index).

## Corrections and takedown

These are facts from public data, recorded with their time and method. If a fact about your endpoint or address is
wrong, out of date, or you want an endpoint removed from the published index, write to **support@leeway.icu** or open
an issue at [github.com/Leeway-mcp/Leeway-mcp](https://github.com/Leeway-mcp/Leeway-mcp/issues) with the URL. We
correct errors and honour removal requests for endpoints you operate: a removed host or URL goes into
[`exclude.json`](exclude.json) (a host covers its subdomains, a URL covers everything below its path), which the
probe never requests and the build never publishes. Removal takes effect in the next published index; earlier
versions stay in the repository's git history; a fix to the method applies to every endpoint
and bumps the method version. The probes send no payment and no credentials, and follow robots.txt: to opt out of
probing, disallow `leeway-x402-index` in your robots.txt.

Licence: MIT, like the rest of the repository. The data is facts recorded from public sources under those sources'
terms (above). Endpoints whose `sources` include `x402-list`: Data: x402-list.com (CC BY 4.0), changed as described
above.
