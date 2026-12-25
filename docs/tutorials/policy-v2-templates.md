# Start from a policy template in 5 minutes

**Goal:** turn one of Leeway's policy templates into your own `leeway.policy.json`: list the templates, copy one with its test cases, change three of its rules (an allow-list with `not_in`, a weekly budget per counterparty, business hours in a time zone), test the result, and replay it against a ledger, before it guards anything.

Templates are new in leeway-mcp 1.1.0, and so is policy file version 2, which the edits below use. Like every policy file, a template can only make Leeway stricter: a rule can park an action for the owner or refuse it, never allow more than the environment limits. **Templates are starting points, not compliance or legal advice.** Reference: [POLICY.md, Templates](../POLICY.md#templates) and [Versions](../POLICY.md#versions). New to policy files? Start with [a policy file in 5 minutes](policy-file.md).

## Prerequisites

- Node.js 18.17 or newer, leeway-mcp 1.1.0 or newer. No wallet, no keys: nothing in this tutorial can sign.
- Windows PowerShell: write `npx.cmd` and `npm.cmd` instead of `npx` and `npm` (PowerShell may block the `.ps1` scripts), and set variables with `$env:NAME = "value"`.

## Steps

**1. List the templates.** In an empty folder:

```bash tutorial-run
npx -y leeway-mcp policy templates
```

```text tutorial-expect
Policy templates (starting points, not compliance or legal advice; like every policy file they can only restrict):
dex-trader               11 rules  an agent that swaps tokens on Base through Leeway's guarded swap and does nothing else
night-mode                6 rules  stricter rules while nobody is watching, 22:00-07:00 and at weekends in the owner's time zone (Europe/London here, daylight saving time included: set tz to yours); daytime is left to the environment and to any other rules you merge in
read-only-research        2 rules  an agent that reads (risk scans, quotes, balances, policy_explain) and never spends
robinhood-stock-trader   11 rules  an agent that trades Robinhood Chain stock tokens (TSLA, AAPL, NVDA, MSFT, SPY) through the guarded swap
screening-strict         10 rules  for owners who want unknown counterparties kept out
subscription-payments     5 rules  an agent that pays one subscription in USDC on Base to a fixed vendor address
team-budget              13 rules  several agents on one wallet (multi-agent mode, LEEWAY_AGENTS_FILE) share one team budget
testnet-only              2 rules  for building and testing an agent
treasury-payouts         10 rules  an agent that prepares stablecoin payouts on Base or Ethereum to a fixed list of recipients, where every payout goes to the approvers (with team approvals, LEEWAY_APPROVERS_FILE and LEEWAY_QUORUM decide how many)
x402-api-consumer        13 rules  an agent that pays for APIs over x402 in USDC on Base and does nothing else
Copy one into the current directory: leeway-mcp policy init --template <name>   (docs/POLICY.md, "Templates")
```

What each one refuses, parks and leaves to the environment: [`examples/policies/templates/README.md`](../../examples/policies/templates/README.md).

**2. Copy one.** This tutorial uses `treasury-payouts`: stablecoin payouts on Base or Ethereum to a fixed list of recipients, every payout reviewed, a budget per vendor, business hours.

```bash tutorial-run
npx -y leeway-mcp policy init --template treasury-payouts
```

```text tutorial-expect
wrote leeway.policy.json (template treasury-payouts, 10 rules, sha256 1f8de5de525a8897…) and policy-tests…treasury-payouts…cases.json
A template is a starting point, not compliance or legal advice. Next:
1. edit leeway.policy.json: replace the example hosts and addresses, adjust the budgets
2. leeway-mcp policy test policy-tests…treasury-payouts --policy leeway.policy.json   (update the cases to match your edits)
3. leeway-mcp policy replay --policy leeway.policy.json --since 30d   (what it would have changed)
4. set LEEWAY_POLICY_FILE=…leeway.policy.json in the MCP client config env and restart the server
```

`init` only creates files: if `leeway.policy.json` or the cases file already exists, it stops with exit 1 and writes nothing.

**3. Run the template's own cases.** Before you change anything:

```bash tutorial-run
npx -y leeway-mcp policy test policy-tests/treasury-payouts --policy leeway.policy.json
```

```text tutorial-expect
policy leeway.policy.json (sha256 1f8de5de525a8897…) · 18 cases
✓ a $1,200 USDC payout to a vendor at 10:00 UTC goes to the approvers  · needs_approval (daily-ceiling, every-payout-reviewed, vendor-budget)
✓ a payout to an address not on the list is refused, whoever approves  · deny (daily-ceiling, every-payout-reviewed, listed-recipients-only)
✓ a transfer that names no recipient is refused (fail closed)  · deny (daily-ceiling, every-payout-reviewed, listed-recipients-only)
✓ payouts to one vendor past $10,000 a day are refused  · deny (daily-ceiling, every-payout-reviewed, vendor-budget)
✓ a payout at 19:00 UTC is refused  · deny (business-hours, daily-ceiling, every-payout-reviewed, vendor-budget)
✓ a revoke stays possible  · allow
all 18 policy cases passed
```

(Shortened: the run prints all 18.)

**4. Make it yours: edit three rules.** Open `leeway.policy.json` and change these three rules (the other seven stay as they are):

```json
    {
      "name": "listed-recipients-only",
      "description": "The recipients (replace these): three vendors and the payroll account. A payout to any other address is refused, whoever approves; so is a transfer that also pays someone off the list",
      "when": { "action": "transfer", "counterparty": { "not_in": ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222", "0x3333333333333333333333333333333333333333", "0x4444444444444444444444444444444444444444"] } },
      "effect": "deny"
    },
```

- **The allow-list** (`not_in`): a new vendor, `0x4444…4444`, joins the list. A `deny` rule with `not_in` refuses a transfer when **any** of its parties is off the list, and also a transfer that names no recipient (unknown fails closed).

```json
    {
      "name": "vendor-budget",
      "description": "Each vendor (replace these): above $5,000 a payout, $10,000 a UTC day or $20,000 an ISO week to that vendor, refused even with approvals",
      "when": { "action": "transfer", "counterparty": ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222", "0x4444444444444444444444444444444444444444"] },
      "effect": "allow",
      "budget": { "per_tx_usd": 5000, "daily_usd": 10000, "weekly_usd": 20000, "per": "counterparty", "over": "deny" }
    },
```

- **A weekly budget per counterparty**: `weekly_usd` counts the ISO week (Monday 00:00 to Sunday 24:00, UTC unless the budget sets `tz`), and `"per": "counterparty"` gives each vendor a budget of its own, counted from the hash-chained ledger. The new vendor gets one too.

```json
    {
      "name": "business-hours",
      "description": "Payouts outside 08:00-18:00 Berlin time (daylight saving time included) are refused: approvers are not around to look",
      "when": { "action": "transfer", "hours": { "from": "18:00", "to": "08:00" }, "tz": "Europe/Berlin", "usd": { "min": 0.01 } },
      "effect": "deny"
    },
```

- **Hours plus `tz`**: `utc_hours` becomes local `hours` in `Europe/Berlin` (an IANA name; use yours). The window follows daylight saving time: 17:30 UTC is 18:30 in Berlin in December (refused), and 07:30 UTC is 09:30 in Berlin in July (inside business hours; under `utc_hours` it was refused).

<details>
<summary>The whole file after the edits</summary>

```json tutorial-file path=leeway.policy.json
{
  "version": 2,
  "description": "Template treasury-payouts (version 2): an agent that prepares stablecoin payouts on Base or Ethereum to a fixed list of recipients, where every payout goes to the approvers (with team approvals, LEEWAY_APPROVERS_FILE and LEEWAY_QUORUM decide how many). A payout to anyone not on the list is refused. Business hours on weekdays, a budget per vendor that refuses beyond it, a payout ceiling and a daily ceiling. A starting point, not compliance or legal advice: replace the recipient addresses and run policy test before use.",
  "rules": [
    {
      "name": "payouts-only",
      "description": "The treasury agent pays out: no trading, no paywalls, no contract calls, no permits or other signatures (revoking an allowance stays possible)",
      "when": { "action": ["swap", "x402", "contract_call", "permit", "signature"] },
      "effect": "deny"
    },
    {
      "name": "stablecoins-only",
      "description": "Payouts move stablecoins; the native coin and the usual volatile tokens are refused",
      "when": { "action": "transfer", "asset": ["native", "eth", "weth", "wbtc", "cbbtc", "pol", "bnb", "avax"] },
      "effect": "deny"
    },
    {
      "name": "base-and-ethereum-only",
      "description": "Payouts run on Base or Ethereum; any other chain, testnets included, is refused",
      "when": { "action": "transfer", "chain": { "not_in": ["ethereum", "base"] } },
      "effect": "deny"
    },
    {
      "name": "listed-recipients-only",
      "description": "The recipients (replace these): three vendors and the payroll account. A payout to any other address is refused, whoever approves; so is a transfer that also pays someone off the list",
      "when": { "action": "transfer", "counterparty": { "not_in": ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222", "0x3333333333333333333333333333333333333333", "0x4444444444444444444444444444444444444444"] } },
      "effect": "deny"
    },
    {
      "name": "every-payout-reviewed",
      "description": "Every payout waits for the approvers; a spend grant or budget session never covers it",
      "when": { "action": "transfer", "usd": { "min": 0.01 } },
      "effect": "needs_approval"
    },
    {
      "name": "vendor-budget",
      "description": "Each vendor (replace these): above $5,000 a payout, $10,000 a UTC day or $20,000 an ISO week to that vendor, refused even with approvals",
      "when": { "action": "transfer", "counterparty": ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222", "0x4444444444444444444444444444444444444444"] },
      "effect": "allow",
      "budget": { "per_tx_usd": 5000, "daily_usd": 10000, "weekly_usd": 20000, "per": "counterparty", "over": "deny" }
    },
    {
      "name": "payout-ceiling",
      "description": "Nothing above $25,000 in one payout, whoever approves",
      "when": { "usd": { "min": 25000.01 } },
      "effect": "deny"
    },
    {
      "name": "daily-ceiling",
      "description": "All payouts together: $50,000 a UTC day, then refused until the next day",
      "when": { "action": "transfer" },
      "effect": "allow",
      "budget": { "daily_usd": 50000, "over": "deny" }
    },
    {
      "name": "business-hours",
      "description": "Payouts outside 08:00-18:00 Berlin time (daylight saving time included) are refused: approvers are not around to look",
      "when": { "action": "transfer", "hours": { "from": "18:00", "to": "08:00" }, "tz": "Europe/Berlin", "usd": { "min": 0.01 } },
      "effect": "deny"
    },
    {
      "name": "no-weekend-payouts",
      "when": { "action": "transfer", "days": ["sat", "sun"], "usd": { "min": 0.01 } },
      "effect": "deny"
    }
  ]
}
```

</details>

**5. Test the edits.** The template's 18 cases still pass after these edits: none of them covers what you changed. Add cases that do, in a file of their own next to the template's (`policy test` reads every `*.json` in the folder). Save this as `policy-tests/treasury-payouts/my-edits.json`:

```json tutorial-file path=policy-tests/treasury-payouts/my-edits.json
{
  "description": "Cases for the three edits. 2026-11-30 is a Monday; 2026-12-02 a Wednesday.",
  "cases": [
    {
      "name": "a payout to the new vendor goes to the approvers",
      "input": { "action": "transfer", "chain": "base", "counterparty": "0x4444444444444444444444444444444444444444", "asset": "usdc", "value_usd": 800, "at": "2026-12-02T10:00:00Z" },
      "expect": { "decision": "needs_approval", "rules": ["every-payout-reviewed", "vendor-budget", "daily-ceiling"] }
    },
    {
      "name": "a vendor past $20,000 this week is refused (Monday and Tuesday count)",
      "input": { "action": "transfer", "chain": "base", "counterparty": "0x1111111111111111111111111111111111111111", "asset": "usdc", "value_usd": 2500, "at": "2026-12-02T15:00:00Z" },
      "history": [
        { "action": "transfer", "chain": "base", "counterparty": "0x1111111111111111111111111111111111111111", "value_usd": 4500, "at": "2026-11-30T09:00:00Z" },
        { "action": "transfer", "chain": "base", "counterparty": "0x1111111111111111111111111111111111111111", "value_usd": 4500, "at": "2026-11-30T14:00:00Z" },
        { "action": "transfer", "chain": "base", "counterparty": "0x1111111111111111111111111111111111111111", "value_usd": 4500, "at": "2026-12-01T09:00:00Z" },
        { "action": "transfer", "chain": "base", "counterparty": "0x1111111111111111111111111111111111111111", "value_usd": 4500, "at": "2026-12-01T14:00:00Z" }
      ],
      "expect": { "decision": "deny", "rules": ["every-payout-reviewed", "vendor-budget", "daily-ceiling"] }
    },
    {
      "name": "the same payouts last week do not count",
      "input": { "action": "transfer", "chain": "base", "counterparty": "0x1111111111111111111111111111111111111111", "asset": "usdc", "value_usd": 2500, "at": "2026-12-02T15:00:00Z" },
      "history": [
        { "action": "transfer", "chain": "base", "counterparty": "0x1111111111111111111111111111111111111111", "value_usd": 4500, "at": "2026-11-26T09:00:00Z" },
        { "action": "transfer", "chain": "base", "counterparty": "0x1111111111111111111111111111111111111111", "value_usd": 4500, "at": "2026-11-26T14:00:00Z" },
        { "action": "transfer", "chain": "base", "counterparty": "0x1111111111111111111111111111111111111111", "value_usd": 4500, "at": "2026-11-27T09:00:00Z" },
        { "action": "transfer", "chain": "base", "counterparty": "0x1111111111111111111111111111111111111111", "value_usd": 4500, "at": "2026-11-27T14:00:00Z" }
      ],
      "expect": { "decision": "needs_approval", "rules": ["every-payout-reviewed", "vendor-budget", "daily-ceiling"] }
    },
    {
      "name": "17:30 UTC in December is 18:30 in Berlin: refused",
      "input": { "action": "transfer", "chain": "base", "counterparty": "0x2222222222222222222222222222222222222222", "asset": "usdc", "value_usd": 100, "at": "2026-12-02T17:30:00Z" },
      "expect": { "decision": "deny", "rules": ["every-payout-reviewed", "vendor-budget", "daily-ceiling", "business-hours"] }
    },
    {
      "name": "07:30 UTC in July is 09:30 in Berlin: goes to the approvers",
      "input": { "action": "transfer", "chain": "base", "counterparty": "0x2222222222222222222222222222222222222222", "asset": "usdc", "value_usd": 100, "at": "2026-07-01T07:30:00Z" },
      "expect": { "decision": "needs_approval", "rules": ["every-payout-reviewed", "vendor-budget", "daily-ceiling"] }
    }
  ]
}
```

```bash tutorial-run
npx -y leeway-mcp policy test policy-tests/treasury-payouts --policy leeway.policy.json
```

```text tutorial-expect
policy leeway.policy.json (sha256 466bd482099de20b…) · 23 cases
✓ a $1,200 USDC payout to a vendor at 10:00 UTC goes to the approvers  · needs_approval (daily-ceiling, every-payout-reviewed, vendor-budget)
✓ a payout at 19:00 UTC is refused  · deny (business-hours, daily-ceiling, every-payout-reviewed, vendor-budget)
✓ a revoke stays possible  · allow
✓ a payout to the new vendor goes to the approvers  · needs_approval (daily-ceiling, every-payout-reviewed, vendor-budget)
✓ a vendor past $20,000 this week is refused (Monday and Tuesday count)  · deny (daily-ceiling, every-payout-reviewed, vendor-budget)
✓ the same payouts last week do not count  · needs_approval (daily-ceiling, every-payout-reviewed, vendor-budget)
✓ 17:30 UTC in December is 18:30 in Berlin: refused  · deny (business-hours, daily-ceiling, every-payout-reviewed, vendor-budget)
✓ 07:30 UTC in July is 09:30 in Berlin: goes to the approvers  · needs_approval (daily-ceiling, every-payout-reviewed, vendor-budget)
all 23 policy cases passed
```

(Shortened: the run prints all 23.) Four of the five new cases fail against the template as shipped, so each one checks one of your edits. The exit code is 0 when every case passes, 1 on a mismatch (the trace is printed) and 2 when the policy or a case is invalid; in CI: `npx -y leeway-mcp policy test policy-tests/treasury-payouts --policy leeway.policy.json`.

**6. Replay it against a ledger.** `policy replay` re-evaluates the spends a ledger recorded under the candidate file, each with the history the live decision had (so weekly budgets count the earlier spends of the week), and changes nothing. By default it reads your own ledger (`~/.leeway-mcp/ledger.jsonl`). To see the template at work on spends, write a demo ledger: a week of payouts, hash-chained like a real one, in a folder of its own. The script uses Leeway's own ledger code, so install the package in this folder first:

```bash
npm init -y
npm install leeway-mcp
```

Save this as `demo-ledger.mjs` (`leeway-mcp/src/policy.js` is Leeway's internal ledger module, used here only to write demo entries):

```js tutorial-file path=demo-ledger.mjs
// demo-ledger.mjs: a week of treasury payouts in a demo ledger in ./demo-ledger (never ~/.leeway-mcp), hash-chained
// like a real one, written with Leeway's own ledger code. Only for trying `policy replay`: nothing is signed or sent.
import path from 'node:path';

const dir = path.resolve('demo-ledger');
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_POLICY_FILE: '',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'),
  LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
});
const { record, verifyLedger } = await import('leeway-mcp/src/policy.js'); // imported after the paths are set

const USDC = ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'usdc'];
const VENDOR_A = '0x1111111111111111111111111111111111111111';
const VENDOR_B = '0x2222222222222222222222222222222222222222';
const PAYROLL = '0x3333333333333333333333333333333333333333';
const NEW_VENDOR = '0x4444444444444444444444444444444444444444';
const pay = (at, usd, to, chain = 'base') =>
  record({ valueUsd: usd, counterparty: to, memo: `payout of ${usd} USDC on ${chain}`, policy: { action: { type: 'transfer', chain, assets: USDC } }, now: Date.parse(at) });

pay('2026-11-30T09:30:00Z', 4500, VENDOR_A); // Monday
pay('2026-11-30T14:00:00Z', 4500, VENDOR_A);
pay('2026-12-01T10:00:00Z', 4500, VENDOR_A); // Tuesday
pay('2026-12-01T15:00:00Z', 4500, VENDOR_A);
pay('2026-12-02T09:00:00Z', 3000, VENDOR_A); // Wednesday: $21,000 to vendor A this week
pay('2026-12-02T10:00:00Z', 800, NEW_VENDOR);
pay('2026-12-02T11:00:00Z', 250, '0x9999999999999999999999999999999999999999'); // not on the list
pay('2026-12-02T17:30:00Z', 1200, PAYROLL); // 18:30 in Berlin
pay('2026-12-03T07:30:00Z', 600, VENDOR_B); // Thursday, 08:30 in Berlin
pay('2026-12-03T12:00:00Z', 900, VENDOR_B, 'arbitrum');

const v = verifyLedger();
console.log(`demo ledger: ${v.entries} spends, hash chain ${v.ok ? 'intact' : 'BROKEN'}, in ${dir}`);
```

Write it, then replay the edited file against it:

```bash tutorial-run
node demo-ledger.mjs
export LEEWAY_LEDGER="$PWD/demo-ledger/ledger.json"
npx -y leeway-mcp policy replay --policy leeway.policy.json
```

PowerShell: `$env:LEEWAY_LEDGER = "$PWD\demo-ledger\ledger.json"`.

```text tutorial-expect
demo ledger: 10 spends, hash chain intact, in …demo-ledger
replay of leeway.policy.json (sha256 466bd482099de20b…) over …demo-ledger…ledger.jsonl
ledger: 10 line(s), chain intact
10 spend(s), $24750.00 in total, each re-evaluated as if the environment policy allowed it (it did, or the owner approved it):
would allow          0
would park (approve) 6  · $19400.00
would deny           4  · $5350.00
by rule (an entry can match several):
every-payout-reviewed        park 10  · $24750.00
vendor-budget                deny 1  · $3000.00
listed-recipients-only       deny 1  · $250.00
business-hours               deny 1  · $1200.00
base-and-ethereum-only       deny 1  · $900.00
first 10 of 10 changed:
#1 2026-11-30 09:30 $4500.00 0x1111111111111111111111111111111111111111 [transfer base] → needs_approval (every-payout-reviewed)
#5 2026-12-02 09:00 $3000.00 0x1111111111111111111111111111111111111111 [transfer base] → deny (every-payout-reviewed, vendor-budget)
#6 2026-12-02 10:00 $800.00 0x4444444444444444444444444444444444444444 [transfer base] → needs_approval (every-payout-reviewed)
#7 2026-12-02 11:00 $250.00 0x9999999999999999999999999999999999999999 [transfer base] → deny (listed-recipients-only, every-payout-reviewed)
#8 2026-12-02 17:30 $1200.00 0x3333333333333333333333333333333333333333 [transfer base] → deny (every-payout-reviewed, business-hours)
#9 2026-12-03 07:30 $600.00 0x2222222222222222222222222222222222222222 [transfer base] → needs_approval (every-payout-reviewed)
#10 2026-12-03 12:00 $900.00 0x2222222222222222222222222222222222222222 [transfer arbitrum] → deny (base-and-ethereum-only, every-payout-reviewed)
Nothing was changed: replay only reads the ledger.
```

(Shortened: the run lists all 10.) Every payout would wait for the approvers. The fifth payout to vendor A this week is refused: with it, vendor A gets $21,000 in the ISO week, over the new $20,000. The payout to the new vendor is parked for review, not refused. The payroll payout at 17:30 UTC is 18:30 in Berlin, outside business hours; the Thursday payout at 07:30 UTC is 08:30 in Berlin, inside them (under the template's UTC hours, it would have been refused).

Then close this terminal (or `unset LEEWAY_LEDGER`), so nothing else reads the demo ledger. Against your own ledger, in a new terminal: `npx -y leeway-mcp policy replay --policy leeway.policy.json --since 30d`.

**7. Turn it on.** Set `LEEWAY_POLICY_FILE` to the file's absolute path in your MCP client's `env` (the policy file is read from the environment only, never from `config.env`) and restart the server. `npx -y leeway-mcp doctor` then shows the file, its rules and its sha256: see [a policy file in 5 minutes, step 6](policy-file.md#steps).

## What just happened

You started from a template instead of a blank file, ran its own cases, changed three rules with version 2 conditions (an allow-list, a weekly budget per vendor, local business hours), wrote cases that check each change, and replayed the result against a ledger without touching any state. The file can still only restrict: every rule you edited can park or refuse a payout, none can allow more than the environment does.

## Next

- Every condition, budget and time zone rule: [POLICY.md](../POLICY.md). Why the file can only restrict: [POLICY.md](../POLICY.md#why-the-file-can-only-restrict).
- The eleven templates, what each leaves to the environment, and how to merge two: [`examples/policies/templates/README.md`](../../examples/policies/templates/README.md).
- Put a policy in front of a wallet you already have: [Leeway Firewall in 5 minutes](firewall.md).
- All tutorials: [index](README.md).
