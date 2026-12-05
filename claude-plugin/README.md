# Leeway plugin for Claude Code

Leeway: spending guardrails for AI agents. This plugin adds the [Leeway MCP server](https://github.com/Leeway-mcp/Leeway-mcp) (npm: [`leeway-mcp`](https://www.npmjs.com/package/leeway-mcp)) and a **check-before-you-pay** skill to Claude Code. Before Claude pays, swaps, approves or sends anything, it checks the recipient, the token and the exact transaction with Leeway's tools, asks Leeway's policy engine, and tells you plainly whether it looks OK, needs your approval, or should not go ahead.

## Install

Inside Claude Code:

```
/plugin marketplace add Leeway-mcp/Leeway-mcp
/plugin install leeway@leeway-mcp
```

From your shell: `claude plugin marketplace add Leeway-mcp/Leeway-mcp`, then `claude plugin install leeway@leeway-mcp`. The marketplace is the whole Leeway repository; to fetch only the plugin, add it with `--sparse .claude-plugin claude-plugin`.

Then run `/mcp` and look for `plugin:leeway:leeway`.

## What it contains

- **MCP server `leeway`.** Starts `npx -y leeway-mcp@latest` over stdio with:
  - `LEEWAY_PROFILE=readonly`: only the 24 read-only tools are listed, so none can sign
  - `LEEWAY_EXECUTION=off`: every signing path is off as well
  - `LEEWAY_DAILY_LIMIT_USD=50` and `LEEWAY_PER_TX_LIMIT_USD=25`: limits ready for when you turn signing on

  These are the same settings as Leeway's one-click installs.
- **Skill `check-before-you-pay`.** Claude uses it on its own when you ask it to pay, swap, approve or send. It calls `check_address`, `scan_token`, `swap_quote` or `simulate_tx`, `policy_check` (and `policy_explain`) and `x402_quote`. It never asks for a private key, treats "needs approval" as final until you decide, and explains refusals. Run it by hand with `/leeway:check-before-you-pay`.
- **`/leeway-status`** (also `/leeway:leeway-status`): budget left today, the last 7 days of spending, ledger integrity, spend radar alerts and budget sessions.
- **`/leeway-policy [action]`** (also `/leeway:leeway-policy`): the limits in force, what needs a human, the owner policy file, and an optional dry run such as `/leeway-policy x402 0.50 api.example.com`.

The plugin has no hooks and pre-approves no tools. It cannot approve anything for you, and it never weakens a Leeway decision.

## What it runs and contacts

- `npx` downloads `leeway-mcp` from the npm registry (registry.npmjs.org) and runs it on your machine.
- The server reads public data: PublicNode RPC endpoints and Robinhood Chain's public RPC, GoPlus Security (token and address risk), DefiLlama and CoinGecko (prices), KyberSwap (swap quotes), Yahoo Finance and Nasdaq (stock reference prices). `x402_quote` requests the URL you give it.
- It keeps its spend ledger and state in `~/.leeway-mcp/` on your machine. It sends nothing to Leeway. Telegram and other approval channels are used only if you configure them yourself.
- No API keys are needed. See the [privacy policy](https://leeway.icu/privacy.html).

## Turning signing on

The plugin's server never signs. The plugin sets `LEEWAY_PROFILE` and `LEEWAY_EXECUTION` in the server's environment, and `~/.leeway-mcp/config.env` cannot override environment settings. To let an agent sign (Base Sepolia testnet by default), add Leeway as your own MCP server with the settings you choose, as the [main README](https://github.com/Leeway-mcp/Leeway-mcp#readme) describes: a wallet, an owner key and an approval channel. The skill works with that server too. Every spend still goes through simulation, the policy engine and your approval.

Leeway reduces risk but cannot remove it. This is not financial advice. MIT license.
