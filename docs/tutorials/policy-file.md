# A policy file in 5 minutes

**Goal:** write a `leeway.policy.json`, validate it, test it against fixture cases and replay it against your ledger, before it guards anything. You end with a reviewed policy and tests that CI can run.

A policy file can only make Leeway stricter: a rule can park an action for the owner or refuse it, never allow more than the environment limits. Reference: [POLICY.md](../POLICY.md).

## Prerequisites

- Node.js 18.17 or newer. No wallet, no keys: nothing in this tutorial can sign.
- Windows PowerShell: write `npx.cmd` instead of `npx` (PowerShell may block `npx.ps1`), and set variables with `$env:NAME = "value"`.

## Steps

**1. Write the policy.** In an empty folder, save this as `leeway.policy.json`:

```json tutorial-file path=leeway.policy.json
{
  "version": 1,
  "description": "First policy: testnets only, small spends, contract calls ask the owner",
  "rules": [
    {
      "name": "testnets-only",
      "description": "This agent does not touch mainnets",
      "when": { "chain": ["base", "ethereum", "arbitrum", "optimism", "polygon"] },
      "effect": "deny"
    },
    {
      "name": "small-spends",
      "description": "$5 per action and $20 per UTC day, then the owner decides",
      "effect": "allow",
      "budget": { "per_tx_usd": 5, "daily_usd": 20, "over": "needs_approval" }
    },
    {
      "name": "contract-calls-ask",
      "description": "Every contract call asks the owner, whatever its value",
      "when": { "action": "contract_call" },
      "effect": "needs_approval"
    }
  ]
}
```

**2. Validate it.**

```bash tutorial-run
npx -y leeway-mcp policy check --policy leeway.policy.json
```

```text tutorial-expect
leeway.policy.json: valid · version 1 · 3 rules · sha256 302c6673eac3a7ca9780577999e50f399294722c1dfaf7f32d7d917627ec0cf5
First policy: testnets only, small spends, contract calls ask the owner
Rules (the policy file only restricts: each matching rule can park or deny, never allow more):
testnets-only: when chain arbitrum|base|ethereum|optimism|polygon → deny
small-spends: always → allow · budget $5/tx $20/day, then needs_approval
contract-calls-ask: when action contract_call → needs_approval
Canonical form (keys sorted, hosts canonical, methods as selectors; the sha256 is over this):
```

The sha256 is computed over the canonical form, so reformatting the file does not change it. `doctor`, every decision and every ledger entry show it, so you can tell which version of the rules was in force.

**3. Write test cases.** Save this as `tests/cases.json`:

```json tutorial-file path=tests/cases.json
{
  "cases": [
    {
      "name": "a $2 x402 payment on Base Sepolia passes",
      "input": { "action": "x402", "chain": "base-sepolia", "counterparty": "api.example.com", "value_usd": 2 },
      "expect": { "decision": "allow", "rules": ["small-spends"] }
    },
    {
      "name": "$8 is over the per-action budget",
      "input": { "action": "transfer", "chain": "base-sepolia", "value_usd": 8 },
      "expect": { "decision": "needs_approval", "rules": ["small-spends"] }
    },
    {
      "name": "the daily budget counts today's earlier spends",
      "input": { "action": "x402", "chain": "base-sepolia", "value_usd": 4, "at": "2026-12-02T15:00:00Z" },
      "history": [{ "action": "x402", "chain": "base-sepolia", "value_usd": 18, "at": "2026-12-02T09:00:00Z" }],
      "expect": { "decision": "needs_approval", "rules": ["small-spends"] }
    },
    {
      "name": "mainnet is refused, whoever approves",
      "input": { "action": "transfer", "chain": "base", "value_usd": 1 },
      "expect": { "decision": "deny", "rules": ["testnets-only", "small-spends"] }
    },
    {
      "name": "no chain given: the deny rule matches (unknown fields fail closed)",
      "input": { "action": "transfer", "value_usd": 1 },
      "expect": { "decision": "deny" }
    }
  ]
}
```

The last case matters: a `deny` or `needs_approval` rule that tests a field the action does not state still applies. Give `chain` (and `at` for time rules) in the cases that should not hit those rules.

**4. Run the tests.**

```bash tutorial-run
npx -y leeway-mcp policy test tests --policy leeway.policy.json
```

```text tutorial-expect
policy leeway.policy.json (sha256 302c6673eac3a7ca…) · 5 cases
✓ a $2 x402 payment on Base Sepolia passes  · allow (small-spends)
✓ $8 is over the per-action budget  · needs_approval (small-spends)
✓ the daily budget counts today's earlier spends  · needs_approval (small-spends)
✓ mainnet is refused, whoever approves  · deny (small-spends, testnets-only)
✓ no chain given: the deny rule matches (unknown fields fail closed)  · deny (small-spends, testnets-only)
all 5 policy cases passed
```

The exit code is 0 when every case passes, 1 on a mismatch (the trace is printed) and 2 when the policy or a case is invalid. In CI: `npx -y leeway-mcp policy test tests --policy leeway.policy.json`.

**5. Replay it against your ledger.** This re-evaluates the spends Leeway already recorded under the new file and changes nothing:

```bash tutorial-run
npx -y leeway-mcp policy replay --policy leeway.policy.json --since 30d
```

On a machine where Leeway has not spent anything yet, the ledger is empty:

```text tutorial-expect
replay of leeway.policy.json (sha256 302c6673eac3a7ca…) over ….leeway-mcp…ledger.jsonl
ledger: 0 line(s), chain intact · spends since … UTC
0 spend(s), $0.00 in total, each re-evaluated as if the environment policy allowed it (it did, or the owner approved it):
would allow          0
would park (approve) 0  · $0.00
would deny           0  · $0.00
Nothing was changed: replay only reads the ledger.
```

With history, it shows how many spends the file would have allowed, parked and refused, by rule.

**6. Turn it on.** Set `LEEWAY_POLICY_FILE` to the file's absolute path in your MCP client's `env` (the policy file is read from the environment only, never from `config.env`), then restart the server. Check it from a terminal:

```bash tutorial-run
export LEEWAY_POLICY_FILE="$PWD/leeway.policy.json"
npx -y leeway-mcp doctor
```

PowerShell: `$env:LEEWAY_POLICY_FILE = "$PWD\leeway.policy.json"`, then `npx.cmd -y leeway-mcp doctor`.

```text tutorial-expect
✓ policy file          …leeway.policy.json · 3 rules (1 deny, 1 allow, 1 needs_approval) · sha256 302c6673eac3a7ca… · can only restrict
✓   rule               testnets-only: when chain arbitrum|base|ethereum|optimism|polygon → deny
✓   rule               small-spends: always → allow · budget $5/tx $20/day, then needs_approval
✓   rule               contract-calls-ask: when action contract_call → needs_approval
```

## What just happened

You wrote rules that only restrict, checked them in canonical form, tested them against cases (including the fail-closed one), and replayed them against the real ledger without touching state. Once `LEEWAY_POLICY_FILE` is set, every decision, approval request and ledger entry names the rules that matched. A missing or invalid file stops the server, so a broken policy never fails open.

## Next

- Keep the file where the agent's OS user cannot write it, and review it like code: [POLICY.md, why the file can only restrict](../POLICY.md#why-the-file-can-only-restrict).
- Four starting points with test cases: [`examples/policies/`](../../examples/policies/).
- Put the same policy in front of a wallet you already have: [Leeway Firewall in 5 minutes](firewall.md).
- All tutorials: [index](README.md).
