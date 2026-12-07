---
name: policy-from-goal
description: Turn a plain-English goal for an agent's spending into a draft leeway.policy.json and fixture cases, using only conditions Leeway's policy engine supports, plus the commands the owner runs to check and test it. Use when the user describes how their agent should be allowed to spend and wants a Leeway policy file.
when_to_use: >-
  Requests such as: write a Leeway policy for my agent, my agent pays for API
  calls, max $5 a day, only these hosts, no swaps at weekends, only Base, turn
  this rule into a policy file.
---

# Policy from a goal

Turn the user's goal into a **draft** `leeway.policy.json` and a few `policy test` cases. The owner reviews, tests and applies it. You never apply it: you do not set `LEEWAY_POLICY_FILE`, edit an MCP client config or `~/.leeway-mcp/config.env`, or restart a server.

The full reference is [docs/POLICY.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/POLICY.md). The essentials follow.

## What the file can and cannot do

- **It only restricts.** A rule can park an action for the owner (`needs_approval`), refuse it (`deny`), or set a tighter budget. It can never allow more than the environment limits, raise a limit, add a grant or widen a list. All matching rules apply, and the strictest wins: `deny` over `needs_approval` over `allow`.
- **No negation.** There is no "everything except" condition. "Only these hosts" or "only these recipients" cannot be written in the file. It belongs to the environment: `LEEWAY_ALLOWLIST` in the MCP client config (exact host names or 0x addresses, no wildcards; anything else above `LEEWAY_MICRO_ALLOWANCE_USD` is refused, so set that to `0` for a strict list), or an x402 budget session the owner starts for named merchants. "Only these chains" can be written: deny every other chain by name.
- **Overall limits are environment settings first.** `LEEWAY_DAILY_LIMIT_USD`, `LEEWAY_PER_TX_LIMIT_USD` and `LEEWAY_HARD_CAP_USD` live in the client config. A rule with no `when` and a budget lowers the overall daily budget from inside the file.
- **Unknown fields fail closed.** A `deny` or `needs_approval` rule that tests a field the action does not state still matches.

When part of the goal cannot be expressed in the file, say so plainly and name the environment setting that does it. Never pretend a rule covers it.

## Format (JSON only, strict)

```
{ "version": 1, "description": "...", "rules": [ { "name": "...", "description": "...", "when": { ... }, "effect": "deny", "budget": { ... } } ] }
```

- `version`: `1`. `description`: optional, up to 1000 characters. `rules`: up to 200.
- Rule `name`: unique, 1-64 letters, digits, `.`, `_`, `-`. Rule `description`: optional, up to 500 characters; the owner sees it in approval requests.
- `effect`: `allow`, `needs_approval` or `deny`. An `allow` rule without a budget changes nothing (`policy check` warns).
- `budget`: `per_tx_usd` and / or `daily_usd` (UTC day), and `over`: `needs_approval` (default) or `deny`.
- No comments, no trailing commas, no unknown or duplicate keys, no empty lists.

Conditions in `when` (all must match; a list matches when any entry does):

| Condition | Values |
|---|---|
| `chain` | `ethereum`, `base`, `arbitrum`, `optimism`, `polygon`, `bsc`, `avalanche`, `robinhood`, `base-sepolia`, `sepolia`, `polygon-amoy` |
| `action` | `transfer`, `contract_call`, `revoke`, `swap`, `x402`, `permit`, `signature` |
| `asset` | token symbol, `native`, or a 0x token address |
| `counterparty` | host (`api.example.com`, `*.example.com` for its subdomains, not the bare domain; no wildcard on a public suffix), 0x address, or `kyberswap` |
| `contract` | 0x address of the contract called |
| `method` | 4-byte selector or function signature, such as `transfer(address,uint256)` |
| `usd` | `{ "min": ..., "max": ... }`, inclusive |
| `slippage_bps` | `{ "min": ..., "max": ... }` |
| `protocol` | `x402` or `mpp` (with `action: x402` only) |
| `utc_hours` | `{ "from": 0-23, "to": 1-24 }` in UTC, wraps past midnight |
| `days` | `sun` ... `sat` (UTC) |
| `x402_index` | x402 Endpoint Facts, only with `LEEWAY_X402_INDEX` set; see POLICY.md |

## Steps

1. Restate the goal as a short list of constraints, and mark each one **file** or **environment**.
2. Write the draft as `leeway.policy.json` in a folder the user names (default `./leeway-policy/`), and 3 to 6 cases in `./leeway-policy/tests/cases.json`: at least one allowed, one parked or refused per rule. Give every case `chain` and `at` so chain and time rules do not match by accident.
3. List the environment settings the owner would set in their MCP client config, if any.
4. Give the owner the commands to run in their own terminal. Both only read the file and write nothing:

   ```
   npx -y leeway-mcp@latest policy check --policy ./leeway-policy/leeway.policy.json
   npx -y leeway-mcp@latest policy test ./leeway-policy/tests --policy ./leeway-policy/leeway.policy.json
   npx -y leeway-mcp@latest policy replay --policy ./leeway-policy/leeway.policy.json --since 30d
   ```

   `check` validates and prints the sha256; `test` exits 0 when every case passes, 1 on a mismatch, 2 when the file or a case is invalid; `replay` shows what the draft would have changed on the real ledger. If a command reports an error, fix the draft and give the commands again.
5. Say how the owner applies it, as their step: keep the file where the agent's OS user cannot write it, set `LEEWAY_POLICY_FILE` to its path in the MCP client config of the server that signs, and restart that server. This plugin's own server is read-only, so the file matters for the owner's signing server.

## Example

Goal: "My agent pays for API calls, max $5 a day, only api.example-weather.com and data.example-maps.com."

- File: API payments only; $5 a day in all.
- Environment: the two hosts as `LEEWAY_ALLOWLIST=api.example-weather.com,data.example-maps.com` with `LEEWAY_MICRO_ALLOWANCE_USD=0`; `LEEWAY_DAILY_LIMIT_USD=5` makes the same daily limit hold outside the file too.

```json
{
  "version": 1,
  "description": "API agent: pays for x402 APIs only, at most $5 a UTC day in all",
  "rules": [
    {
      "name": "api-payments-only",
      "description": "This agent only pays for API calls: transfers, swaps, contract calls, permits and other signatures are refused",
      "when": { "action": ["transfer", "contract_call", "swap", "permit", "signature"] },
      "effect": "deny"
    },
    {
      "name": "five-a-day",
      "description": "Every payment together: $5 a UTC day, then refused until the next day",
      "effect": "allow",
      "budget": { "daily_usd": 5, "over": "deny" }
    }
  ]
}
```

```json
{
  "cases": [
    { "name": "an API call is allowed", "input": { "action": "x402", "chain": "base", "counterparty": "api.example-weather.com", "value_usd": 0.1, "at": "2026-12-02T10:00:00Z" }, "expect": { "decision": "allow", "rules": ["five-a-day"] } },
    { "name": "the sixth dollar of the day is refused", "input": { "action": "x402", "chain": "base", "counterparty": "api.example-weather.com", "value_usd": 0.5, "at": "2026-12-02T18:00:00Z" }, "history": [ { "action": "x402", "chain": "base", "counterparty": "data.example-maps.com", "value_usd": 4.8, "at": "2026-12-02T09:00:00Z" } ], "expect": { "decision": "deny", "rules": ["five-a-day"] } },
    { "name": "a transfer is refused", "input": { "action": "transfer", "chain": "base", "counterparty": "0x2222222222222222222222222222222222222222", "asset": "usdc", "value_usd": 1, "at": "2026-12-02T10:00:00Z" }, "expect": { "decision": "deny", "rules": ["api-payments-only", "five-a-day"] } }
  ]
}
```

Revoking an allowance stays possible (it is not in the deny list), which keeps the owner's way out open.

## Rules

- Draft only. The owner reviews and applies the file; never apply it yourself, and never edit Leeway's config or a client config.
- Use only the keys and values above. If a goal needs something else, say it cannot be expressed and name the setting that can.
- A draft never loosens anything: when in doubt between `needs_approval` and `allow`, write `needs_approval`.
- This is a starting point for the owner's review, not compliance or legal advice.
