# x402 Trust Index (preview)

> **Status:** preview, since 1.5.0. Off by default. It builds on
> [x402 Endpoint Facts](../community/x402-index/README.md) (shipped in 1.0.0 as an MVP) and adds what the probes
> **observed over time** about each endpoint, plus four policy facts that use it.

The name says "trust index", but the index does not decide whom to trust. It records **facts we observed** about public
x402 endpoints: which pay-to addresses they advertised, on which networks and assets, at what prices, since when, and
what TLS certificate they served. It has no scores and no labels such as "safe", "trusted" or "verified", and nothing
in it endorses or accuses anyone. Your policy file decides what an observed fact means for your agent.

## What is new compared to x402 Endpoint Facts

| | x402 Endpoint Facts (1.0.0) | Trust Index (this preview) |
|---|---|---|
| Index method | 2.0.0 | 2.1.0 (additive: a 1.x server reads it as before) |
| Per endpoint | latest advertised options, uptime and 402 share over 7 days, price and pay-to change counts over 30 days, pattern flags | the same, plus first and last observation, observed price ranges, every pay-to seen, when the pay-to last changed, TLS facts |
| Policy facts | `listed`, `uptime_7d`, `returned_402_7d`, `price_changes_30d`, `flags`, `pay_to_matches`, `age_days`, `payers_24h` | the same, plus `pay_to_seen_for_endpoint`, `pay_to_seen_for_host`, `price_over_max_pct`, `pay_to_changed_days`; pay-to facts compare the network too |
| Rollback | none | an index older than one already accepted from the same source and key is stale (every fact unknown) |
| Ledger | the facts in a spend entry's `action.x402Index` | also in `policy_denied` and `approval_requested` events, with the index's status and the category of its load error; the reason of every index rule names the facts it used |

## The index file

`index.json`, schema `leeway-x402-index`, `method_version` `2.1.0`, built by
[`community/x402-index/build.mjs`](../community/x402-index/build.mjs). Each entry in `endpoints[]` keeps the 2.0.0
fields and adds:

| Field | Meaning |
|---|---|
| `url`, `key` | The endpoint key: scheme, host (lower case, no default port), path and query, without fragment, credentials or secret-looking query parameters |
| `first_seen_at`, `last_seen_at` | First and latest probe that read the endpoint's payment requirements (a readable 402) |
| `prices[]` | Per scheme, network and asset: `min` and `max`, the lowest and highest amount advertised in any readable 402 the probes saw, in the asset's atomic units, with `first_seen_at` and `last_seen_at`. Observed prices, not what a payment is charged. At most 20, the most recently seen kept |
| `pay_to_seen[]` | Every `scheme`, `network`, `asset` and `pay_to` (method 2.3.0; before it, `network` and `pay_to` only) the endpoint advertised in a readable 402 under a scheme Leeway pays (`exact`, `upto`), with first and last observation. Never a burn or zero address ([what counts as an observed pay-to](#what-counts-as-an-observed-pay-to)). At most 20 |
| `pay_to_last_changed_at` | The probe at which the advertised pay-to set last differed from the previous readable 402. `null`: no change observed. Absent: no pay-to observed |
| `tls` | The latest probe's TLS `protocol`, the leaf certificate's `cert_sha256`, `issuer` (organisation), `not_before`, `not_after`, when that certificate was first seen (`cert_first_seen_at`) and when the certificate last changed (`cert_changed_at`). Facts about one connection, not a judgement: the probe already refuses a certificate Node.js does not trust |
| `sources`, top-level `sources[]` | Which public discovery lists named the endpoint, and each source's terms as read (source notes) |

Observations are carried from one build to the next, so they outlive the 60-day probe history. An index built before
2.1.0 is upgraded on the next build: its current options and history seed the observations. Everything is
deterministic: the same inputs give a byte-identical file.

**Signed, with a pinned publisher key.** `community/x402-index/sign.mjs` signs the exact bytes of `index.json` with
Ed25519 and writes `index.json.sig`. A Leeway server with `LEEWAY_X402_INDEX_PUBKEY` (base64 SPKI) reads the signature
and treats an index without a valid one as `unverified`: every fact unknown. A set key that is not a valid Ed25519 key
also makes every fact unknown; it is never ignored. The key stays on the key holder's machine, never in CI.

**Never older than one already accepted.** A signature proves who made an index, not that it is the newest: an older
signed index (from before a pay-to change, say) still verifies. So the server keeps the newest `generated_at` it
accepted per source and pinned key (no key counts as a key of its own) in `x402-index-seen.json`, in the state folder
next to the ledger (`LEEWAY_LEDGER`'s folder, by default `~/.leeway-mcp`). The record holds hashes of the source and
key, never the URL or path; it is written atomically under a file lock and only ever raised, so several servers on one
machine can share it, and each process also remembers the newest it accepted. The comparison is made again under the
lock: an index older than one another server recorded meanwhile is refused too. An index older than the record is
**stale** (error category `rollback`): its facts are shown, and the policy sees every fact as unknown, as for an index
older than 8 days. An index with the same `generated_at` is accepted (the builder keeps `generated_at` when nothing
changed). A record that cannot be read makes every fact unknown (`rollback_state`) and is never overwritten; one that
cannot be written leaves only the process's memory as the check. `doctor` names each case. If a publisher really
withdraws an index and serves an older one, the owner removes `x402-index-seen.json` (or waits for a newer index);
removing it forgets which indexes were accepted, so whoever can delete files in the state folder can reset the check.

## Using it in a policy

```
LEEWAY_X402_INDEX=https://leeway.icu/x402-index/index.json   # or a local file; environment only
LEEWAY_X402_INDEX_PUBKEY=<base64 Ed25519 public key>          # strongly recommended
LEEWAY_POLICY_FILE=/path/to/leeway.policy.json
```

Nothing happens until both are true: `LEEWAY_X402_INDEX` is set **and** your policy file has rules on `x402_index`.
Without such rules the index is only shown next to a quote or payment and never changes a decision.

| Fact | Type | Meaning |
|---|---|---|
| `pay_to_seen_for_endpoint` | `true` / `false` | The pay-to the live 402 advertises, on its network, is one the index observed on this exact endpoint (same endpoint key: scheme, host, path and query), in its `pay_to_seen` or its current options. Unknown when the endpoint is not listed under its exact key or the index observed no pay-to there |
| `pay_to_seen_for_host` | `true` / `false` | The same on any endpoint of the same origin (scheme, host and port). **Origin-wide:** on a multi-tenant origin (a gateway, marketplace or proxy that serves many payees under one host) it is true for any pay-to the index observed for any tenant, so it does not tie the pay-to to the endpoint being paid. Use `pay_to_seen_for_endpoint` to park unknown pay-tos; this fact suits single-operator hosts, or as an extra signal. Unknown when the origin is not in the index or the index observed no pay-to there |
| `price_over_max_pct` | range, from 0 | How far the live amount is above the highest amount observed for this exact endpoint, scheme, network and asset, in percent, rounded up to 0.0001 (so any amount above the max is above 0) and capped at 1,000,000. 0 at or below the observed max. Unknown when the endpoint is not listed under its exact key or no amount was observed for that option |
| `pay_to_changed_days` | range, from 0 | How long the index observed the origin's pay-to unchanged: days from the later of the last observed pay-to change and the latest first observation of an endpoint there, **up to the newest readable observation on the origin** (`last_seen_at`; days after it are not counted), floored to 0.1. Exact when the start is an observed change. Otherwise a **lower bound** (the index has not watched long enough to know more): a rule matches only when every value from the bound up would match, fails only when the bound is above its `max`, and is otherwise unknown, so it fails closed. So a host first observed 3 days ago is unknown to `{ "max": 14 }` (the rule applies), and one observed for 60 days without a change does not match it. **The live pay-to counts:** a live pay-to the index never observed on the origin, or one it observed that is no longer in the current options (of this endpoint, or of the origin for a path the index does not list), is a change now: `0`, exact. **Per (scheme, asset), method 2.4.0 (1.13):** the count also restarts, exact, when the live option itself (its scheme, network and asset, to that pay-to) was first offered on the origin, when that is later than the start above ([below](#what-counts-as-an-observed-pay-to)). Unknown when the newest readable observation on the origin is more than two probe intervals older than the index (the probe runs once a day, so two days), when a live pay-to is given but has no network that can be compared, when an endpoint of the origin with an observed pay-to lacks the change time (a 2.0.x entry), has neither a change nor a first observation, or a time is invalid or in the future |

Pay-to facts (`pay_to_matches`, `pay_to_seen_for_endpoint`, `pay_to_seen_for_host`, and the live pay-to in
`pay_to_changed_days`) compare the pay-to **and its network**: the live option's network (an x402 v1 name such as
`base-sepolia`, a Leeway chain name such as `sepolia`, or its CAIP-2 id `eip155:84532`) must be the observation's, so an
address observed on one chain says nothing about the same address on another. The names are matched through one table
derived from the server's chain list (`server/src/x402-networks.js`); the index builder uses a checked copy of it. Addresses: EVM
hex compared case-insensitively, other ids (base58) exactly. An observation without a valid network never matches, and
a live option without one leaves these facts unknown.

### What counts as an observed pay-to

Since 1.11, only an option under a scheme Leeway pays (`exact` or `upto`, matched exactly as Leeway pays them: `Exact`
is another scheme) is a pay-to observation, and a burn or zero address never is. A merchant's own scheme (any other name)
or an option that pays a burn address says nothing about where a paid option's money goes, so it
never makes `pay_to_matches`, `pay_to_seen_for_endpoint` or `pay_to_seen_for_host` true, and it is not one of the
origin's current pay-tos for `pay_to_changed_days`. The burn and zero addresses are every low EVM address `0x0` to
`0xffff` (since 1.12; 1.11 had the zero address and the precompiles `0x…0001` to `0x…0011` and `0x…0100` only: no key
signs for a low address and a contract address is a hash, so what lives there is a precompile such as `ecrecover` at
`0x…0001` or a chain's system address such as ArbOS on Arbitrum), `0x000000000000000000000000000000000000dEaD`, and on Solana the system program id
(`11111111111111111111111111111111`) and the incinerator (`1nc1nerator11111111111111111111111111111111`). The EVM part
is a wider set than the one the transaction firewall leaves out of the recipients it reads and binds. Only x402 and MPP
payments and (1.12) the Firewall's EIP-3009 `TransferWithAuthorization` and x402 upto witness transfer (`witness.to`)
refuse these addresses: a plain transfer or an MCP gateway spend to `0x…dEaD` is decided by the limits like any other, because
an owner may burn tokens there on purpose. Addresses compare case-insensitively, the `0x` prefix included.

- `x402_pay`, `x402_quote` and `x402_authorize` refuse an EVM pay-to that is one of these addresses outright, with or
  without an index, inside the micro-allowance, a grant, a session or a mandate alike: nothing is signed, reserved or
  recorded, and the refusal names the address and says to ask the merchant for the address it is actually paid at. When
  the merchant also offers a payable option with a real pay-to, that one is paid (the merchant's order, as always). MPP
  refuses such a `recipient` the same way. So the facts below matter where no payment is attempted: `policy_explain`
  and the approval line built from the facts.
- A live pay-to that is a burn address matches nothing: these facts are `false` (or unknown when the endpoint observed
  no other pay-to), `pay_to_changed_days` is `0`, and `age_days` and `payers_24h` are unknown, because a burn address's
  long, busy history says nothing about a payee. The tools show `pay_to_is_burn: true` next to the facts and the
  approval line starts with "pay-to is a burn or zero address", also when the index cannot answer. It is not a policy
  fact: it is a property of the address that needs no index, and as an `x402_index` fact it would be unknown whenever
  the index is unavailable, so a deny rule on it would refuse every payment then. The facts above already make the
  example rules and the policy templates park or refuse such a payment.
- A live option under a scheme Leeway does not pay leaves the pay-to facts unknown. (`x402_pay` refuses such a scheme
  before it pays.)
- The index builder records `pay_to_seen` the same way and reads no chain facts for a burn address. An index built
  before this rule is filtered when it is read: its `pay_to_seen` entries carry no scheme, so an entry is left out when
  it is a burn address, or when the endpoint's current options name that network and pay-to only under schemes Leeway
  does not pay. The next build drops the same entries. An older entry for a pay-to that no current option names still
  counts: its scheme was not recorded.
- The options themselves stay in `accepts` and `prices`: they are what the endpoint advertised.

**1.12: the asset and the scheme are part of the match (method 2.3.0).** With an index of method 2.3.0 or later, a
pay-to observation is the whole option: scheme, network, asset and pay-to. `pay_to_matches`, `pay_to_seen_for_endpoint`,
`pay_to_seen_for_host` and the origin's current pay-tos for `pay_to_changed_days` compare the live option on all four.
So an `exact` option for a token Leeway does not pay (or an option on a network Leeway does not pay) no longer makes its
pay-to a known pay-to for a USDC payment, and an address observed only under `exact` is not known for an `upto`
payment. In detail:

- The builder records one `pay_to_seen` entry per (scheme, network, asset, pay-to), with `scheme` and `asset` in it.
- A 2.3.0 index entry without a paid `scheme` and an `asset` is not an observation (it cannot be compared).
- The live option must name its scheme and asset. `policy_explain` gives neither, so with a 2.3.0 index its pay-to
  facts are unknown (fail closed); `x402_quote` and `x402_pay` compare the live option.
- An index older than 2.3.0 (2.1.x, 2.2.x) is read as before: (network, pay-to), with the filter above. Its entries
  have no scheme or asset to compare.
- The first 2.3.0 build from a 2.2.x index types each older entry from the previous index's own current options (what
  it last saw offered) that name its network and pay-to under a paid scheme, keeping its first observation, before the
  new probe is merged: a (scheme, asset) first offered at that probe gets that probe's first observation. An older
  entry no such option names is dropped: what it was observed for is not known. A retired pay-to served again then reads as never observed, a change now (`0`,
  exact), as a new pay-to does.

**1.13: pay_to_changed_days per (scheme, asset) (method 2.4.0).** Before, the count restarted only when the origin's
set of pay-to addresses changed. An address the index had observed for months under `exact` for one token kept its
months when the merchant started offering `upto`, or another asset, to it. With an index of method 2.4.0 or later:

- Each `pay_to_seen` entry's `first_seen_at` is the probe at which that (scheme, network, asset, pay-to) option was
  first offered. For the live option, Leeway takes the earliest such time on the origin. When it is later than the
  start above (the last observed pay-to change and the latest first observation of an endpoint), the count starts
  there and is exact: the index read the origin before the option was offered. The host view shows it as
  `pay_to_option_first_offered_at`.
- Other options are not affected. A new `upto` option to X does not restart the count of the `exact` USDC option to X
  or of another address's options.
- An entry with `first_seen_carried: true` counts as before 2.4.0. Its first observation came from an index built
  before 2.4.0, so the option may have been offered earlier. The first 2.4.0 build marks every entry it carries over
  from a 2.3.0 or older index this way. It also marks an option of the previous index that no entry records, recorded at
  that index's probe.
- A non-carried entry of the live option with no valid first observation, or one in the future, leaves the fact
  unknown (fail closed).
- With no live option (`policy_explain`), and with an index older than 2.4.0 (2.3.x, 2.2.x, 2.1.x), the count is read as
  before.

**1.12: addresses that are never a payee.** The burn set above gains the whole low range `0x0` to `0xffff` and the
exact vanity burn `0xdead000000000000000042069420694206942069` (an exact list, no pattern: an address that only looks
like a burn is never guessed); the builder's copy (`lib.mjs`) is the same, so such an address is never an observed
pay-to and gets no chain facts. On the pay side, `x402_pay`, `x402_quote`, `x402_authorize`, MPP and the Firewall's
EIP-3009 signing also refuse a pay-to that is never a payee, though it is not a burn address and the index facts treat
it as any other address: Leeway's own pinned contracts, the pinned stablecoins and the public executor contracts
([docs/POLICY.md](POLICY.md#pay-tos-that-are-never-paid)).

The three example rules:

```json
{ "version": 1, "rules": [
  { "name": "park-unseen-pay-to", "when": { "action": "x402", "x402_index": { "pay_to_seen_for_endpoint": false } }, "effect": "needs_approval" },
  { "name": "park-price-jump", "when": { "action": "x402", "x402_index": { "price_over_max_pct": { "min": 25 } } }, "effect": "needs_approval" },
  { "name": "deny-recent-pay-to-change", "when": { "action": "x402", "x402_index": { "pay_to_changed_days": { "max": 14 } } }, "effect": "deny" }
] }
```

- "Park if the pay-to is not one the index has seen for this endpoint": `pay_to_seen_for_endpoint: false`,
  `needs_approval`. It also parks every endpoint the index does not list under its exact key (unknown fails closed).
  `pay_to_seen_for_host: false` parks less, but on a multi-tenant origin it lets any tenant's pay-to through (above).
- "Park if the price is more than 25% above the index's observed max": `price_over_max_pct: { "min": 25 }` (ranges
  are inclusive: 25% exactly parks).
- "Deny hosts whose pay-to the index saw change within 14 days": `pay_to_changed_days: { "max": 14 }`, `deny`. It also
  refuses a host the index has observed for 14 days or less without a change (the history is too short to say), a live
  pay-to the index never observed on the host or no longer sees advertised there (a change now), and a host the probes
  have not read for more than two days.

They combine with the other `x402_index` facts and every other condition ([docs/POLICY.md](POLICY.md#x402-endpoint-facts-x402_index)).
`policy test` fixtures take them in `input.x402_index`; `"pay_to_changed_days": 3` is a lower bound there too, unless
the fixture adds `"pay_to_changed_days_exact": true`.

## Fail closed

The policy file can only restrict, and nothing the index says can take a decision below the environment policy (the
limits, the allowlist, the micro-allowance, sessions and grants decide first; the policy file can only park or refuse
more). On top of that:

- **Unknown facts fail closed.** A fact the index does not have is unknown, and a `deny` or `needs_approval` rule that
  tests an unknown fact applies. That covers an unset index, a load error (unreachable, too large, malformed), an
  unsigned or wrongly signed index while a key is pinned, a stale index (generated more than 8 days ago, or older than
  one already accepted from the same source and key: shown, but the policy sees every fact as unknown), an unreadable
  rollback record, a history too short for a `pay_to_changed_days` range, an origin the probes have not read for more
  than two probe intervals, an endpoint or origin the index does not have, and a URL longer than 2048 characters (it
  has no endpoint key; `x402_pay`, `x402_quote` and `policy_explain` refuse such a `url`). So a missing or stale index
  never makes a payment pass that a working index would have parked or refused. The tests check this as a property
  over random rules and facts.
- **A load error is recorded and the rest of the policy applies unchanged.** The server keeps running; the environment
  policy and every rule that does not test the index decide as usual, and the index rules apply as described above.
  The status and the error category travel with the decision (below).
- **The most favourable facts never lift a decision.** A pay-to seen, a price at the observed max and no change leave
  the environment's decision exactly as it was.
- **Nothing the index server sends reaches the ledger as text.** A load error is recorded as a fixed category
  (`setting`, `pubkey`, `fetch`, `http`, `too_large`, `read`, `no_signature`, `bad_signature`, `not_json`,
  `not_object`, `schema`, `method_version`, `generated_at`, `future`, `endpoints`, `too_old`, `rollback`,
  `rollback_state`, `protocol`, `error`); the owner's message adds only local details such as an HTTP status or a file
  problem. `protocol` (status `unavailable`) marks an MPP charge: the index has facts for x402 options only, so with an
  index configured every fact of an MPP charge is unknown for that reason.
- **Whoever serves the index decides what it says.** A forged or compromised index can report an endpoint as
  unchanged, and then these rules do not fire. Use a source you trust and pin `LEEWAY_X402_INDEX_PUBKEY`.

Consequences when you write rules: a `deny` rule on an index fact refuses every x402 payment while the index cannot be
read (use `needs_approval` if you would rather be asked), `pay_to_seen_for_endpoint: false` also parks payments to
endpoints the index never observed, and `pay_to_changed_days: { "max": N }` also applies to hosts observed for N days
or less.

## In the decision and the ledger

Every rule on index facts says what it used, in its reason:

```
policy rule "park-unseen-pay-to": needs_approval; x402 index ok: pay_to_seen_for_endpoint=false
policy rule "deny-recent-pay-to-change": deny; x402 index unavailable: pay_to_changed_days unknown; the index could not be loaded (fail closed)
policy rule "deny-recent-pay-to-change": deny; x402 index ok: pay_to_changed_days>=3 unknown; observed only 3 d: too short to tell (fail closed)
```

`>=` marks a lower bound; `unknown` after it means the rule's range could not be decided from it. After `;` the
reason says why in words: no index is set, it could not be loaded, is malformed, too old or its signature did not verify, it has no facts for MPP charges, it has no observation of this
endpoint, nothing on a listed endpoint to compare with (`no comparable observation on this endpoint`: no amount for
this option, or a live network or pay-to that cannot be compared), no pay-to history for this host, or it observed the
host too briefly (`observed only 3 d: too short to tell`). Tools read the part before `;` (`<fact> unknown`, `<fact>>=<value> unknown`), which keeps its form.

The rule name and the facts come first, so they fit in the 160 characters a ledger event keeps (a long description
after them may be cut). A ledger event keeps three reasons; a policy-file rule's reason always has a place among them
(rules first, up to three, then the other reasons in order), so reasons listed before it cannot push it out. The facts themselves, with the index's `status` (`ok`, `stale`, `unavailable`, `invalid`,
`unverified`), `pay_to_changed_days_exact` when that value is exact, and, when the index could not answer, its `error`
category (`stale` with `too_old`, `rollback` or `rollback_state` says why it was stale), are written to:

- a spend entry: `action.x402Index` (as before, now with the new facts and the error category);
- a `policy_denied` event and an `approval_requested` event: `x402Index`.

The owner's approval request shows one line of facts, e.g. `pay-to not seen on this endpoint`,
`price 30% above the highest observed`, `host pay-to changed at least 3 d ago` (an observed change, measured up to the
last observation), `host pay-to unchanged for at least 60 d` (a lower bound: the index has observed the host that
long), `host pay-to changed: the live one was never observed` or `host pay-to changed: the live one is no longer
advertised` (never "unchanged" next to a live pay-to the index does not currently observe), and only
`x402 index: rolled back (facts unknown)` for a rolled-back index or an unreadable rollback record: none of the older
index's facts. The request's summary names the paid URL as parsed (percent-encoded, one line, at most 120 characters),
and every channel puts each field on one line (line breaks and tabs in request text become spaces), so text in a URL
or a merchant's answer cannot read as another line of the request. The facts the example rules decide on come first (pay-to not seen on this endpoint, the price above
the observed max, the host's pay-to change, then a pay-to that differs from the last one seen or was not seen on the
host), uptime, counts, pattern flags and the pay-to's age after them: every approval channel keeps the first 250
characters of the risk text, so the deciding fact is always among them.

## Building an index

```
node community/x402-index/crawl.mjs    # public discovery lists
node community/x402-index/probe.mjs    # one unpaid GET per endpoint; records TLS facts since 2.1.0
node community/x402-index/chain.mjs    # Base facts for each pay-to
node community/x402-index/build.mjs [--probe <file>] [--crawl <file>] [--chain <file>] [--index <previous>] [--out-dir <dir>]
node community/x402-index/sign.mjs --key <Ed25519 PEM>
```

`build.mjs` works from local observation files: point `--probe`, `--crawl` and `--chain` at your own files (or test
fixtures) and `--out-dir` anywhere. The tests build only from fixtures and never touch the network. The probing rules
(robots.txt, pacing, private addresses refused, no payment ever) are in the
[community README](../community/x402-index/README.md).

## Limits

- Observed, not verified: a pay-to the probes saw is the one the endpoint advertised to an unpaid probe, nothing more.
  An endpoint can serve the probe something other than what it serves a paying client.
- A sample, not a census: the index follows a bounded set of endpoints over time.
- An observed price range is not a fair price. A new endpoint or a new option has a range of one observation.
- A pay-to change is a fact, not a sign of wrongdoing: operators rotate addresses for ordinary reasons.
- Method 2.3.0 (1.12) is a method change too: the first 2.3.0 refresh stops at `delta.mjs` for a person to review,
  and it drops older `pay_to_seen` entries no current option names (above).
- The published index stays at method 2.0.0 until the next refresh is built with this code; with a 2.0.0 index,
  `pay_to_changed_days` is unknown (fail closed) and the other new facts use each endpoint's current options only.
- The rollback check covers what this machine has seen: the first index a fresh install reads is accepted as it is,
  and removing `x402-index-seen.json` resets the check.
  The first 2.1.0 refresh is a method change, so `delta.mjs` stops the workflow's pull request for a person to review,
  as it is meant to.
- `policy_explain` has no atomic amount, so `price_over_max_pct` is unknown there; `x402_quote` and `x402_pay`
  evaluate it with the live amount.
- `pay_to_changed_days` is what the probes observed: a pay-to that changes and changes back between two readable
  observations is not seen, and the value stops at the newest readable observation on the origin.

## Known limits

- **The rollback record is a local file.** `x402-index-seen.json` sits in the state folder, and the running process
  keeps its own copy in memory. With a local-file index source, a coding agent that can write files can put an older
  signed index in place, delete the record and wait for a restart: the check then starts over. Use an `https` source
  and pin `LEEWAY_X402_INDEX_PUBKEY`, and keep the state folder out of the agent's reach.
- **A frozen source.** The rollback check stops an index older than one already accepted, not a source that keeps
  serving the same index and never a newer one. Such an index counts until it is 8 days old (then it is stale and every
  fact is unknown). A live pay-to the frozen index never observed still reads as a change, so the rules on it still
  apply.
- The policy playground (`site/playground.html`) has no inputs for the new facts yet: rules on them validate, and the
  facts read as unknown.

## Tests

`server/test/x402-trust-index.js` (offline): the facts from observations (network-aware pay-to matching, the
endpoint-scoped fact on a multi-tenant origin, the lower bound of `pay_to_changed_days`, the live pay-to in it (never
observed, no longer advertised, on a listed and an unlisted path), its bound at the newest observation and the
two-interval limit, the floored exact value, the rounded-up percentage, the network table), the URL length cap and a
timing check on adversarial queries (server and pipeline), one-line approval texts on every channel, the reasons for
MPP charges and for a listed endpoint without a comparable observation, the rollback check against a newer index
recorded while the lock is held (a worker thread), the reasons a ledger event keeps,
the signed index and the pinned key, tampering and wrong keys refused, a stale index, a rolled-back index (also seen
by another process, four processes raising the record at once, an unreadable record, doctor), load errors recorded as
categories only, each example rule and its boundaries, off by default (no rule, no effect; unset, nothing read), a
property over random rules and facts (never looser than the environment; an unknown, unsigned, stale, rolled-back or
partial index never looser than a known one; a lower bound never looser than any exact value it stands for), the
reasons and ledger fields on a paid, parked and refused payment, a load error, a tampered and a rolled-back index while
the server runs, and the builder's observations from fixtures. `community/x402-index/test/x402-index.test.mjs` and `server/test/x402-index.js` cover the 2.0.0 pipeline and
facts as before.
