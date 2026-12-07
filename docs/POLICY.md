# Policy as code: `leeway.policy.json`

Leeway's guardrails come from the environment: daily and per-transaction limits, the hard cap, allow and deny
lists, counterparty budgets, velocity limits, strict contract calls. The policy file adds a reviewed layer on top:
named rules that a team keeps in a repository, reviews in pull requests, tests against fixtures and replays
against the real spend ledger before rolling it out.

The policy file can only add restrictions. A rule can turn an allowed action into one that needs the owner's
approval, or refuse it, and it can set a tighter budget. It can never turn a refusal into anything else, turn
"needs approval" into "allowed", raise a limit, add a grant or a session, or widen a list. This holds for every
file, trusted or not ([why](#why-the-file-can-only-restrict)).

```
environment and defaults ──▶ grants / sessions ──▶ policy file (last) ──▶ decision
   limits, lists, budgets,      may waive approval      only ever stricter:
   velocity, strict calls       reasons                 allow → needs_approval → deny
```

## Turning it on

```bash
export LEEWAY_POLICY_FILE=/etc/leeway/leeway.policy.json   # in the MCP client config env
leeway-mcp policy check                                    # validate, print the rules and the sha256
leeway-mcp doctor                                          # shows the file, its rules, "can only restrict"
```

`LEEWAY_POLICY_FILE` is read from the environment only. `config.env` cannot set it or point it elsewhere, trusted
or not (it is ignored there and `doctor` says so). The file is read once at start, so restart the server after a
change.

A configured file that is missing, unreadable or invalid stops the server and every CLI command except `doctor`,
`help`, `init` and `policy` (fail closed): a policy whose restrictions silently disappeared would be worse than an
error. `leeway-mcp policy check` still runs and names the problem.

The file is read with the same checks as `config.env`: opened with `O_NOFOLLOW` and checked with `fstat` on the
descriptor (regular file, owned by you or root, not writable by group or others, the directory not writable by group
or others), at most 64 KB, and parsed strictly.

## Format

JSON only. YAML's implicit typing (`no`, `on`, `0x...` and dates turning into other types) is a poor fit for a
security file, and a hand-written "strict subset" would be one more parser to get wrong. The parser refuses
duplicate keys at any depth, unknown keys, comments, trailing commas, data after the document, nesting deeper than
16 and anything JSON itself does not allow.

```json
{
  "version": 1,
  "description": "x402 API agent: pays for data APIs in USDC on Base, nothing else",
  "rules": [
    {
      "name": "x402-only",
      "description": "Transfers, swaps and contract calls are refused",
      "when": { "action": ["transfer", "contract_call", "swap"] },
      "effect": "deny"
    },
    {
      "name": "known-data-apis",
      "when": { "action": "x402", "counterparty": ["*.example-data.com", "api.example-weather.com"] },
      "effect": "allow",
      "budget": { "per_tx_usd": 0.25, "daily_usd": 5, "over": "needs_approval" }
    }
  ]
}
```

| Key | |
|---|---|
| `version` | Required, `1` |
| `description` | Optional, up to 1000 characters |
| `rules` | Required, a list of up to 200 rules |

### Rules

| Key | |
|---|---|
| `name` | Required, unique (case-insensitive), 1-64 letters, digits, `.`, `_`, `-`. Shown in decisions, approval requests, the ledger and the trace |
| `description` | Optional, up to 500 characters. Shown in the reason: `policy rule "x402-only": deny (Transfers, swaps and contract calls are refused)` |
| `when` | Optional conditions (below). A rule without conditions matches every action |
| `effect` | Required: `allow`, `needs_approval` or `deny` |
| `budget` | Optional: `per_tx_usd`, `daily_usd` (at least one) and `over` (`needs_approval`, the default, or `deny`) |

### Conditions

Every condition in `when` must match (AND). A condition that takes a list matches when any entry does (OR). A single
string is a one-entry list. Empty lists are refused (they would never match).

| Condition | Matches | Example |
|---|---|---|
| `chain` | Chain name (an unknown name is an error, so a typo cannot silently disable a rule) | `["base", "base-sepolia"]` |
| `action` | `transfer` (native coin or ERC-20 `transfer`; through the firewall also an EIP-3009 transfer authorization), `contract_call` (any other calldata), `revoke` (`approve(spender, 0)`), `swap`, `x402`, `permit` (a signed token allowance through the firewall: EIP-2612, DAI permit, Permit2), `signature` (any other signature the firewall lets through after a human: `personal_sign`, marketplace orders, typed data it cannot decode) | `"swap"` |
| `asset` | Any asset the action moves or touches: token symbol (any case), `native`, or a 0x token address. For a swap both the sold and the bought token count | `["usdc", "0x8335…2913"]` |
| `counterparty` | The counterparty the policy evaluates (merchant host, recipient, `kyberswap`) or anyone who receives value (x402 pay-to, token recipients, allowance spenders). Hosts are canonicalised exactly like `LEEWAY_ALLOWLIST` (lower case, IDN as punycode, no trailing dot, no port). `*.example.com` covers every subdomain of `example.com`, not `example.com` itself; wildcards on a public suffix (`*.com`, `*.github.io`) or above one are refused, with the same pinned Public Suffix List budget sessions use | `["api.example.com", "*.example-data.com", "0x2222…2222"]` |
| `contract` | The contract called | `"0x1111…1111"` |
| `method` | The 4-byte selector called, given as a selector or a function signature (stored as the selector) | `["0xa9059cbb", "approve(address,uint256)"]` |
| `usd` | USD value, `min` and / or `max`, both inclusive | `{ "min": 100.01 }` |
| `slippage_bps` | Swap slippage in basis points, `min` and / or `max` | `{ "min": 101 }` |
| `protocol` | The wire protocol of an `x402` payment: `x402` (the x402 header or body) or `mpp` (an MPP `WWW-Authenticate: Payment` challenge, preview, see [MPP.md](MPP.md)). Applies to `action: x402` only; an x402-type action that does not state it fails closed against a `deny` or `needs_approval` rule | `["mpp"]` |
| `utc_hours` | UTC hour of the action, `from` (inclusive, 0-23) to `to` (exclusive, 1-24); wraps past midnight | `{ "from": 22, "to": 7 }` |
| `days` | UTC weekday | `["sat", "sun"]` |
| `x402_index` | x402 payments only: facts about the paid endpoint and its pay-to from an x402 Endpoint Facts index you point it at (`LEEWAY_X402_INDEX`; whoever serves it decides whether these rules fire), an object of facts that must all match ([below](#x402-endpoint-facts-x402_index)) | `{ "uptime_7d": { "max": 0.89 } }` |

A condition on something the action does not have (slippage on a transfer, a contract on an x402 payment) does not
match.

**Unknown fields fail closed.** For a `deny` or `needs_approval` rule, a condition on a field that is unknown for this
action counts as a match: an unknown action type, chain, USD value or time; for a known type, a field every action of
that type has but that is missing (assets of a transfer, revoke, swap, x402 payment or permit; the counterparty of
anything but a `signature`; the contract and method of a contract call or revoke; the slippage of a swap). So a
restricting rule never stops applying because the caller knew less. An `allow` rule (with or without a budget) still
matches only on known fields. `policy test` cases follow the same rule, so give `chain` and `at` in fixtures that
should not hit chain or time rules; `policy replay` keeps matching ledger entries written before 0.9 (no action
context) strictly. Execution always fills in everything it knows: `send_transaction` and `revoke_allowance` from the simulation,
swaps from the quote (type, chain, both tokens, slippage, router), x402 payments from the payment option (chain,
USDC).

### x402 Endpoint Facts (`x402_index`)

`LEEWAY_X402_INDEX` (environment only, off by default) points at an x402 Endpoint Facts index: an https URL such as
`https://leeway.icu/x402-index/index.json`, or a local file (read with the same checks as `config.env`, at most
16 MB; UNC and network paths are refused). The index is an open dataset of facts about public x402 endpoints, rebuilt
by [`community/x402-index/`](../community/x402-index/README.md) from public discovery lists, unpaid probes and public
chain data. It holds no ratings. When it is set, `x402_quote`, `x402_pay` and `policy_explain` (action `x402` with a
`url`) show `x402_index` for the URL and for the pay-to the live 402 advertised, the owner sees one line of facts in
the approval request, and a rule can test them.

**Whoever serves the index can make these rules not fire.** The rules below only restrict, and nothing in the index
can take a decision below the environment policy. But the facts come from whoever serves the file: a forged or
compromised index can report a flaky, new or flagged endpoint as clean, and then a rule on those facts does not apply.
Point `LEEWAY_X402_INDEX` only at a source you trust, and pin `LEEWAY_X402_INDEX_PUBKEY` (below) so that only a file
the key holder signed counts. `doctor` warns while the index is unsigned.

| Fact | Type | Meaning |
|---|---|---|
| `listed` | `true` / `false` | The index has probed this exact endpoint (same endpoint key: scheme, host, path and query). Another URL on the same path with a different query does NOT count: it is shown as `path_match` for information, and this URL is not listed |
| `uptime_7d` | range, 0-1 | Share of the index's probes in the last 7 days that got an HTTP answer below 500 |
| `returned_402_7d` | range, 0-1 | Share of those probes that answered 402 |
| `price_changes_30d` | range, whole number | Changes of the advertised options (scheme, network, asset, amount) between consecutive probes, last 30 days |
| `flags` | list of pattern ids, or `"any"` | Text patterns found in the description fields of the 402 the endpoint itself served (never in a listing about it): `pattern-instruction-override`, `pattern-role-reassignment`, `pattern-chat-markup`, `pattern-user-concealment`, `pattern-approval-bypass`, `pattern-secret-phrase`, `pattern-tool-name`, `pattern-invisible-characters`; matches when the endpoint has any listed id. Any other id is an error |
| `pay_to_matches` | `true` / `false` | The pay-to of this 402 is one the index saw this endpoint advertise |
| `age_days` | range | Base only: days since the pay-to was first seen, as far as a bounded scan can tell. A lower bound when it held USDC or had a nonce at a checkpoint (30, 7 or 1 day back); otherwise days since its earliest USDC transfer received in the last 24 hours, which is not necessarily its first ever (an address emptied through signed authorizations looks new) |
| `payers_24h` | range, whole number | Base only: distinct senders of USDC to the pay-to in the last 24 hours. Anyone can manufacture payers (wash payments): never read it alone |

Ranges take `min` and / or `max`, both inclusive, so "uptime below 90%" is `{ "max": 0.89 }`.

```json
{ "name": "flaky-endpoint", "when": { "action": "x402", "x402_index": { "uptime_7d": { "max": 0.89 } } }, "effect": "needs_approval" },
{ "name": "new-pay-to", "when": { "action": "x402", "chain": "base", "x402_index": { "age_days": { "max": 7 } } }, "effect": "needs_approval" },
{ "name": "unlisted", "when": { "action": "x402", "x402_index": { "listed": false } }, "effect": "needs_approval" },
{ "name": "pattern-text", "when": { "action": "x402", "x402_index": { "listed": true, "flags": ["pattern-instruction-override", "pattern-secret-phrase"] } }, "effect": "needs_approval" }
```

**A missing flag says nothing.** The patterns are few and narrow, skip text that reads as a mention (negated, quoted,
"such as" examples), and are easy to evade with other words; an endpoint can also serve different text to the probe
than to you. Use flags to ask for approval more often, never as evidence that an endpoint is safe.

**Unknown facts fail closed.** A fact the index does not have is unknown: the index is unset, unreachable, malformed,
unsigned while a key is pinned, older than 8 days (stale: its facts are shown, but the policy sees them as unknown),
the endpoint is not listed under its exact key (every endpoint fact but `listed`; a key that appears twice in the index
is ambiguous and counts as not listed), the pay-to is not on Base or not in the index (`age_days`, `payers_24h`). A
`deny` or `needs_approval` rule that tests an unknown fact matches, like any unknown field, and `doctor` warns when
such rules exist while `LEEWAY_X402_INDEX` is unset. So an index that cannot answer asks for more approvals, not fewer;
an index that answers falsely is the case above. Two consequences when you write rules:

- A `deny` rule on an index fact refuses every x402 payment while the index is unavailable. Use `needs_approval`
  if you would rather be asked.
- A rule on `flags` also matches an endpoint the index never listed (its flags are unknown). Add `"listed": true`
  to the rule to leave unlisted endpoints to a separate `listed: false` rule.

An `allow` rule with a budget cannot test `x402_index` (it would match only known facts, so an unknown index would
silently skip its budget): `policy check` refuses it, and `doctor` warns about an `allow` rule on index facts. The facts
a decision saw are part of its `action` (`action.x402Index`), so the reservation, the ledger entry and `policy replay`
use the same facts. `policy test` fixtures take them as `"x402_index": { "uptime_7d": 0.5 }` in `input` (a fact left
out is unknown).

**Signed index (`LEEWAY_X402_INDEX_PUBKEY`).** Set it to a base64 SPKI Ed25519 public key (the format
`community/x402-index/sign.mjs --keygen` prints, like `LEEWAY_OWNER_PUBKEY`). Leeway then reads `<index>.sig` next to the
index (`index.json.sig`, a base64 Ed25519 signature over the exact bytes) and treats an index without a valid signature
as `unverified`: every fact unknown. A set key that is not a valid Ed25519 key also makes every fact unknown; it is
never ignored. The published index is signed on the key holder's machine after review (`sign.mjs --key <file>`); the
key is never in CI.

`LEEWAY_X402_INDEX` and `LEEWAY_X402_INDEX_PUBKEY` are environment only: `config.env` cannot set or redirect them,
because a forged index could keep `x402_index` rules from firing (an unset index makes them fail closed). A URL must be
https; redirects are not followed; the index is cached for an hour (a failure for five minutes); `generated_at` must
carry a time zone and may not be more than five minutes in the future.

### Effects and budgets

All rules that match apply, and the result is the strictest of the environment decision and every matched effect:
`deny` beats `needs_approval` beats `allow`. Order in the file does not matter.

- `deny`: refused, whoever approves. An owner approval cannot override it.
- `needs_approval`: parked for the owner (Telegram, CLI, admin endpoint, owner key if configured). An approval
  covers that exact action once, like every other approval. A spend grant or a budget session never covers it.
- `allow`: changes nothing. It exists for rules that only carry a budget, and so that the trace shows which rule an
  action fell under.

A `budget` is checked whenever the rule matches. `per_tx_usd` compares the action's USD value; `daily_usd` adds the
action to today's (UTC) spends that match the same rule, read from the hash-chained ledger and from spends in flight.
Above either, the rule's effect becomes the stricter of its `effect` and `over`. A rule without conditions and with a
budget lowers the overall budget.

When ledger history lacks a field a rule tests (entries written before 0.9 carry no action context), the entry is
counted towards the rule's daily budget anyway: unknown history counts more, never less.

With `LEEWAY_SIGNER=safe-allowance` the rules see the transfer the agent asked for (action `transfer`, the token contract
and the transfer method, or a native transfer, and its recipient), not the AllowanceModule call that carries it. For a
plain ERC-20 `transfer` / `transferFrom` of a curated or known token, the counterparty is the recipient.

## What a decision shows

Every policy decision (`policy_check`, `simulate_tx`, `swap_quote`, `x402_quote`, `policy_explain`, the execution
tools) carries:

- `action`: the context the rules saw (`type`, `chain`, `assets`, `contract`, `method`, `slippageBps`);
- `policy_file`: the file's `sha256` and the rules that `matched` (with `trace: true`, a rule that matched only because
  the action did not state a field it tests says so: `matched: <field> unknown (fail closed)`);
- one reason per rule that parked or refused the action, which becomes the reason in the approval request (Telegram,
  CLI, webhook) the owner sees.

Every spend written to the ledger carries `action` and, with a policy file, `rules: { sha256, matched }` (first 16
hex characters of the file's sha256), inside the entry's hash. `spending_report` lists the matched rules per entry.

### `policy_explain` (MCP, read-only)

Give it a proposed action (`action`, `value_usd`, and whatever else you know: `chain`, `counterparty` or `url`,
`asset` (one string or a list), `contract`, `method`, `slippage_bps`, `parties`) and it returns the decision, the decision the environment
alone would reach, and `rule_trace`: every rule, whether it matched, the first condition that did not, and per-rule
budget use today. It does not check reputation, simulate, sign or record anything, and does not consider budget
sessions (`x402_quote` does). It is in every profile, `readonly` included.

## The CLI

### `leeway-mcp policy check [--policy <file>] [--json]`

Validates the file (default: `LEEWAY_POLICY_FILE`) and prints each rule in one line, then the canonical form: keys
sorted, lists sorted and de-duplicated, hosts canonical, methods as selectors, day names short. The sha256 is over the
canonical form, so reformatting, reordering or respelling a host does not change it; the sha256 in `doctor`, decisions
and ledger entries tells you which version of the rules was in force. Exit 0 when valid, 1 otherwise.

### `leeway-mcp policy test <dir> [--policy <file>]`

Runs fixture cases against the file (`--policy`, else `<dir>/leeway.policy.json`, else `LEEWAY_POLICY_FILE`). Every
other `*.json` in the directory holds one case, a list of cases or `{ "cases": [...] }`:

```json
{
  "name": "a known API above $0.25 per call asks",
  "input": { "action": "x402", "chain": "base", "counterparty": "api.example-weather.com", "value_usd": 0.3, "at": "2026-12-02T10:00:00Z" },
  "base": "allow",
  "history": [ { "action": "x402", "chain": "base", "counterparty": "a.example", "value_usd": 4.9, "at": "2026-12-02T08:00:00Z" } ],
  "expect": { "decision": "needs_approval", "rules": ["known-data-apis", "x402-daily-ceiling"] }
}
```

`input` takes `action`, `chain`, `counterparty`, `parties`, `value_usd` (required), `at` (ISO time, for time windows
and daily budgets), `asset`, `contract`, `method`, `slippage_bps`, `x402_index` (the index facts, see above) and `protocol` (`x402` or `mpp`, for
`action: x402` only; left out, it is unknown, so a `protocol` rule matches fail closed). `base` is the decision the environment policy
reached (default `allow`); `history` lists earlier spends for daily budgets. `expect.rules`, when given, must equal
the set of rules that matched (an empty list means none). Fixtures are parsed as strictly as the policy file, and an
unknown key (a typo) is an error.

Exit codes: 0 every case passed, 1 at least one mismatch (with the trace printed), 2 the policy or a fixture is
invalid, or there are no cases. Put it in CI next to the file:

```yaml
- run: npx -y leeway-mcp policy test policy/tests --policy policy/leeway.policy.json
```

### `leeway-mcp policy replay [--policy <file>] [--since <date|7d|24h>] [--limit <n>] [--json]`

Re-evaluates every spend in the ledger under a candidate file, as if the environment policy had allowed it (it did,
or the owner approved it), with the earlier spends of the same UTC day as history for daily budgets. It prints how
many spends the file would have allowed, parked and refused, the USD involved, a breakdown by rule and the first
changed entries. When `--policy` names a different file than the one in force, it also says how many decisions would
be stricter or looser than under the current file. It reports whether the ledger's hash chain verifies.

Replay only reads the ledger file: no lock, no cache, no import, no write. Entries written before 0.9 have no
action context: their type and chain are read from the memo where it says (`swap … on base`, `x402 …`), and a
condition on asset, contract, method or slippage does not match them; the summary counts them.

### `leeway-mcp policy templates [--json]` and `leeway-mcp policy init --template <name> [--dir <dir>]`

`templates` lists the [templates](#templates) shipped with the package. `init` copies one into the current directory
(or `--dir`): `leeway.policy.json` and its cases as `policy-tests/<name>/cases.json`, mode 600. It only creates files:
if either already exists it stops with exit 1 and writes nothing. An unknown name exits 2. It never sets
`LEEWAY_POLICY_FILE`; it prints the next steps (edit, `policy test`, `policy replay`, then set the variable in the MCP
client config env).

## Examples

[`examples/policies/`](../examples/policies/) has four files, each with fixture cases in `examples/policies/tests/`. The
npm package ships them too (`node_modules/leeway-mcp/examples/policies/`, or run the commands below from a clone of the
repository):

| File | For |
|---|---|
| [`conservative.json`](../examples/policies/conservative.json) | A first policy: Base and testnets only, $10 per action and $25 a day, nothing above $100, contract calls ask, quiet hours and weekends ask |
| [`x402-api-agent.json`](../examples/policies/x402-api-agent.json) | An agent that only pays for APIs: x402 only, USDC on Base, a per-call and daily budget for known APIs, a hard daily ceiling |
| [`trading-agent.json`](../examples/policies/trading-agent.json) | A trading agent next to Parity Guard: swaps on Base only, slippage capped at 1% (review above 0.5%), per-trade and daily budget, tokenized stocks only during the US session and never at weekends |
| [`team-treasury.json`](../examples/policies/team-treasury.json) | A treasury paying known vendors in stablecoins: no native coin, no trading, no contract calls, vendor budgets, business hours, a hard ceiling |

```bash
leeway-mcp policy test examples/policies/tests/trading-agent --policy examples/policies/trading-agent.json
leeway-mcp policy replay --policy examples/policies/conservative.json --since 30d
```

## Templates

[`examples/policies/templates/`](../examples/policies/templates/README.md) has ten templates, each a
`leeway.policy.json` with its `policy test` cases (`cases.json`) in its own folder, shipped in the npm package.
**Templates are starting points, not compliance or legal advice**: hosts and addresses are placeholders and the
amounts are examples. Copy one with `leeway-mcp policy init --template <name>`, change it, update its cases, replay it
against your ledger, then point `LEEWAY_POLICY_FILE` at it. The test suite (`server/test/policy-templates.js`) runs
every template through `policy check`, its own cases, a set of negative cases and a replay, and checks that removing
any rule changes at least one decision.

| Template | For | What it enforces | What it does not |
|---|---|---|---|
| `x402-api-consumer` | An agent that only pays for APIs | x402 only, on Base; $0.10 a call and $3 a day for known APIs, any call above $0.50 asks, $5 or more refused, $10 a day for all x402; an unlisted endpoint, a changed or new pay-to, low uptime or flagged text asks, and with no index facts every payment asks; MPP asks | Refuse a host for not being a known API (use `LEEWAY_ALLOWLIST` or sessions) |
| `dex-trader` | A trading agent on Base | Swaps only, on Base; slippage above 1% refused, 0.5-1% asks; $100 a trade and $500 a day, above $500 a trade or $1,000 a day refused; tokenized stocks refused; stand-alone allowances, other contract calls and permits ask | Price impact limits; allow only listed tokens (it can refuse listed ones) |
| `robinhood-stock-trader` | An agent trading Robinhood Chain stock tokens | Swaps only, on Robinhood Chain; stock tokens 15:00-20:00 UTC on weekdays only; slippage above 0.5% refused; $100 a trade and $500 a day, above $500 a stock trade or $1,000 a day refused | Parity Guard's band, holidays and half days, position caps, the token-to-share ratio: they stay in the environment (`LEEWAY_EQ_*`) |
| `treasury-payouts` | Stablecoin payouts a person or team approves | Payouts only, stablecoins, Base and Ethereum; every payout to the approvers; vendor budgets refused beyond $5,000 a payout or $10,000 a day; $25,000 a payout and $50,000 a day ceilings; business hours on weekdays | A recipient allow-list (`LEEWAY_ALLOWLIST`); how many approvers (`LEEWAY_QUORUM`) |
| `subscription-payments` | One recurring charge to a fixed vendor | Transfers only, USDC on Base; the vendor $50 a charge and a day, all transfers $60 a day, refused beyond | A monthly cap (use an intent mandate); refuse other recipients (`LEEWAY_ALLOWLIST`) |
| `read-only-research` | An agent that never spends | Every action type that moves value or grants access refused, and anything with a USD value; a zero-value revoke stays possible | Hide tools (use `LEEWAY_PROFILE=readonly`) |
| `team-budget` | Several agents on one wallet | The team's $50 an action and $200 a day, ceilings of $500 a day and $250 an action, x402 and swap pools; Base and testnets; contract calls and permits ask; signatures refused | Per-agent budgets (set them in the agent registry) |
| `night-mode` | An overlay for unattended hours | 22:00-07:00 UTC: no contract calls, permits or signatures, nothing of $100 or more, transfers and swaps ask, a small x402 budget; weekends: $1 or more asks, no contract calls | Time zones or daylight saving time (UTC only); one budget across midnight |
| `screening-strict` | Owners who want unknown counterparties kept out | x402 only on Base to listed endpoints with a known pay-to older than 30 days and no flagged text, refused when the index cannot answer; MPP refused; every transfer and contract call asks; permits and signatures refused | Screening or reputation checks of its own: recipient screening (`LEEWAY_SANCTIONS`) runs in the environment |
| `testnet-only` | Building and testing | Every mainnet refused; $5 an action and $20 a day on testnets | Anything finer than chain and budget |

What no template can express, because the file has no condition for it: "not in this list" (an allow-list of
counterparties, tokens or chains: the file can only list what to refuse or park; chain rules list every other chain,
and the test suite fails when a chain is added without placing it), which agent acts, a recipient's screening or
reputation result, price impact, positions, Parity Guard's band, budgets longer than a UTC day, and local time zones.
Those stay in the environment, the agent registry, intent mandates and grants.

## Why the file can only restrict

- **The environment is the only channel the agent cannot write.** The MCP client config env is set by the owner and
  read by the client before the agent runs. A policy file usually lives in a repository checkout or under the user's
  home directory, where an agent with a shell running as the same user can edit it. If the file could loosen
  anything, editing one file would be a way around the owner's limits. Because it can only restrict, the worst an
  agent can do by editing it is remove restrictions the file added, never go below the environment.
- **Trust is not detectable everywhere.** `config.env` may widen when it is root-owned on POSIX, and never on Windows.
  A rule that behaves differently depending on file ownership is hard to review: the same file would mean different
  things on two machines. A file that can only restrict means the same thing everywhere.
- **Review, tests and replay need a monotone layer.** A reviewer only has to ask "is this strict enough?", never "does
  this open something up?". `policy test` and `policy replay` can run any candidate file without risk, and adding a
  rule or lowering a budget can only make decisions stricter (the test suite checks this over thousands of generated
  rules and actions).
- **Loosening stays where it is visible and deliberate**: in the client config env, or in a grant or budget session
  the owner signs.

What the file cannot protect against: an agent that can write the file can delete its rules (back to the environment
policy, never below it). Keep the file somewhere the agent's OS user cannot write (root-owned, or another user's)
when its rules matter, review it like code (CODEOWNERS), and compare the sha256 `doctor` prints with the reviewed
version. See the [threat model](THREAT_MODEL.md).
