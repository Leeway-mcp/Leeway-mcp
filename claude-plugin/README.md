# Leeway plugin for Claude Code

Leeway: spending limits, approvals and a verifiable ledger for AI agents that pay, in front of the wallet you already use. This plugin is the read-only start: it adds the [Leeway MCP server](https://github.com/Leeway-mcp/Leeway-mcp) (npm: [`leeway-mcp`](https://www.npmjs.com/package/leeway-mcp)) and a few skills to Claude Code. Before Claude pays, swaps, approves or sends anything, it checks the recipient, the token and the exact transaction with Leeway's tools, asks Leeway's policy engine, and tells you plainly whether it looks OK, needs your approval, or should not go ahead. When Leeway refuses something, Claude explains why and what you, the owner, can do. Nothing in the plugin can approve or spend: approvals stay with you, outside Claude Code. When you let an agent pay, the limits, your approvals and the ledger come from a Leeway server you set up yourself, signing with its own agent key or, through Leeway Firewall, in front of a wallet you already use (see [Turning signing on](#turning-signing-on)).

## Install

Inside Claude Code:

```
/plugin marketplace add Leeway-mcp/Leeway-mcp
/plugin install leeway@leeway-mcp
```

Or in one step: `/plugin install leeway --marketplace Leeway-mcp/Leeway-mcp` (Claude Code 2.1.275 or later).

From your shell: `claude plugin marketplace add Leeway-mcp/Leeway-mcp`, then `claude plugin install leeway@leeway-mcp` (or `claude plugin install leeway --marketplace Leeway-mcp/Leeway-mcp` on 2.1.292 or later). The marketplace is the whole Leeway repository; to fetch only the plugin, add it with `--sparse .claude-plugin claude-plugin`.

Then run `/mcp` and look for `plugin:leeway:leeway`. Updates: `claude plugin update leeway@leeway-mcp` (auto-update is off for third-party marketplaces unless you turn it on).

## What it contains

- **MCP server `leeway`.** Starts `npx -y leeway-mcp@1.14.0` over stdio (pinned to a released version; each plugin release moves the pin to the newest server) with:
  - `LEEWAY_PROFILE=readonly`: only the 26 read-only tools are listed, so none can sign
  - `LEEWAY_EXECUTION=off`: every signing path is off as well
  - `LEEWAY_DAILY_LIMIT_USD=50` and `LEEWAY_PER_TX_LIMIT_USD=25`: limits ready for when you turn signing on

  These are the same settings as Leeway's one-click installs.

Skills Claude uses on its own when a request matches (you can also type them):

- **`check-before-you-pay`.** When you ask Claude to pay, swap, approve or send. It calls `check_address`, `scan_token`, `swap_quote` or `simulate_tx`, `policy_check` (and `policy_explain`) and `x402_quote`. It never asks for a private key, treats "needs approval" as final until you decide, and explains refusals. By hand: `/leeway:check-before-you-pay`.
- **`explain-refusal`.** When a Leeway tool says deny, needs approval or do not sign. Claude explains each reason in plain words from the result, `policy_explain`'s rule trace, `my_budget` and `radar_alerts`, and lists what you can do: approve or deny in Telegram or with `leeway-mcp approve <id>`, a grant or budget session, or the setting that decided. It never suggests a way around a limit.
- **`policy-from-goal`.** Describe a goal ("my agent pays for API calls, max $5 a day, only these hosts") and Claude drafts a `leeway.policy.json` and `policy test` cases using only conditions the policy engine supports, says what the file cannot express, uses policy file version 2 for allow-lists (hosts, recipients, tokens) when your server is leeway-mcp 1.1.0 or later (with an older server, a host allow-list is `LEEWAY_ALLOWLIST` in your client config), suggests a policy template when one fits, and gives you the `leeway-mcp policy check`, `policy test` and `policy replay` commands. You review and apply it; Claude never does.

Commands only you start:

- **`/leeway-status`** (also `/leeway:leeway-status`): budget left today, the last 7 days of spending, ledger integrity, spend radar alerts and budget sessions.
- **`/leeway-policy [action]`**: the limits in force, what needs a human, the owner policy file, and an optional dry run such as `/leeway-policy x402 0.50 api.example.com`.
- **`/leeway-ledger [1d|7d|30d|90d]`**: a summary of recent ledger activity from `verify_ledger`, `spend_report`, `ledger_export` and `spending_report`: spend by day and counterparty, owner approvals and denials, the latest entries. No secrets and no raw export are printed.
- **`/leeway-guard-check <calldata or typed-data JSON>`**: Leeway's verdict on something you were asked to sign. Calldata goes through `simulate_tx`, `check_address`, `scan_token` and `policy_explain`; for EIP-712 typed data Claude reads the permit, transfer or order (no Leeway tool simulates a signature) and runs the same address, token and policy checks. Informational only: nothing is signed or approved.

One hook:

- **A warning, never a block.** Before Claude calls a payment-like tool of any MCP server other than this plugin's own (tool names with pay, paid, tip, checkout, purchase, order, transfer, swap, withdraw, deposit, bridge, mint, x402, approve, permit, sign, and wallet RPC verbs such as eth_sendTransaction, eth_sendRawTransaction, eth_signTypedData, personal_sign and wallet_sendCalls), Claude Code shows a warning: this plugin's checks do not cover that tool, and unless it is a Leeway server you set up yourself, Leeway's limits and owner approvals do not apply to it. The hook prints a fixed message and nothing else; it makes no permission decision, so the call goes through Claude Code's normal permission flow. Read tools (names that start with list, get, quote, simulate and the like, unless they end in pay or paid) and this plugin's own tools are skipped.

No skill pre-approves a tool (`allowed-tools` is never set), and no skill or hook can approve anything for you or weaken a Leeway decision.

## What it runs and contacts

- `npx` downloads `leeway-mcp` from the npm registry (registry.npmjs.org) and runs it on your machine.
- The server reads public data: PublicNode RPC endpoints and Robinhood Chain's public RPC, GoPlus Security (token and address risk), DefiLlama and CoinGecko (prices), KyberSwap (swap quotes), Yahoo Finance and Nasdaq (stock reference prices). `x402_quote` requests the URL you give it.
- It keeps its spend ledger and state in `~/.leeway-mcp/` on your machine. It sends nothing to Leeway. Telegram and other approval channels are used only if you configure them yourself.
- The hook runs `echo` with a fixed message. It reads nothing and contacts nothing.
- No API keys are needed. See the [privacy policy](https://leeway.icu/privacy.html).

## Turning signing on

The plugin's server never signs. The plugin sets `LEEWAY_PROFILE` and `LEEWAY_EXECUTION` in the server's environment, and `~/.leeway-mcp/config.env` cannot override environment settings. To let an agent sign (Base Sepolia testnet by default), add Leeway as your own MCP server with the settings you choose, as the [main README](https://github.com/Leeway-mcp/Leeway-mcp#readme) describes: a wallet, an owner key and an approval channel. To keep the wallet you already use, put [Leeway Firewall](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/FIREWALL.md) (`npx leeway-mcp proxy`, a local JSON-RPC proxy that holds no key) in front of it instead. The skills work with that server too. Every spend still goes through simulation, the policy engine and your approval.

## Changelog

The plugin has its own version since 1.1.0. It starts a pinned `leeway-mcp` release, and each plugin release moves the pin to the newest server.

### 1.1.7

- Starts `leeway-mcp@1.14.0`. Skills, commands and the hook are unchanged.

### 1.1.6

- Starts `leeway-mcp@1.9.1`. Skills, commands and the hook are unchanged.

### 1.1.5

- Starts `leeway-mcp@1.9.0`. Skills, commands and the hook are unchanged.

### 1.1.4

- Starts `leeway-mcp@1.5.4`. Skills, commands and the hook are unchanged.

### 1.1.3

- Starts `leeway-mcp@1.5.3`. Skills, commands and the hook are unchanged.

### 1.1.2

- Starts `leeway-mcp@1.5.2`. Skills, commands and the hook are unchanged.

### 1.1.1

- Starts `leeway-mcp@1.5.1`. Skills, commands and the hook are unchanged.

### 1.1.0

- Skills `explain-refusal` and `policy-from-goal`; commands `/leeway-ledger` and `/leeway-guard-check`.
- `policy-from-goal` knows policy file version 2 (leeway-mcp 1.1.0): `in` / `not_in` allow-lists, `merchant`, `agent`, `hours` and `tz`, weekly and monthly budgets, and the ten templates.
- A warn-only PreToolUse hook for payment-like tools of other MCP servers (trade tools included).
- Starts `leeway-mcp@1.4.0`.
- Checked against the Claude Code plugin docs of 2026-12-07; install in one step with `--marketplace`.

### 1.0.2

- The MCP server read-only, `check-before-you-pay`, `/leeway-status` and `/leeway-policy`.

Leeway reduces risk but cannot remove it. This is not financial advice. MIT license.
