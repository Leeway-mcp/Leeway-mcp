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
  "version": 2,
  "description": "x402 API agent: pays for data APIs in USDC on Base, nothing else",
  "rules": [
    {
      "name": "x402-only",
      "description": "Transfers, swaps and contract calls are refused",
      "when": { "action": ["transfer", "contract_call", "swap"] },
      "effect": "deny"
    },
    {
      "name": "listed-apis-only",
      "description": "Any merchant not on this list is refused",
      "when": { "action": "x402", "merchant": { "not_in": ["*.example-data.com", "api.example-weather.com"] } },
      "effect": "deny"
    },
    {
      "name": "known-data-apis",
      "when": { "action": "x402", "merchant": ["*.example-data.com", "api.example-weather.com"] },
      "effect": "allow",
      "budget": { "per_tx_usd": 0.25, "daily_usd": 5, "monthly_usd": 60, "per": "counterparty", "over": "needs_approval" }
    },
    {
      "name": "night",
      "when": { "hours": { "from": "22:00", "to": "07:00" }, "tz": "Europe/Berlin", "usd": { "min": 1 } },
      "effect": "needs_approval"
    }
  ]
}
```

| Key | |
|---|---|
| `version` | Required, `1` or `2` ([Versions](#versions)) |
| `description` | Optional, up to 1000 characters |
| `rules` | Required, a list of up to 200 rules |

### Versions

| Version | Adds |
|---|---|
| `1` | The original schema: list conditions as a string or a list, `utc_hours`, `days` (UTC), `per_tx_usd` and `daily_usd` budgets |
| `2` (leeway-mcp 1.1.0 and later) | [`in` / `not_in`](#allow-lists-in-and-not_in) on every list condition, [`merchant`](#conditions) and [`agent`](#agents), [`hours` and `tz`](#time-zones) (also for `days`), [`weekly_usd`, `monthly_usd`, `window`, `per`](#effects-and-budgets) and a budget `tz`; from 1.10, [`http_method`](#conditions) (x402 POST preview); from 1.11, [`via`](#conditions) (pay from code preview) |

A version 1 file loads exactly as before: the same rules, the same canonical form, the same sha256. A version 1 file
that uses a version 2 key is refused with the reason (`condition "agent" needs "version": 2`), never read in part, and
a server older than 1.1.0 refuses a version 2 file (`"version" must be 1`), so a file never runs with some of its
rules silently dropped. Every unknown key or condition is refused, with the known names and, for a near miss, a
suggestion (`unknown condition "merchnt" (did you mean "merchant"?)`): a misspelt condition on a `deny` rule would
otherwise never match.

### Rules

| Key | |
|---|---|
| `name` | Required, unique (case-insensitive), 1-64 letters, digits, `.`, `_`, `-`. Shown in decisions, approval requests, the ledger and the trace |
| `description` | Optional, up to 500 characters. Shown in the reason: `policy rule "x402-only": deny (Transfers, swaps and contract calls are refused)` |
| `when` | Optional conditions (below). A rule without conditions matches every action |
| `effect` | Required: `allow`, `needs_approval` or `deny` |
| `budget` | Optional: `per_tx_usd`, `daily_usd`, and with version 2 `weekly_usd`, `monthly_usd` (at least one amount), `window`, `per`, `tz`; and `over` (`needs_approval`, the default, or `deny`). See [Effects and budgets](#effects-and-budgets) |

### Conditions

Every condition in `when` must match (AND). A condition that takes a list matches when any entry does (OR). A single
string is a one-entry list. Empty lists are refused (they would never match). With version 2, every list condition
(`chain`, `action`, `asset`, `counterparty`, `merchant`, `agent`, `contract`, `method`, `protocol`, `http_method`, `via`) also takes
`{ "in": [...], "not_in": [...] }` ([below](#allow-lists-in-and-not_in)).

| Condition | Matches | Example |
|---|---|---|
| `chain` | Chain name (an unknown name is an error, so a typo cannot silently disable a rule) | `["base", "base-sepolia"]` |
| `action` | `transfer` (native coin or ERC-20 `transfer`; through the firewall also an EIP-3009 transfer authorization), `contract_call` (any other calldata), `revoke` (`approve(spender, 0)`), `swap`, `x402`, `permit` (a signed token allowance through the firewall: EIP-2612, DAI permit, Permit2), `signature` (any other signature the firewall lets through after a human: `personal_sign`, marketplace orders, typed data it cannot decode) | `"swap"` |
| `asset` | Any asset the action moves or touches: token symbol (any case), `native`, or a 0x token address. For a swap both the sold and the bought token count; an x402 payment names its pinned asset, `usdc` and its address, or `usdg` and its address on Robinhood Chain. So a rule on asset `usdc` does not cover USDG payments: to budget all x402 spending, scope the rule by action (`action: x402`), not by asset `usdc` | `["usdc", "0x8335…2913"]` |
| `counterparty` | The counterparty the policy evaluates (merchant host, recipient, `kyberswap`) or anyone who receives value (x402 pay-to, token recipients, allowance spenders). Hosts are canonicalised exactly like `LEEWAY_ALLOWLIST` (lower case, IDN as punycode, no trailing dot, no port). `*.example.com` covers every subdomain of `example.com`, not `example.com` itself; wildcards on a public suffix (`*.com`, `*.github.io`) or above one are refused, with the same pinned Public Suffix List budget sessions use | `["api.example.com", "*.example-data.com", "0x2222…2222"]` |
| `merchant` | Version 2. The merchant host of an `x402` payment (x402 or MPP), canonical like `counterparty`. Unlike `counterparty` it never looks at the pay-to address, so it is the condition for a host allow-list. `api.example.com:443` is `api.example.com`; another port is refused (the engine identifies a merchant by its host). IPv6 hosts are written as a URL writes them (`[2001:db8::1]`, compressed); a bare IPv6 literal has no port, and a bracketed one with a port other than 443 is refused. Applies to `action: x402` only; an action of unknown type fails closed | `{ "not_in": ["api.example.com", "*.example-data.com"] }` |
| `agent` | Version 2. The acting agent ([Agents](#agents)): a registered agent id in multi-agent mode, `_single` in single-agent mode | `{ "not_in": ["buyer"] }` |
| `contract` | The contract called | `"0x1111…1111"` |
| `method` | The 4-byte selector called, given as a selector or a function signature (stored as the selector) | `["0xa9059cbb", "approve(address,uint256)"]` |
| `usd` | USD value, `min` and / or `max`, both inclusive | `{ "min": 100.01 }` |
| `slippage_bps` | Swap slippage in basis points, `min` and / or `max` | `{ "min": 101 }` |
| `protocol` | The wire protocol of an `x402` payment: `x402` (the x402 header or body) or `mpp` (an MPP `WWW-Authenticate: Payment` challenge, preview, see [MPP.md](MPP.md)). Applies to `action: x402` only; an x402-type action that does not state it fails closed against a `deny` or `needs_approval` rule | `["mpp"]` |
| `http_method` | Version 2, 1.10. The HTTP method of an `x402` payment: `GET` or `POST` (any case; stored upper case). A POST sends a body the agent wrote with the payment ([X402_POST.md](X402_POST.md), preview). An x402 payment that names no method is a GET: every x402 payment before 1.10, and every MPP charge. Applies to `action: x402` only. Not `method`: that is the contract method (a selector), and a `method` rule never applies to x402 payments. A payment from code (`via: sdk`) states its method but Leeway does not see the request, so every `http_method` rule matches it, whichever method it names | `"POST"` |
| `via` | Version 2, 1.11. Who sends the paid request of an `x402` payment: `http` (Leeway, `x402_pay`), `mcp` (a paid MCP tool call, `x402_mcp_pay`) or `sdk` (your app's own HTTP client with a header Leeway signed, `x402_authorize`, [PAY-FROM-CODE.md](PAY-FROM-CODE.md), preview). An x402 payment that names none is `http`. Every payment from code asks the owner unless an `allow` rule names `via: sdk` and a `merchant` list ([the one exception](#why-the-file-can-only-restrict) to "the file can only restrict"; an `http_method` without POST in it lifts nothing). Applies to `action: x402` only | `"sdk"` |
| `utc_hours` | UTC hour of the action, `from` (inclusive, 0-23) to `to` (exclusive, 1-24); wraps past midnight. Always UTC (with `tz`, use `hours`) | `{ "from": 22, "to": 7 }` |
| `hours` | Version 2. Local time of the action in `tz` (default UTC), `"HH:MM"` or whole hours, `from` inclusive to `to` exclusive (`"24:00"` for midnight); wraps past midnight, never the whole day ([Time zones](#time-zones)) | `{ "from": "09:30", "to": "16:00" }` |
| `tz` | Version 2. An IANA time zone name for `hours` and `days` in this rule (default UTC). Offsets such as `+02:00` are refused: they do not follow daylight saving time | `"America/New_York"` |
| `days` | Weekday, in `tz` when the rule has one, else UTC | `["sat", "sun"]` |
| `recipient` | Version 2. `"new"`: the counterparty, or an address the agent named that receives value, is not known to the owner (never paid with an owner approval or under a grant, session or mandate, not configured); `"known"`: all of them are. The same test as `LEEWAY_NEW_RECIPIENT` ([SCREENING.md](SCREENING.md#new-recipients-first-payments)), computed at decision time and never stored: unknown in budget history (counted) and rebuilt approximately by `policy replay` (from earlier owner-approved entries and the configured counterparties). Applies to `transfer`, `contract_call` and `x402`; swaps are never tested | `"new"` |
| `x402_index` | x402 payments only: facts about the paid endpoint and its pay-to from an x402 Endpoint Facts index you point it at (`LEEWAY_X402_INDEX`; whoever serves it decides whether these rules fire), an object of facts that must all match ([below](#x402-endpoint-facts-x402_index)) | `{ "uptime_7d": { "max": 0.89 } }` |

A condition on something the action does not have (slippage on a transfer, a contract on an x402 payment) does not
match.

**Unknown fields fail closed.** For a `deny` or `needs_approval` rule, a condition on a field that is unknown for this
action counts as a match: an unknown action type, chain, USD value, time or agent; for a known type, a field every action of
that type has but that is missing (assets of a transfer, revoke, swap, x402 payment or permit; the counterparty of
anything but a `signature`; the contract and method of a contract call or revoke; the slippage of a swap). So a
restricting rule never stops applying because the caller knew less. An `allow` rule (with or without a budget) still
matches only on known fields.

**Chains added after a file was written stay unknown to its restricting rules.** Leeway learned `hyperevm`, `elysium`
and `elysium-testnet` after 1.9.0. Before that, an action on them had an unknown chain, so a `deny` rule that lists
chains ("every mainnet") applied to it. For a file that names none of those chains in any rule (in a list or a `not_in`),
they remain unknown to its `deny` and `needs_approval` rules, so a file written for 1.9.0 refuses them as it did then.
A file that names one of them decides about all of them itself: list them where you mean them. `allow` rules (budgets)
see the chain as it is. A `not_in` list (version 2) is the robust form: it refuses every chain it does not name,
including chains added later.

`policy test` cases follow the same rule, so give `chain` and `at` in fixtures that
should not hit chain or time rules; `policy replay` keeps matching ledger entries written before 0.9 (no action
context) strictly. Execution always fills in everything it knows: `send_transaction` and `revoke_allowance` from the simulation,
swaps from the quote (type, chain, both tokens, slippage, router), x402 payments from the payment option (chain,
USDC).

### Allow-lists: `in` and `not_in`

Version 2. A list condition written as an object tests membership both ways:

- `"in": [...]` matches when any of the action's values is on the list (the same as a plain list).
- `"not_in": [...]` matches when **any** of the action's values is not on the list. So a `deny` rule with `not_in`
  refuses everything not on an allow-list: every party of a transfer must be listed, both tokens of a swap must be.
- Both together must both hold (inside `*.example.com`, and not `evil.example.com`). `{ "in": [...] }` alone is stored
  as the plain list (one canonical form, one sha256).

Entries are normalised exactly like the condition's plain list: hosts lower case, IDN as punycode, no trailing dot;
addresses lower case (a checksummed spelling is the same address); `*.` wildcards cover subdomains only, never on a
public suffix; chains and actions must be known names, so a typo in an allow-list is an error rather than a rule that
refuses everything.

```json
{ "name": "listed-apis-only", "when": { "action": "x402", "merchant": { "not_in": ["api.example.com", "*.example-data.com"] } }, "effect": "deny" },
{ "name": "listed-recipients-only", "when": { "action": "transfer", "counterparty": { "not_in": ["0x1111…1111", "0x2222…2222"] } }, "effect": "deny" },
{ "name": "listed-tokens-only", "when": { "action": "swap", "asset": { "not_in": ["native", "0x8335…2913", "0x4200…0006"] } }, "effect": "deny" },
{ "name": "base-only", "when": { "chain": { "not_in": ["base", "base-sepolia"] } }, "effect": "deny" }
```

Which values each condition compares:

| Condition | Values of the action | Notes for `not_in` |
|---|---|---|
| `counterparty` | The counterparty and everyone who receives value (pay-to, token recipients, allowance spenders) | Every one must be listed. For an x402 payment that includes the pay-to address, so a host allow-list belongs in `merchant` |
| `merchant` | The x402 / MPP merchant host | The host allow-list for API payments |
| `asset` | The tokens, as recorded: addresses, `native`, symbols; for a contract call also the tokens of the allowances it grants (approve, `setApprovalForAll`, Permit2), seen in the simulation | A `not_in` list must name addresses (or `native`): a list of symbols alone is refused, since any token can call itself USDC. Addresses are compared with the listed addresses, symbols (next to addresses) with the listed symbols. A symbol is a name anyone can give a token, so list addresses: then an action that names a token only by symbol is unknown, and fails closed |
| `chain`, `action`, `agent`, `contract`, `method`, `protocol`, `http_method`, `via` | One value (`http_method` of a payment from code: both methods, so it is outside a list that misses either) | Not on the list → match |

An action that does not say enough (no counterparty, no assets, unknown chain, unknown agent) is unknown, and a
`deny` or `needs_approval` rule matches it like any other unknown field. An `allow` rule with a budget matches
strictly, so `policy check` warns that `not_in` there counts only actions known to be outside the list.

### Only listed parties receive value

`LEEWAY_ALLOWLIST` (and an agent's own `allowlist`) checks the counterparty only: the merchant host, the called
contract, or the payee of a plain ERC-20 `transfer` / `transferFrom` of a curated or known token; a swap counts as its
aggregator (`kyberswap`). The other parties of the same spend are not compared with it: the x402 / MPP pay-to, the
recipients the simulation traces behind a contract call, allowance spenders, the payee of an MCP gateway call. The
denylist, recipient screening and `LEEWAY_COUNTERPARTY_LIMITS` do check every party.

To let value reach only the parties you list, add a `deny` rule on `counterparty` with `not_in`. It matches when any
party of the spend is not listed, so list the hosts you pay and the addresses they pay to:

```json
{ "name": "listed-parties-only", "when": { "counterparty": { "not_in": ["api.example.com", "0x1111…1111", "0x2222…2222"] } }, "effect": "deny" }
```

With this rule, an x402 payment to `api.example.com` whose pay-to is not `0x1111…1111` or `0x2222…2222` is refused,
and so is a contract call to a listed address that moves value to an unlisted one. A merchant that changes its pay-to
is refused until you add the new address. A swap's routers and pools are parties too, so this rule refuses swaps: when the agent also swaps,
scope the rule with `action` (for example `"action": { "in": ["transfer", "contract_call", "x402"] }`), and the
swap's parties are then left to the denylist, screening and the counterparty budgets.

### Agents

Version 2. `agent` matches the acting agent:

- **Multi-agent mode** (`LEEWAY_AGENTS_FILE` or `LEEWAY_AGENTS`, [MULTI_AGENT.md](MULTI_AGENT.md)): the registered
  agent the request authenticated as (its bearer token over HTTP, `LEEWAY_AGENT_ID` for a stdio server). An action
  without an authenticated agent is unknown and fails closed.
- **Single-agent mode**: always `_single`. It can never be a registered id (ids start with a letter or digit).
  `LEEWAY_AGENT_ID` is only a ledger label there, not an identity, so rules do not see it.

Ledger entries record the agent of each spend; per-agent budgets (`"per": "agent"`) and `policy replay` read it back
(in single-agent mode every entry counts as `_single`). The registry's own per-agent limits still apply on top: like
every rule, an `agent` rule can only add restrictions.

### Time zones

Version 2. `tz` takes an IANA name (`Europe/Berlin`, `America/New_York`, `UTC`), checked against the runtime's time
zone data (Node's `Intl`, no extra dependency), and makes `hours` and `days` in that rule local. Without `tz`
everything stays UTC, and `utc_hours` is always UTC. A rule's wall clock follows daylight saving time:

- **A skipped hour** (spring forward: 02:00-03:00 in New York on 2026-03-08) never happens, so a window inside it
  never matches that day, and a window across it is one hour shorter.
- **A repeated hour** (fall back: 01:00-02:00 in New York on 2026-11-01 happens twice) matches both times.

```json
{ "name": "us-session", "when": { "action": "swap", "asset": ["tslax"], "hours": { "from": "16:00", "to": "09:30" }, "tz": "America/New_York" }, "effect": "deny" }
```

If the runtime cannot resolve a zone the file names (a zone removed in a later version of the time zone data), the
time is unknown and restricting rules apply (fail closed).

### First payments to new recipients

A version 2 file can refuse or park first payments without the environment setting, for some actions only:

```json
{ "name": "first-payments-need-me", "when": { "recipient": "new", "action": ["transfer", "x402"], "usd": { "min": 0.01 } }, "effect": "needs_approval" }
```

Unlike `LEEWAY_NEW_RECIPIENT`, a rule also sees $0 actions (add a `usd` minimum to skip them). The opposite direction,
letting a token approval pass without a human, cannot be a policy-file rule (the file only restricts): it is the
environment setting `LEEWAY_APPROVE_ALLOW` ([SCREENING.md](SCREENING.md#allowance-pins-leeway_approve_allow)).
`policy test` fixtures take `"recipient": "new" | "known"` (left out, it is unknown and fails closed).

### The allowlist and the parties of a spend

`LEEWAY_ALLOWLIST` (an environment setting, not a rule) checks the **counterparty** of a spend: the merchant host, the
called contract, or the payee of a plain transfer of a curated token; a swap on Leeway's own route counts as
`kyberswap`. By default the other addresses a spend pays are not compared with the allowlist: an x402 pay-to, value a
called contract passes on, a spender. The denylist and recipient screening check them, and `LEEWAY_COUNTERPARTY_LIMITS`
and this file's budgets count the pay-to, the addresses the wallet pays directly and the spenders. This default is what
a list of hosts and protocol names needs: an owner who lists `api.example.com` or `kyberswap` cannot list the pay-to
addresses or the pools behind them.

To let value reach only listed addresses, there are two ways:

- **`LEEWAY_ALLOWLIST_PARTIES=on`** (1.11, opt-in, off by default). The allowlist (and an agent's own allowlist in
  multi-agent mode) then also binds the addresses in the table below, by the same rule as the counterparty:
  - when value moves, an off-list address is refused, and the refusal names it and says how to list it;
  - when nothing moves (an approval, a $0 call or permit), the spend is parked for you, and no grant, session or mandate
    covers it;
  - a priced payment within the micro-allowance is exempt, as for the counterparty.

  This is strict on purpose: a protocol's internal contracts receive value too (a vault's strategy, a pool, a lending
  market's reserve), so an owner who lists a protocol may have to list the contracts it routes the value through. The
  refusal names each one. The wallet's own accounts and burn addresses never count.

  Any value other than `on` or `off` stops the server (and reads as `on`). A config file can turn it on, never off.
  Turning it off after the first start is held until you confirm it ([AGENT_PROOF.md](AGENT_PROOF.md)); turning it on
  applies at once. With an owner key anchored, only the owner key confirms turning it off
  (`leeway-mcp owner-key confirm <id>` in your own terminal), as for the circuit breaker
  ([BREAKER.md](BREAKER.md#owner-protected-1110)): the Telegram owner chat gets the held change with a Keep button and
  no Confirm button, since the bot token sits in the MCP client config, which the agent may read. Without an owner key
  the Telegram owner chat confirms it (and the breaker), and so can anything that reads its bot token, so set an owner
  key. Confirm with this version's CLI (the advice names it,
  `npx -y leeway-mcp@<version> owner-key confirm <id>`): an older CLI cannot show the switch, so a held change it
  confirms never turns the switch off, and the switch stays on. `leeway-mcp doctor` shows an `allowlist parties`
  row whenever an allowlist is set or the switch is on: the setting in force (the anchored owner state, not the
  terminal's environment), and what it binds. Without an owner key, where only the Telegram owner chat confirms turning
  it off, the row is a `!` and says so, as the circuit breaker row does; the Owner Console's settings list shows it with
  `protected_by: "telegram"` ([OWNER_CONSOLE.md](OWNER_CONSOLE.md)). An older version (1.10 or earlier) that starts on the same state folder
  does not enforce the switch, though the state keeps it. Every start of 1.11 then warns about it (doctor shows it
  too), so you can review what that version decided. Leeway reads the whole owner-state history for it, so a record
  appended later does not hide it. Once you have reviewed those entries, `leeway-mcp owner-state acknowledge-older`
  in your own terminal signs, with the owner key, that you reviewed the records listed (every one not acknowledged
  yet, the earliest first, with the ledger entry each start wrote): starts stop warning about them, and `doctor`
  shows ✓ for them only. A later recording start of an older version warns again. Since 1.12 Leeway also sees what an
  older version decided in the ledger, whatever it recorded in the owner state: every entry 1.12 and later write
  carries a marker (`"lw":1`), and decision entries without it after the marker's era began (the first 1.12 start
  that records anything), while the switch was on, warn too, by ledger entry range (an older firewall proxy, which
  records nothing in the owner state, included); `acknowledge-older` signs those ranges too. Since 1.13 a running
  server sees such a range while it runs too (on its own ledger reads and appends, and once a minute): it logs the
  warning, sends it to the owner's channels once per incident (and again at most once an hour when new ranges in it
  spend), marks it in `doctor`, and keeps enforcing every limit
  ([AGENT_PROOF.md](AGENT_PROOF.md#what-152-adds-on-a-shared-machine)). 1.11 enforces the switch
  but writes no marker, so a 1.11 run after 1.12 shows there as well: review and acknowledge those entries. With an
  owner key, only that acknowledgement, or an owner-state reset of 1.12 or later that you accept while the owner key anchored after it
  is confirmed (not on probation), clears the ranges; confirming a change does not (without an owner key, a change confirmed in the Telegram
  owner chat clears the ranges that ended before the start that held it). What the marker does not prove (a rewrite of
  the ledger together with the head copies outside the state folder, with no Telegram pin naming a later entry):
  [AGENT_PROOF.md](AGENT_PROOF.md#what-152-adds-on-a-shared-machine). For the older-version records, the warning also
  clears after an owner-state change you confirm on this version with the owner
  key or the Telegram owner chat (a confirmation an older CLI made does not clear it: only one that binds the switch
  does), or after `leeway-mcp owner-state reset`; with `LEEWAY_UNKEYED_OWNER=agent-can-approve`
  (no owner proof exists) a later record of this version clears it.
- **A policy-file rule** with `counterparty` `not_in` ([above](#allow-lists-in-and-not_in)), which matches the
  counterparty and the parties the callers pass (the pay-to, the addresses the wallet pays directly, the spenders), with
  the switch off:

```json
{ "name": "only-listed-payees", "when": { "counterparty": { "not_in": ["0x1111…1111", "api.example.com"] } }, "effect": "deny" }
```

What the switch binds, besides the counterparty:

| Action | The counterparty | Addresses the allowlist also binds |
|---|---|---|
| x402 / MPP payment | The merchant host | The pay-to the merchant names (the MPP recipient) |
| Transfer (native, or a plain `transfer` of a curated token) | The payee | Anything else the simulation traces receiving value |
| Transfer of any other token | The token contract | The payee, and every address the simulation traces receiving value |
| Contract call (a batch too) | The called contract | Every address the simulation traces receiving value, whoever moved it (shares minted to someone, value the contract forwards, a payout to a beneficiary stored earlier), the recipient of a known bridge call (one no address can stand for is parked), every spender granted a right (`approve`, `setApprovalForAll`, Permit2, operators), and, from 1.12, the addresses the calldata names ("Addresses the calldata names" below) |
| Approval (`approve(spender, amount)`, `setApprovalForAll`) | The token contract | The spender (parked: nothing moves) |
| Revoke (`approve(spender, 0)`) | The token contract | None for the revoked spender: a revoke grants nothing, wherever it is in a batch. From 1.12, a revoke Leeway cannot confirm ("Addresses the calldata names" below) is parked when its spender is not on the list |
| Permit signed through the firewall (EIP-2612, DAI, Permit2) | The first spender | Every spender the permit names (parked: nothing moves) |
| EIP-3009 transfer authorization, delegation (firewall) | The payee, the delegate | None besides it |
| Marketplace order signed through the firewall (Seaport) | The verifying contract | None: an order is always an owner decision, whatever the lists say |
| Swap on Leeway's own route (`execute_swap`) | `kyberswap` | Exempt only when ALL of these hold: the swap is Leeway's own route (built by the quote, with the pinned router); the bought token is the native coin, a token of Leeway's built-in token list for that chain, or a token on the allowlist (and on the agent's own allowlist, when it has one); the simulation shows the bought token reaching the wallet at or above the quote's minimum; and what leaves the wallet of the sold token totals at most the quoted amount in. Once that delivery is confirmed, the sold token, up to the quoted amount in, may go to any address the route chose (the router, its executor, a pool or any other), and neither the exact allowance for the pinned router nor what moves between other addresses is bound. Anything else that leaves the wallet is bound: another token, native value beyond the quote, more of the sold token than quoted. When any of the conditions fails (a bought token outside that list and off the allowlist, whose delivery a token contract can fake; or the bought token not arriving at the minimum), every address the simulation traces receiving value is bound |
| MCP gateway call (`leeway-mcp gateway`) | The payee the owner's mapping reads | The addresses beside the payee the mapping reads, a token bought by address included: list that token, or the call is refused. Other addresses in the arguments are not bound; the denylist and screening check them |

`check_policy` (the policy preview) of a swap binds the `parties` it is given: it has no simulation to apply the swap-route rule with, so a preview can be stricter than the real swap.

**Addresses the calldata names (1.12).** A contract can credit an address in its own storage and move the value to
itself only: `depositFor(0xB…, amount)` on an escrow or a staking contract books the deposit to `0xB…`, and no transfer
names `0xB…`. Since 1.12 both lists read the calldata of every simulated transaction (the agent's calls, also inside a
multicall, a Safe or a smart account; never the planner's funding pull):

- **The denylist**, whatever the switch: a listed address the calldata names anywhere (an argument, a packed path, a
  word with dirty upper bytes, nested calldata; every 20 bytes at a byte boundary, as recipient screening reads
  calldata), or the target of any of the calls, is refused, though nothing moves to it. A revoke of a listed spender is
  never refused for it, so revoking a drainer's rights stays possible. Every revoke shape counts, sent with no value:
  `approve(spender, 0)` and the other approval-type calls that grant nothing (`setApprovalForAll(operator, false)`,
  Permit2 `approve(token, spender, 0, 0)`, Compound III `allow(spender, false)`, Morpho `setAuthorization(spender,
  false)`, credit delegation set to 0 ...), `decreaseAllowance`, ERC-777 `revokeOperator`, DAI-style `nope`, Permit2
  `lockdown`, and the authority revokes (DAI-style `deny`, `revokeRole`, Safe `removeOwner` and `disableModule`).
  - A plain revoke goes through: on a token of Leeway's or the host's token list, `setApprovalForAll(operator,
    false)`, or a revoke the simulation confirms with the contract's own event for that spender (an `Approval` with
    amount 0; for Permit2, its `Approval` with amount 0 or its `Lockdown`, for the same token and spender).
  - A revoke Leeway cannot confirm that way (a contract that is not a known token, no such event), and every authority
    revoke, is parked for you when nothing moves, never refused: the reason names it as an unverified revoke of a
    denylisted spender. An authority revoke stays an authority change a human decides in any case.
  - A call of a revoke's shape that moves value (native value sent with it, or a contract that takes tokens) is no
    revoke: refused.
  - The sender, its own accounts and burn addresses are never read.
- **`LEEWAY_ALLOWLIST_PARTIES=on`**: an address argument the calldata names is a party too.
  - An address argument of a call Leeway decodes with no contract code (an EIP-7702 delegation counts as none) binds
    like a receiver: off the list, refused when value moves, parked when nothing does. Decoded: a known signature such
    as `depositFor(address,uint256)`, `deposit(uint256,address)` or a router's `to`; an approval-type call; the
    recipients of the Universal Router commands (V2 and V3 swaps, Permit2, sweep, transfer, wrap and unwrap, the v4
    actions of `V4_SWAP`, position-manager calls, sub-plans); the Uniswap v4 PositionManager's `modifyLiquidities`
    (a position's owner); SwapRouter02 `sweepToken` and `unwrapWETH9` (and their fee variants); Uniswap V2
    `addLiquidity` / `removeLiquidity` (and their ETH variants); the Uniswap V3 position manager's `mint`, `collect`,
    `increaseLiquidity` and `decreaseLiquidity`; the 1inch v5 and v6 `swap` (the executor and the receivers); CoW
    Protocol EthFlow `createOrder` (the receiver); the target of a call a smart account or Safe runs. The tokens,
    pools, hooks and amounts of these calls are not read as parties; their opaque bytes (a v4 hook's data, an
    executor's calldata) are read as below.
  - The same argument with contract code (a contract the agent picked, a protocol's own contract) is parked for you
    when it is not on the list.
  - An address-shaped word of calldata Leeway does not decode (12 zero bytes, then an address part), with no contract
    code, is parked for you when it is not on the list. A large number looks like one: an amount above 2^80 base units
    (about 1.2 million tokens of an 18-decimal token) in calldata Leeway does not decode is parked too, unless it
    equals an amount the simulation traces into or out of the wallet. When the word reads as a number (6 or more
    leading zero bytes), the reason shows it as one and does not suggest listing it.
  - Whom a revoke Leeway cannot confirm takes a right from, off the list, is parked for you (a revoke grants nothing:
    never refused for it).
  - Left out: the sender and its accounts, the called contracts, known tokens and the tokens the transaction moves, burn
    addresses, all-ones numbers (`type(uint160).max`, a Permit2 amount; `type(uint128).max`, what a Uniswap V3 fee
    collection asks for), and what a plain revoke names. More than 256 addresses to read the code of: the owner decides.
    A priced payment within the micro-allowance stays exempt, as for every party; the network fee the client sets with
    a firewall request is not part of that payment.
  - Leeway's own swap route (`execute_swap`) is left out: the swap-route rule in the table binds it. The same router
    calldata sent raw (through the firewall or `send_transaction`) is read as above.

**A limit.** An address the calldata carries in another shape is not seen by the switch: inside calldata Leeway does
not decode, an address that is packed, sits in a word with dirty upper bytes or in nested calldata at another offset,
a contract (an address with code), an index or a hash that stands for it, an address a contract stored in an earlier
transaction, or a word equal to an amount a token reports moving to or from the wallet in the same transaction (it is
left out as an amount). A contract Leeway does not know can emit a revoke event itself: a $0 revoke-shaped call to it
is not refused for the address it names (one that moves value still is). The other way round, calldata Leeway does not decode can park a legitimate call: a router, aggregator or
protocol call outside the list above that carries an amount above 2^80 base units the simulation does not trace
exactly (a minimum output, for example) reads as an address-shaped word and is parked for you. The denylist still sees every listed address that appears as 20 bytes. List only contracts you trust to
credit the addresses you expect, or have calls to such a contract parked for you with a policy-file rule on the contract
(`"effect": "needs_approval"`).

A policy-file `not_in` rule and the switch differ in two ways:

- the rule does not see value a called contract passes on (the switch does);
- the rule compares the router and pools of a swap, so add `"action": ["transfer", "contract_call", "x402", "permit"]`
  to it if you list `kyberswap`.

### Screening and reputation

There is no condition on a recipient's screening or reputation result. Screening (`LEEWAY_SANCTIONS`) runs inside the
environment policy before the file and a hit is already a hard deny that nothing covers, so a condition could not make
it stricter, and a clean result can never allow anything here. Reputation is looked up by some callers only (x402
pay-to addresses and simulated transactions, not swaps or the firewall), and a flagged counterparty is already refused
while unavailable reputation already needs the owner; a decision cannot tell "checked and clean" from "not checked",
so a condition on it would either fail closed on every path that does not look it up or treat "not checked" as clean.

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
| `pay_to_matches` | `true` / `false` | The pay-to of this 402, on its network, is one the index saw this endpoint advertise (the same address on another network does not count). Since 1.11 only options under a scheme Leeway pays (`exact`, `upto`) count, and a burn or zero address (`0x0…0`, `0x…dEaD`, the precompiles) is never a known pay-to ([details](X402_TRUST_INDEX.md#what-counts-as-an-observed-pay-to)); since 1.12, with an index of method 2.3.0, the scheme and the asset must match too (an older index compares network and pay-to); the same for the two `pay_to_seen_*` facts |
| `age_days` | range | Base only (unknown for a burn or zero address, and so is `payers_24h`): days since the pay-to was first seen, as far as a bounded scan can tell. A lower bound when it held USDC or had a nonce at a checkpoint (30, 7 or 1 day back); otherwise days since its earliest USDC transfer received in the last 24 hours, which is not necessarily its first ever (an address emptied through signed authorizations looks new) |
| `payers_24h` | range, whole number | Base only: distinct senders of USDC to the pay-to in the last 24 hours. Anyone can manufacture payers (wash payments): never read it alone |
| `pay_to_seen_for_endpoint` | `true` / `false` | Preview, 1.5.0 ([x402 Trust Index](X402_TRUST_INDEX.md), index method 2.1.0): the pay-to of this 402, on its network, is one the index observed on this exact endpoint (same endpoint key). Unknown when the endpoint is not listed under its key |
| `pay_to_seen_for_host` | `true` / `false` | Preview, 1.5.0: the same on any endpoint of the same origin. Origin-wide: on a multi-tenant origin (a gateway or marketplace serving many payees) it is true for any tenant's pay-to, so prefer `pay_to_seen_for_endpoint` to park unknown pay-tos |
| `price_over_max_pct` | range, from 0 | Preview, 1.5.0: percent the live amount is above the highest amount the index observed for this endpoint, scheme, network and asset, rounded up to 0.0001 (0 only at or below it) |
| `merchant_statement_valid` | `true` / `false` | Preview, 1.8.0 ([spec](specs/merchant-statement-v1.md), index method 2.2.0): the paid origin serves a merchant statement at `/.well-known/leeway-merchant.json` that verifies here (signature, the merchant's key document, validity window, domain = the paid host). The index carries the document; the server verifies it again, so an index can withhold a statement (unknown) but cannot make one up. `false`: none served, or invalid or expired. Unknown: the index has no record for the origin or could not read it |
| `pay_to_in_merchant_statement` | `true` / `false` | Preview, 1.8.0: the live pay-to, on its network and asset, is one the merchant signed for this URL (method GET, the earliest matching endpoint entry). Unknown without a valid statement or a comparable live option. The reason of a rule that parks it reads "pay_to not in merchant statement" when you use that wording in its description |
| `price_within_statement` | `true` / `false` | Preview, 1.8.0: the live amount is at or below the signed `max_amount` for this endpoint, scheme, network, asset and pay-to (false too when the pay-to, scheme or endpoint is not in the statement) |
| `pay_to_changed_days` | range, from 0 | Preview, 1.5.0: days the index observed the origin's pay-to unchanged (from the later of the last observed change and the first observation, up to the newest readable observation on the origin, floored to 0.1). Without an observed change it is a lower bound, and a range it cannot decide (`{ "max": 14 }` on a host observed for 3 days) is unknown, so a restricting rule applies. A live pay-to the index never observed on the origin, or one no longer in its current options, is a change now (`0`); an origin the probes have not read for more than two days is unknown. Since 1.13, with an index of method 2.4.0 or later, it is per (scheme, asset): the count restarts, exact, when the live option itself (its scheme, network and asset, to that pay-to) was first offered on the origin, if that is later, so an `upto` or another-token option newly offered to a long-known address reads recent ([X402_TRUST_INDEX.md](X402_TRUST_INDEX.md)) |

Ranges take `min` and / or `max`, both inclusive, so "uptime below 90%" is `{ "max": 0.89 }`. An index older than one
already accepted from the same source and key is stale like one older than 8 days (every fact unknown), and a load
error is recorded as a fixed category, never as text from the index ([details](X402_TRUST_INDEX.md#the-index-file)). A rule on index facts
names the facts it used in its reason (`policy rule "x": needs_approval; x402 index ok: pay_to_seen_for_host=false`),
and the facts, with the index's status and load error, are written to the ledger: see
[docs/X402_TRUST_INDEX.md](X402_TRUST_INDEX.md#in-the-decision-and-the-ledger).

```json
{ "name": "flaky-endpoint", "when": { "action": "x402", "x402_index": { "uptime_7d": { "max": 0.89 } } }, "effect": "needs_approval" },
{ "name": "new-pay-to", "when": { "action": "x402", "chain": "base", "x402_index": { "age_days": { "max": 7 } } }, "effect": "needs_approval" },
{ "name": "unlisted", "when": { "action": "x402", "x402_index": { "listed": false } }, "effect": "needs_approval" },
{ "name": "pattern-text", "when": { "action": "x402", "x402_index": { "listed": true, "flags": ["pattern-instruction-override", "pattern-secret-phrase"] } }, "effect": "needs_approval" }
```

**Signed merchants.** A merchant statement proves what the merchant signed, not that it is honest; it is not a
certification. The file can only restrict, so "signed merchants pay with fewer prompts" is the environment's
micro-allowance (`LEEWAY_MICRO_ALLOWANCE_USD`) plus rules that park everything else:
[examples/policies/signed-merchants.json](../examples/policies/signed-merchants.json) holds a payment for a host without
a valid statement, a pay-to not in the statement, a price above it, or an index that cannot answer, and asks above $0.10.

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

### Pay-tos that are never paid

Before any limit, rule, grant, session, mandate or approval, `x402_pay`, `x402_quote`, `x402_authorize` and paid MCP
calls (they all pay through `x402_pay`), MPP (`request.recipient`) and the Firewall (an EIP-3009
`TransferWithAuthorization`, the way an x402 client pays through the proxy, and the `witness.to` of an x402 upto
payment, a Permit2 witness transfer to the x402 upto proxy) refuse a pay-to that is never a payee. A
payment there is lost: no one can spend from the address, it is a contract that credits a plain token transfer to no
one, or it is a contract anyone can make move the tokens it holds. The Firewall also refuses an EIP-3009
`ReceiveWithAuthorization` made out to any of these addresses (1.12), except Circle's GatewayWallet, which submits its
own deposits. Nothing is signed, reserved or recorded, the refusal names the address, and no approval can allow it. When the
merchant also offers an option with a real pay-to, that one is paid. `policy_explain` gives the same refusal for the
pay-to (its first party) with `refused_before_policy: true`.

| Set | Addresses | Chains |
|---|---|---|
| Burn, zero and low addresses | every address `0x0` to `0xffff` (1.12; before, the zero address and the precompiles `0x…0001` to `0x…0011` and `0x…0100`): no key signs for one and a contract address is a hash, so what lives there is a precompile or a chain's system address, such as the ArbOS precompiles (`0x…0064` to `0x…0072`, `0x…00c8`, `0x…00c9`, `0x…00ff`) on Arbitrum and Orbit chains; `0x…dEaD`; the exact vanity burn `0xdead000000000000000042069420694206942069` (1.12) | every chain |
| Leeway's own contracts (1.12) | Permit2, the x402 upto proxy (`x402UptoPermit2Proxy`), Circle's GatewayWallet (testnet and mainnet) | every chain |
| Pinned stablecoins (1.12) | every pinned x402 asset (USDC, USDG on Robinhood Chain), USDC on Arc, the curated USDC, USDT and DAI | every chain, not only the option's own |
| Public executor contracts (1.12) | contracts anyone can make move the tokens they hold, so a token sent there can be taken by whoever calls them next: Multicall3, Multicall2, Multicall (v1), Vectorized's Multicaller, MulticallerWithSender and MulticallerWithSigner, Safe's MultiSendCallOnly 1.3.0, 1.4.1 and 1.5.0, UniswapInterfaceMulticall, Uniswap SwapRouter and SwapRouter02 and the V3 NonfungiblePositionManager (public `sweepToken`), the Uniswap Universal Router deployments (public `SWEEP`), the Uniswap V4 PositionManager (its `SWEEP` action), PancakeSwap's SmartRouter and V3 NonfungiblePositionManager (`sweepToken`) and Universal Router (`SWEEP`), Biconomy's trusted forwarder. 83 addresses in `server/src/public-executors.js`, each with the chains where its code was read and checked on 2026-12-28 (266 deployments, the code hash of each). The refusal names the contract ("Multicall3: anyone can make it move tokens it holds") | every chain. On a chain where the table does not list the address, the refusal says that the address holds the executor on the chains listed and that its code on this chain was not read or is other code (at 56 such pairs other code lives, often the same deployer's other contracts); it is refused there too |

How a public executor was admitted: on each chain, its code was read from the chain's public RPC (`eth_getCode`); Sourcify
verifies that address on that chain as the named contract, or the code hash equals such a verified deployment, or (seven
Universal Router deployments and the V4 PositionManager on Celo, which have no Sourcify record) the code differs from a
verified one of the same contract and size only in runs of at most 32 bytes
(constructor values and the metadata hash); and in a read-only `eth_call` with a state override that credits the
contract a balance (1,000,000 units of a token on that chain, or one native coin), an arbitrary caller made it send that
whole balance to another arbitrary address, read in the same call, while one unit more reverted (UniswapInterfaceMulticall's
inner call fails without reverting, and nothing moved; the V4 PositionManager's `SWEEP` takes the whole balance). A state
override applies to that one call only: nothing on chain changes. MulticallerWithSigner and Biconomy's forwarder act only
on a signed request, so they were checked from their verified source (the signer is any key). The table is pinned by its
SHA-256 (`PUBLIC_EXECUTORS_SHA256`, with a second copy in `test/public-executors.js`): an edited table that does not match
its pin stops the server from loading. `server/scripts/public-executors-pin.mjs --digest` prints the digest (offline) and
`--verify` re-reads every code hash (read-only RPC; not part of CI). A chain removed from `data.js` must leave the table
in the same change, or the server does not start. Not in the table: Safe's
`MultiSend` (it refuses a direct call; it is used through a Safe's delegatecall), Gelato's ERC-2771 relays (only Gelato's
executors may call them), routers whose rescue function is owner-only, and settlement contracts where solvers decide.

A permit whose spender is a public executor that calls any contract for any caller (the multicalls, Safe's
MultiSendCallOnly, the forwarder: `anyCall` in the table) is refused by the Firewall with `-32041` (1.12): an EIP-2612 or
DAI `Permit` and every Permit2 form (`PermitSingle`, `PermitBatch`, `PermitTransferFrom`, witness transfers). Anyone can
make such a contract call `transferFrom` or Permit2 for the owner's tokens, so the allowance is anyone's. A permit to a
router or a position manager, which pulls only from its own caller, is held for the owner as every permit is.

From 1.13 the same holds for transactions. `send_transaction`, the Firewall (`eth_sendTransaction`,
`eth_signTransaction`, `eth_sendRawTransaction`, every call of a `wallet_sendCalls` batch) and every signer at the last
step refuse a call that grants such a contract an allowance or an operator right: ERC-20 `approve` and
`increaseAllowance` (and the other allowance setters Leeway decodes), Permit2 `approve(token, spender, amount,
expiration)` and the on-chain Permit2 `permit` (single and batch), ERC-721 / ERC-1155 `setApprovalForAll(operator,
true)`, ERC-721 `approve(spender, tokenId)` (token id 0 included), also inside a smart account's `execute` /
`executeBatch` or a Safe's `execTransaction` and `multiSend`. For this rule a batch is read call by call, up to 4,096
calls; elsewhere a batch of more than 64 calls counts as one the decoder cannot read and is held for the owner. A part of
a call the decoder cannot read, or one that nests calls more than four levels deep, is refused when that part's calldata
names such a contract's address. The scan leaves out what the decoder did read, including a container's own target, so a
Safe batch's delegatecall to MultiSendCallOnly or a call made to Multicall3 is not refused for that address. What the simulation
sees granted counts too (an `Approval` or `ApprovalForAll` of the agent's account to such a contract, whatever call made
it). The refusal names the call, the token contract and the executor; no approval, grant or limit allows it.

A revocation is not refused for it: `setApprovalForAll(operator, false)`, a Permit2 `approve` of 0, `decreaseAllowance`,
and `approve(spender, 0)` on a token Leeway knows on that chain. `approve(spender, 0)` on any other contract is refused,
since on an ERC-721 it approves token id 0 and the calldata does not say which kind of token the contract is; the same
holds inside a wrapper whose inner target is not a known token, and on a chain where Leeway knows no token. Such a
revocation can be made in the wallet itself.

Typed data the Firewall does not decode (such as `PermitForAll(owner, operator, …)`) is refused with `-32041` instead of
being held as "cannot decode" when a party field names such a contract: `spender`, `operator`, or a delegation field
(`manager`, `authorized`, `delegatee`, `masterContract`, `relayer`, `delegate`), in any case and with an optional leading
underscore. The fields are read at any depth up to 64 levels and 1,000,000 values (the typed-data validator allows 32
levels); a message beyond those bounds is refused unread. A struct whose `approved`, `isAllowed` or `isAuthorized` flags
are all `false` is a signed revocation and is not refused for its own party fields, unless the struct, or a struct inside
it, also has an amount-like field (`value`, `amount`, `allowance`, `wad`, `limit`, `cap`) or an `allowed` flag that is not
`false`. A permit the Firewall decodes
(EIP-2612, DAI, Permit2) to such a contract is refused whatever its amount or flag (1.12). An allowance to a router or a
position manager is judged as before.

Exact addresses and fixed ranges only: a real merchant's address cannot fall into any of them by chance (outside the
exact lists, only an address with 36 leading zero hex digits matches; `0x…10000` does not), so this refusal cannot be turned against a
legitimate merchant. The x402 index uses the burn set only ([details](X402_TRUST_INDEX.md#what-counts-as-an-observed-pay-to)).

Not covered:
- other vanity burn addresses: an address that merely looks like a burn (`0xdead…`, many zeros) is never guessed;
- system contracts above `0xffff` (OP Stack predeploys at `0x4200…`, for example);
- public executor contracts that are not in the table (other deployments, other chains' own multicalls), and chains whose
  public RPC did not answer when the table was read (Arc: HTTP 403 from where it was read);
- an allowance transaction to a public executor that is not `anyCall` (a router, a position manager): it is judged as any
  other transaction (an allowance always needs a human);
- typed data that names an `anyCall` executor in a field other than the party fields above (such as `operatorAddress`):
  held for the owner as typed data the Firewall cannot decode;
- plain transfers and MCP gateway spends, where the payee is the agent's own argument and the limits decide.

### Effects and budgets

All rules that match apply, and the result is the strictest of the environment decision and every matched effect:
`deny` beats `needs_approval` beats `allow`. Order in the file does not matter.

- `deny`: refused, whoever approves. An owner approval cannot override it.
- `needs_approval`: parked for the owner (Telegram, CLI, admin endpoint, owner key if configured). An approval
  covers that exact action once, like every other approval. A spend grant or a budget session never covers it.
- `allow`: changes nothing. It exists for rules that only carry a budget, and so that the trace shows which rule an
  action fell under.

A `budget` is checked whenever the rule matches. `per_tx_usd` compares the action's USD value; the other amounts add
the action to the earlier spends in their window that match the same rule, read from the hash-chained ledger and from
spends in flight. Above any of them, the rule's effect becomes the stricter of its `effect` and `over`. A rule without
conditions and with a budget lowers the overall budget.

| Key | |
|---|---|
| `per_tx_usd` | One action |
| `daily_usd` | The calendar day of the action: UTC, or the budget's `tz` |
| `weekly_usd` | Version 2. `window` `calendar` (default): the ISO week of the action, Monday 00:00 to Sunday 24:00 in the budget's `tz` (default UTC). `window` `rolling`: the 7 x 24 hours before the action |
| `monthly_usd` | Version 2. `calendar`: the calendar month of the action in `tz` (February 2028 has 29 days). `rolling`: the 30 x 24 hours before the action |
| `window` | Version 2. `calendar` or `rolling`, for `weekly_usd` and `monthly_usd` (a `daily_usd` is always a calendar day) |
| `per` | Version 2. `counterparty` (each merchant or recipient its own budget), `agent` (each agent its own), or both; without it the budget is shared by everything the rule matches |
| `tz` | Version 2. Where a calendar day, week or month starts; refused on a budget without a calendar window |

```json
{ "name": "vendor-month", "when": { "action": "transfer", "counterparty": ["0x3333…3333"] }, "effect": "allow", "budget": { "monthly_usd": 50, "over": "deny" } },
{ "name": "per-agent-week", "effect": "allow", "budget": { "weekly_usd": 300, "window": "rolling", "per": "agent", "over": "needs_approval" } }
```

A budget on a counterparty counts the spends where that counterparty was the counterparty or any party (an x402 pay-to,
a token recipient behind a router): every decision, claim and ledger entry records the normalised parties in its
action. Ledger entries written before parties were recorded count by their counterparty only. `"per": "counterparty"`
likewise counts history that shares the counterparty or a party with the action.

Counting is bounded: past 20 million history entries x rules examined, or 1.5 s, the decision is `deny` and says so
(the work limit is deterministic, so `policy replay` stops at the same point). A decision over a month of one-a-minute
payments with 100 zoned budgets takes tens of milliseconds.

Weekly and monthly budgets are counted like daily ones: from the verified ledger plus the reservations of spends in
flight, evaluated under the cross-process ledger lock when a spend reserves its amount right before signing, so two
parallel spends (two processes, or stdio and HTTP on one ledger) can never both pass the last dollars of a week or a
month. The lock names its owner (process id, host, start time) and the owner keeps a heartbeat while it counts; another
process breaks it only when the owner process is gone or its heartbeat is older than 30 s (one breaker at a time), and a
spend that cannot take the lock within 15 s is refused. A spend that already happened (recorded after the payment) is
never lost to a busy lock: it goes to a pending-spend journal next to the ledger, counts in these budgets until the next
write under the lock appends it, and keeps its original time. `policy replay` gives each spend exactly the history the live decision had, so it
reproduces these budgets.

When history lacks a field a rule tests (entries written before 0.9 carry no action context), the entry is counted
towards the rule's budgets anyway: unknown history counts more, never less. The same holds for a time (a weekly or
monthly budget counts an entry or action without a time; a version 1 daily budget keeps its behaviour), a counterparty
or an agent (`per`: an entry that does not record one counts against every one).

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
budget use (today, this week, this month). It does not check reputation, simulate, sign or record anything, and does not consider budget
sessions (`x402_quote` does). It is in every profile, `readonly` included. For action `x402` with a party (the pay-to)
that no one can spend from (every low address `0x0` to `0xffff`, `0x…dEaD`, the exact vanity burns), or (1.12) a
first party that is never a payee ([the list](#pay-tos-that-are-never-paid)), it
answers `deny` with the refusal `x402_pay` gives before any limit or rule, `refused_before_policy: true`, and the
policy's own answer in `policy_decision` ([details](X402_TRUST_INDEX.md#what-counts-as-an-observed-pay-to)). With an
index of method 2.3.0 its pay-to facts are unknown: it names no scheme, and those facts compare the scheme and asset.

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

`input` takes `action`, `chain`, `counterparty`, `parties`, `agent` (a registered id or `_single`; left out, it is
unknown), `value_usd` (required), `at` (ISO time, for time windows and budgets), `asset`, `contract`, `method`,
`slippage_bps`, `x402_index` (the index facts, see above), `protocol` (`x402` or `mpp`, for
`action: x402` only; left out, it is unknown, so a `protocol` rule matches fail closed) , `http_method` (`GET` or `POST`,
for `action: x402` only; left out, the payment is a GET, as the engine reads one) and `via` (`http`, `mcp` or `sdk`, for
`action: x402` only; left out, `http`). `base` is the decision the environment policy
reached (default `allow`); `history` lists earlier spends for daily, weekly and monthly budgets. `expect.rules`, when given, must equal
the set of rules that matched (an empty list means none). Fixtures are parsed as strictly as the policy file, and an
unknown key (a typo) is an error.

Exit codes: 0 every case passed, 1 at least one mismatch (with the trace printed), 2 the policy or a fixture is
invalid, or there are no cases. Put it in CI next to the file:

```yaml
- run: npx -y leeway-mcp policy test policy/tests --policy policy/leeway.policy.json
```

The policy playground (`site/playground.html`, in the repository for 1.2.0, not on leeway.icu yet) evaluates one
case at a time in a browser, with the same engine file (`server/src/policy-core.js`, copied by `npm run sync-site`):
it gives what `policy test` gives for that input, history and `base`. It models the policy file layer only, not the
environment limits, the ledger, approvals or simulation.

Each template has an "Open in playground" link below: it opens the template in the editor, fills the form with one of
its own `cases.json` payments and runs Check. The links point at leeway.icu (the page is part of the 1.2.0 site); from a
checkout, serve `site/` and open `playground.html#t=<template>`. `npm run sync-site`
writes the table from the template folders and `sync-site --check` (in `npm test`) fails when it is out of date.

<!-- BEGIN playground-links: generated by `npm run sync-site` from examples/policies/templates; do not edit by hand -->
| Template | Version | Cases | Policy playground |
|---|---|---|---|
| `dex-trader` | 2 | 21 | [Open in playground](https://leeway.icu/playground.html#t=dex-trader) |
| `night-mode` | 2 | 21 | [Open in playground](https://leeway.icu/playground.html#t=night-mode) |
| `read-only-research` | 1 | 10 | [Open in playground](https://leeway.icu/playground.html#t=read-only-research) |
| `robinhood-stock-trader` | 1 | 16 | [Open in playground](https://leeway.icu/playground.html#t=robinhood-stock-trader) |
| `screening-strict` | 1 | 15 | [Open in playground](https://leeway.icu/playground.html#t=screening-strict) |
| `subscription-payments` | 2 | 14 | [Open in playground](https://leeway.icu/playground.html#t=subscription-payments) |
| `team-budget` | 2 | 21 | [Open in playground](https://leeway.icu/playground.html#t=team-budget) |
| `testnet-only` | 1 | 11 | [Open in playground](https://leeway.icu/playground.html#t=testnet-only) |
| `trading-guard` | 2 | 21 | [Open in playground](https://leeway.icu/playground.html#t=trading-guard) |
| `treasury-payouts` | 2 | 18 | [Open in playground](https://leeway.icu/playground.html#t=treasury-payouts) |
| `x402-api-consumer` | 2 | 25 | [Open in playground](https://leeway.icu/playground.html#t=x402-api-consumer) |
<!-- END playground-links -->

### `leeway-mcp policy replay [--policy <file>] [--since <date|7d|24h>] [--limit <n>] [--json]`

Re-evaluates every spend in the ledger under a candidate file, as if the environment policy had allowed it (it did,
or the owner approved it), with the history the live decision had: the earlier spends of the UTC days its budgets look
at (the same day for UTC daily budgets, up to 33 days for monthly ones), and the agent each entry records in
multi-agent mode (`_single` otherwise). It prints how
many spends the file would have allowed, parked and refused, the USD involved, a breakdown by rule and the first
changed entries. When `--policy` names a different file than the one in force, it also says how many decisions would
be stricter or looser than under the current file. It reports whether the ledger's hash chain verifies.

Replay only reads the ledger file: no lock, no cache, no import, no write. Entries written before 0.9 have no
action context: their type and chain are read from the memo where it says (`swap … on base`, `x402 …`), and a
condition on asset, contract, method or slippage does not match them; the summary counts them.

### Pull requests: the Leeway policy check action

For a policy file kept in a GitHub repository, the [Leeway policy check action](../actions/policy-check/README.md) runs
`policy check` and `policy test` on every pull request that changes the file, compares the two versions rule by rule
in the canonical form above (a reformat, a reorder or a respelt host is not a change) and, with a sample ledger, runs
`policy replay` before and after. It posts one comment (updated on every run) that lists what loosens spending (a rule
removed, a budget raised or split per counterparty, an allow-list widened, an effect lowered, a condition that makes a
rule match fewer actions), what tightens it and what changes no decision, and it fails the check when the change
loosens spending and the pull request lacks the `policy-loosen-approved` label (configurable).

```yaml
permissions: { contents: read, pull-requests: write }
on: { pull_request: { types: [opened, synchronize, reopened, labeled, unlabeled], paths: ["**/leeway.policy.json", "**/policy-tests/**"] } }
jobs:
  policy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: Leeway-mcp/Leeway-mcp/actions/policy-check@v1.5.4
        with: { leeway-version: 1.5.4, ledger: policy/sample-ledger.jsonl }
```

A loosening here means the file restricts less than before: it can never go below the environment policy, but it removes
restrictions the team agreed on, which is what a reviewer should approve on purpose. Make the job a required check, and
keep the file under CODEOWNERS. `actions/policy-check/src/anonymise.mjs` turns a real ledger into a sample a repository
can hold (only what replay reads).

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
| [`team-treasury.json`](../examples/policies/team-treasury.json) | A treasury paying known vendors in stablecoins: no native coin or the usual volatile tokens (a list by name: other tokens are not refused), no trading, no contract calls, vendor budgets, business hours, a hard ceiling |
| [`team-treasury-stablecoins.json`](../examples/policies/team-treasury-stablecoins.json) | The same treasury as a version 2 file that moves only the listed USDC and USDT contracts, on Base or Ethereum (`asset` `not_in` by address: any other token, or a token named only by symbol, is refused) |

```bash
leeway-mcp policy test examples/policies/tests/trading-agent --policy examples/policies/trading-agent.json
leeway-mcp policy replay --policy examples/policies/conservative.json --since 30d
```

## Templates

Since 1.1.0, [`examples/policies/templates/`](../examples/policies/templates/README.md) has eleven templates (`trading-guard` since 1.11.0), each a
`leeway.policy.json` with its `policy test` cases (`cases.json`) in its own folder, shipped in the npm package.
**Templates are starting points, not compliance or legal advice**: hosts and addresses are placeholders and the
amounts are examples. Copy one with `leeway-mcp policy init --template <name>`, change it, update its cases, replay it
against your ledger, then point `LEEWAY_POLICY_FILE` at it. The test suite (`server/test/policy-templates.js`) runs
every template through `policy check`, its own cases, a set of negative cases and a replay, and checks that removing
any rule changes at least one decision.

| Template | For | What it enforces | What it does not |
|---|---|---|---|
| `x402-api-consumer` (v2) | An agent that only pays for APIs | x402 only, on Base; only the listed API hosts (any other merchant refused); $0.10 a call and $3 a day for the data APIs, any call above $0.50 asks, $5 or more refused, $10 a day for all x402; an unlisted endpoint, a changed or new pay-to, low uptime or flagged text asks, and with no index facts every payment asks; MPP asks | Rate an API's quality |
| `dex-trader` (v2) | A trading agent on Base | Swaps only, on Base, between listed tokens only (by address: ETH, USDC, WETH, cbBTC; anything else, stock tokens included, refused); slippage above 1% refused, 0.5-1% asks; $100 a trade and $500 a day, above $500 a trade or $1,000 a day refused; stand-alone allowances, other contract calls and permits ask | Price impact limits |
| `trading-guard` (v2) | A trading agent on Base, with the `dex-trading-guard` agent template ([TRADING.md](TRADING.md)) | Swaps only, on Base, listed tokens only by address (ETH, USDC, WETH, cbBTC); a notional cap per asset on both sides of a swap (ETH and WETH $100 a day, cbBTC $60 a day, refused beyond; above $40 or $25 a trade asks, also under a grant or mandate); $150 a day for all swaps; slippage above 1% refused, 0.5-1% asks; stand-alone allowances, other contract calls and permits ask | Profit and loss, price impact; it limits the blast radius and does not protect against losses from market moves |
| `robinhood-stock-trader` | An agent trading Robinhood Chain stock tokens | Swaps only, on Robinhood Chain; stock tokens 15:00-20:00 UTC on weekdays only; slippage above 0.5% refused; $100 a trade and $500 a day, above $500 a stock trade or $1,000 a day refused | Parity Guard's band, holidays and half days, position caps, the token-to-share ratio: they stay in the environment (`LEEWAY_EQ_*`) |
| `treasury-payouts` (v2) | Stablecoin payouts a person or team approves | Payouts only, stablecoins, Base and Ethereum; only to the listed recipients (any other address, also inside a batch, refused); every payout to the approvers; each vendor refused beyond $5,000 a payout or $10,000 a day; $25,000 a payout and $50,000 a day ceilings; business hours on weekdays | How many approvers (`LEEWAY_QUORUM`) |
| `subscription-payments` (v2) | One recurring charge to a fixed vendor | Transfers only, USDC on Base; the vendor $50 a charge and $50 a calendar month, all transfers $60 a day and $120 a month, refused beyond | Refuse other recipients (pair it with `LEEWAY_ALLOWLIST`, or add a `not_in` rule: [Only listed parties receive value](#only-listed-parties-receive-value)) |
| `read-only-research` | An agent that never spends | Every action type that moves value or grants access refused, and anything with a USD value; a zero-value revoke stays possible | Hide tools (use `LEEWAY_PROFILE=readonly`) |
| `team-budget` (v2) | Several agents on one wallet | The team's $50 an action and $200 a day, $100 a day per agent, ceilings of $500 a day and $250 an action, x402 and swap pools; only the buyer agent pays APIs, only the trader swaps, the research agent never spends; Base and testnets; contract calls and permits ask; signatures refused | Tools and allow-lists per agent (the agent registry) |
| `night-mode` (v2) | An overlay for unattended hours | 22:00-07:00 and weekends in Europe/London (set your zone; DST included): no contract calls, permits or signatures, nothing of $100 or more, transfers and swaps ask, a small x402 budget per London day; weekends: $1 or more asks, no contract calls | One budget across midnight |
| `screening-strict` | Owners who want unknown counterparties kept out | x402 only on Base to listed endpoints with a known pay-to older than 30 days and no flagged text, refused when the index cannot answer; MPP refused; every transfer and contract call asks; permits and signatures refused | Screening or reputation checks of its own: recipient screening (`LEEWAY_SANCTIONS`) runs in the environment |
| `testnet-only` | Building and testing | Every mainnet refused; $5 an action and $20 a day on testnets | Anything finer than chain and budget |

The seven templates marked v2 are version 2 files: they use allow-lists (`not_in`), `merchant`, `agent`, monthly
budgets and `tz`. The other four are unchanged version 1 files (their "only these chains" rules list every other
chain, and the test suite fails when a chain is added without placing it). What no template can express, because the
file has no condition for it: a recipient's screening or reputation result ([why](#screening-and-reputation)), price
impact, positions and Parity Guard's band. Those stay in the environment, intent mandates and grants.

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

**The one exception (1.11, pay from code preview).** A payment from your app's own HTTP client (`via: sdk`,
[PAY-FROM-CODE.md](PAY-FROM-CODE.md)) always asks the owner, also inside the micro-allowance, a grant or a budget
session, unless an `allow` rule names `via: sdk` and a `merchant` list. That rule lifts the owner hold for those
merchants: the payments then follow the environment's limits again (micro-allowance, daily limit, sessions), never less
than them. It may name `http_method`, but the method is only declared, so a rule that leaves POST out (`GET` alone)
lifts nothing. The validator does not call it a no-op, and the policy-check action reports adding it as a loosening
and removing it as a tightening. An agent that can write the file could add such a rule: keep the file where the
agent's OS user cannot write it, as for every other rule.

What the file cannot protect against: an agent that can write the file can delete its rules (back to the environment
policy, never below it). Keep the file somewhere the agent's OS user cannot write (root-owned, or another user's)
when its rules matter, review it like code (CODEOWNERS), and compare the sha256 `doctor` prints with the reviewed
version. See the [threat model](THREAT_MODEL.md).
