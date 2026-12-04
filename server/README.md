<p align="center"><img src="https://raw.githubusercontent.com/Leeway-mcp/Leeway-mcp/main/.github/assets/readme-hero.png" alt="Leeway" width="100%" /></p>

# leeway-mcp

**Give your agents leeway, not a private key.**

MCP server that gives Claude, Cursor and any AI agent safe, policy-guarded access to on-chain value. No API keys needed.

```json
{
  "mcpServers": {
    "leeway": {
      "command": "npx",
      "args": ["-y", "leeway-mcp"],
      "env": { "LEEWAY_DAILY_LIMIT_USD": "50", "LEEWAY_PER_TX_LIMIT_USD": "25" }
    }
  }
}
```

**26 tools.** Read-only: `get_price`, `trending_tokens`, `get_gas`, `get_balance`, `scan_token`, `check_address`, `swap_quote`, `simulate_tx`, `policy_check`, `x402_quote`, `spending_report`, `list_sessions`, `verify_ledger`. Equity Rails: `get_equity_quote`, `parity_check`, `market_hours`, `equity_policy_check`. Execution: `wallet_info`, `send_transaction`, `execute_swap`, `x402_pay`, `list_allowances`, `revoke_allowance`, `approval_status`, `list_approvals`, `list_grants`.

Every spend is simulated, checked by a policy engine enforced in code (`allow` / `needs_approval` / `deny`), and parked for your approval in Telegram when needed. The agent signs only on chains you enable (default: Base Sepolia testnet).

Chains: Ethereum, Base, Arbitrum, Optimism, Polygon, BNB Chain, Avalanche, Robinhood Chain, plus Base Sepolia, Sepolia and Polygon Amoy.

x402: `exact` and `upto` (x402 v2) in Circle USDC at pinned addresses on Base, Polygon PoS, Ethereum, Arbitrum, Avalanche and the Base Sepolia, Polygon Amoy and Sepolia testnets; CAIP-2 network ids (`eip155:137`) or legacy names. An `upto` payment is always charged its authorised maximum (limits, sessions, grants, ledger). `batch-settlement` is refused (escrow deposits cannot be bounded per payment).

Tokenized stocks: xStocks and Ondo Global Markets (Ethereum, Arbitrum, BNB Chain) and, since 0.7.4, Robinhood Chain stock tokens (TSLA, AAPL, NVDA, MSFT, SPY). Robinhood tokens are priced from their Chainlink feed on-chain, adjusted by `uiMultiplier()`, and fail closed when paused, when the feed is older than its heartbeat or when there is no reference price. They are tokenized shares with issuer rules (pause, role-gated mint/burn, chain-level transaction screening), not the stock itself. Buying them needs `LEEWAY_EXECUTION_CHAINS=robinhood`.

**Profiles.** `LEEWAY_PROFILE=readonly` (17 read-only tools, nothing can sign: start here), `payments` (22: adds `x402_pay` and approval / grant status) or `full` (all 26, the default); `LEEWAY_TOOLS=a,b,c` for an explicit list. An unknown name stops the server.

```bash
npx leeway-mcp init            # setup wizard: tighten-only ~/.leeway-mcp/config.env + client config snippets
npx leeway-mcp init-wallet     # agent hot wallet
npx leeway-mcp approve <id>    # approve a parked spend
npx leeway-mcp grant api.example.com 20 4   # owner pre-approves up to $20 to one merchant for 4h
npx leeway-mcp session start --budget 2 --per-payment 0.05 --merchant api.example.com --hours 4   # x402 budget session
npx leeway-mcp doctor         # check the setup, one fix per problem
npx leeway-mcp http            # remote agents over Streamable HTTP
```

Full docs, configuration and roadmap: [github.com/Leeway-mcp/Leeway-mcp](https://github.com/Leeway-mcp/Leeway-mcp) · [Website](https://leeway.icu/) · [X](https://x.com/Leewayicu) · [Telegram](https://t.me/leewaymcp)

MIT · Not financial advice.
