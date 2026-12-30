<p align="center"><img src="https://raw.githubusercontent.com/Leeway-mcp/Leeway-mcp/main/.github/assets/readme-hero.png" alt="Leeway" width="100%" /></p>

# leeway-mcp

**Give your agents leeway, not a private key.**

MCP server that gives Claude, Cursor and any AI agent policy-guarded access to on-chain value: every spend is simulated, checked against limits enforced in code outside the model, and sent to you when it needs approval. No API keys needed.

```json
{
  "mcpServers": {
    "leeway": {
      "command": "npx",
      "args": ["-y", "leeway-mcp"],
      "env": { "LEEWAY_PROFILE": "readonly", "LEEWAY_DAILY_LIMIT_USD": "50", "LEEWAY_PER_TX_LIMIT_USD": "25" }
    }
  }
}
```

**36 tools.** Read-only: `get_price`, `trending_tokens`, `get_gas`, `get_balance`, `scan_token`, `check_address`, `swap_quote`, `simulate_tx`, `policy_check`, `policy_explain`, `x402_quote`, `spending_report`, `my_budget`, `list_sessions`, `list_intents`, `intent_status`, `verify_ledger`, `ledger_export` (the verified ledger as CSV or JSON, [docs](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/LEDGER_EXPORT.md)), `spend_report`, `radar_alerts`, `verified_statement`, `verified_attest` (preview: the owner-signed [Leeway Verified](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/VERIFIED.md) statement). Equity Rails: `get_equity_quote`, `parity_check`, `market_hours`, `equity_policy_check`. Execution: `wallet_info`, `send_transaction`, `execute_swap`, `x402_pay`, `list_allowances`, `revoke_allowance`, `approval_status`, `list_approvals`, `list_grants`. Intent mandates: `propose_intent` (the owner approves the scope once; see [docs/INTENTS.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/INTENTS.md)).

Every spend is simulated, checked by a policy engine enforced in code (`allow` / `needs_approval` / `deny`), and parked for your approval in Telegram when needed. The agent signs only on chains you enable (default: Base Sepolia testnet).

Chains: Ethereum, Base, Arbitrum, Optimism, Polygon, BNB Chain, Avalanche, Robinhood Chain, HyperEVM, Elysium, plus Base Sepolia, Sepolia, Polygon Amoy and Elysium testnet. On HyperEVM the public RPC does not support `eth_simulateV1` either: with `hyperevm` in `LEEWAY_EXECUTION_CHAINS`, every transaction there needs a human, plain HYPE transfers included, unless `LEEWAY_RPC_HYPEREVM` points at a node that simulates. On Avalanche no public RPC supports `eth_simulateV1`, so if you enable it in `LEEWAY_EXECUTION_CHAINS`, every transaction asks the owner on the public RPC, plain AVAX transfers included; use a keyed RPC that supports simulation (`LEEWAY_RPC_AVALANCHE`) for automatic decisions. `doctor` warns about both.

x402: `exact` and `upto` (x402 v2) in Circle USDC at pinned addresses on Base, Polygon PoS, Ethereum, Arbitrum, Avalanche and the Base Sepolia, Polygon Amoy and Sepolia testnets, and `exact` in USDG (Global Dollar) at its pinned address on Robinhood Chain (`eip155:4663`, counted at $1 like USDC); CAIP-2 network ids (`eip155:137`) or legacy names. Of several payable options, the first the merchant lists on a chain in `LEEWAY_EXECUTION_CHAINS` is paid. An `upto` payment is always charged its authorised maximum (limits, sessions, grants, ledger). `batch-settlement` is refused (escrow deposits cannot be bounded per payment).

Tokenized stocks: xStocks and Ondo Global Markets (Ethereum, Arbitrum, BNB Chain) and, since 0.7.4, Robinhood Chain stock tokens (TSLA, AAPL, NVDA, MSFT, SPY). Robinhood tokens are priced from their Chainlink feed on-chain, adjusted by `uiMultiplier()`, and fail closed when paused, when the feed is older than its heartbeat or when there is no reference price. They are tokenized shares with issuer rules (pause, role-gated mint/burn, chain-level transaction screening), not the stock itself. Buying them needs `LEEWAY_EXECUTION_CHAINS=robinhood`.

**New in 1.14.0: for trading and DeFi bots.** The work built as 1.10 to 1.14 reaches npm in this release ([CHANGELOG](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/CHANGELOG.md)).

- **The key behind Leeway: the sidecar.** `leeway-mcp signer-rpc` holds the wallet key and signs only what the firewall forwards. The `deploy/sidecar` compose recipe runs it in its own container with the key in a volume nothing else mounts; the firewall keeps your limits, the Telegram approvals and the ledger, and holds no key; the bot gets a URL and a token, never a key. `leeway-mcp doctor --sidecar` prints `LOCKED`, or what is missing. Tested offline; treat it as a preview until its Docker path has run live ([docs/SIDECAR.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/SIDECAR.md)).
- **Trading limits.** A router and pool allowlist (`LEEWAY_TRADE_ROUTERS`), a USD cap per token in each trade (`LEEWAY_TRADE_TOKEN_CAPS`), a loss cap per trade (`LEEWAY_TRADE_MAX_LOSS_PCT`) and a daily loss stop that pulls the stop switch by itself (`LEEWAY_TRADE_DAILY_LOSS_USD`). Off until you set one; `leeway-mcp template apply trading` sets them up ([docs/TRADING_LIMITS.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/TRADING_LIMITS.md)).
- **Attacks on a trading bot, offline.** `leeway-mcp try --scenario injection|drain|approve|lookalike-swap`: a trading bot behind the firewall under a poisoned market feed, a looping drain, a malicious allowance and a look-alike token swap, each about 3 seconds, with what the firewall lets through, holds or refuses ([docs/TRY_SCENARIOS.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/TRY_SCENARIOS.md)).
- **In front of Coinbase AgentKit, viem and ethers bots.** Point the bot's RPC URL at the firewall (`leeway-mcp proxy`) and give it an agent token; which AgentKit wallet modes the firewall sees, and which sign and send through a vendor API it never sees ([docs/GUARD_COINBASE_AGENTKIT.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/GUARD_COINBASE_AGENTKIT.md)).

**Policy as code.** `LEEWAY_POLICY_FILE=leeway.policy.json` adds named rules (chain, action, asset, counterparty, contract and method, USD range, UTC hours and days, slippage; effect allow / needs_approval / deny, optional budgets) as a last layer that can only restrict. `leeway-mcp policy check`, `policy test <dir>`, `policy replay --since 30d`; MCP tool `policy_explain`. See docs/POLICY.md in the repository.

**Spend radar.** Analytics and anomaly alerts over the verified ledger (first-ever counterparty, spend spikes, denial bursts, limit probing, new contract methods, unusual hours, x402 price changes, approvals expiring unused), sent to your Telegram chat and webhook. Alerts never block unless you list a rule in `LEEWAY_RADAR_PAUSE_ON`. See [docs/RADAR.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/RADAR.md).

**Ledger export.** `leeway-mcp ledger export --format csv|json|pdf [--since] [--until] [--agent]` writes the hash-chained ledger for your accountant or auditor, from a verified ledger only: every export names the ledger head and how to re-verify it, and the PDF opens with totals per day, counterparty and agent. It contains counterparties and amounts. See [docs/LEDGER_EXPORT.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/LEDGER_EXPORT.md).

**Recipient screening.** A spend to an address on the U.S. Treasury OFAC SDN list (its 0x digital currency addresses, bundled with the list date and SHA-256) is a hard deny that no approval, grant, session or mandate can cover; the firewall and every signer refuse it too. `LEEWAY_SANCTIONS=on|off` (on by default), `leeway-mcp sanctions status|check|update`. A convenience, not legal compliance advice: refresh the list regularly. See [docs/SCREENING.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/SCREENING.md).

**Look-alike recipients.** A new address that shares the first 4 and last 4 hex characters with a known counterparty (one the owner approved, configured or paid on two different UTC days; address poisoning) needs the owner's approval (the owner sees both full addresses, the agent a shortened diff); no micro-allowance, grant, session or mandate covers it. `LEEWAY_LOOKALIKE_PREFIX` / `LEEWAY_LOOKALIKE_SUFFIX` (3 to 6, default 4). `LEEWAY_CHAIN_COUNTERPARTIES=on` (off by default) also compares recipients with the agent wallet's recent on-chain transfers and holds a look-alike or a poison-dust sender for a human. An x402 / MPP pay-to that imitates an address this ledger paid, or a new pay-to of a seller paid before, is held for the owner too (`LEEWAY_X402_PAYTO_CHECK`: `approve` by default, `deny` refuses look-alikes, `off`; env-only). Upgrading from 1.0.x: x402 / MPP pay-tos paid before 1.1.0 are not known (those entries record the host only); put regular pay-tos in `LEEWAY_ALLOWLIST` or `LEEWAY_COUNTERPARTY_LIMITS`. See [docs/SCREENING.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/SCREENING.md#look-alike-recipients-address-poisoning).

**Pluggable signers (preview).** `LEEWAY_SIGNER=privy|turnkey|safe-allowance|safe-propose|safe-roles` keeps your wallet and puts Leeway in front of it: a Privy or Turnkey wallet signs after Leeway's checks (the signed transaction is checked field by field before broadcast), a Safe spends through its AllowanceModule within the owners' allowance, or Leeway proposes Safe transactions the owners sign. Credentials are environment only. If the agent can read them it can bypass Leeway, so isolate it or mirror the limits in the provider's policies. See [docs/SIGNERS.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/SIGNERS.md).

**Profiles.** `LEEWAY_PROFILE=readonly` (26 read-only tools, nothing can sign: start here), `payments` (32: adds `x402_pay`, `wallet_info`, approval / grant status and `propose_intent`) or `full` (all 36, the default); `LEEWAY_TOOLS=a,b,c` for an explicit list. An unknown name stops the server.

```bash
npx leeway-mcp setup           # FIRST, yourself, before the agent has a shell (1.9.0): the wizard, the owner key, its pin written into your MCP client configs, doctor
npx leeway-mcp try             # 1.2.0: 60-second offline demo, a scripted agent against the real policy engine (docs/TRY.md)
npx leeway-mcp init            # setup wizard only: tighten-only ~/.leeway-mcp/config.env + client config snippets
npx leeway-mcp owner-key init  # the owner key on its own (before 1.9.0: run it first, then pin LEEWAY_OWNER_PUBKEY by hand); without one, approve/grant/session start are refused (1.3.0)
npx leeway-mcp init-wallet     # agent hot wallet
npx leeway-mcp approve <id>    # approve a parked spend (owner passphrase)
npx leeway-mcp radar --days 7  # spend radar: analytics and anomaly alerts from the verified ledger
npx leeway-mcp grant api.example.com 20 4   # owner pre-approves up to $20 to one merchant for 4h
npx leeway-mcp session start --budget 2 --per-payment 0.05 --merchant api.example.com --hours 4   # x402 budget session
npx leeway-mcp doctor         # check the setup, one fix per problem
npx leeway-mcp doctor --client .mcp.json   # doctor with the env that client entry starts Leeway with (your shell's may differ)
npx leeway-mcp stop            # 1.9.0: every spend refused at once, in every Leeway process on the ledger (anyone may stop)
npx leeway-mcp resume          # owner only: lifts the stop (owner passphrase)
npx leeway-mcp watch           # 1.9.0: every decision live in your terminal, read-only
npx leeway-mcp owner-state acknowledge-setup   # 1.9.0, last step of a new keyed install: after `upstream add` / `agents add` and the first start, sign that those setup records are yours
npx leeway-mcp owner-state acknowledge-older   # 1.14.0: after an older version (1.9.1 or earlier) ran while LEEWAY_ALLOWLIST_PARTIES was on, sign that you reviewed it (stops the start warning for that record)
npx leeway-mcp ledger acknowledge-rewind   # owner, in a terminal: accept a ledger that went backwards (see the main README)
npx leeway-mcp http            # remote agents over Streamable HTTP
npx leeway-mcp proxy --upstream <rpc-url>   # Leeway Firewall: the same policy in front of any wallet (JSON-RPC proxy on 127.0.0.1:8545)
npx leeway-mcp try --scenario injection   # 1.14.0: a trading bot behind the firewall under attack, offline (also drain, approve, lookalike-swap)
npx leeway-mcp template apply trading   # 1.14.0: the trading limits for a trading or DeFi bot (--dry-run shows the plan)
npx leeway-mcp doctor --sidecar   # 1.14.0, on the Docker host: LOCKED, or what is missing
```

Full docs, configuration and roadmap: [github.com/Leeway-mcp/Leeway-mcp](https://github.com/Leeway-mcp/Leeway-mcp) · [Website](https://leeway.icu/) · [X](https://x.com/Leewayicu) · [Telegram](https://t.me/leewaymcp)

MIT · Not financial advice.
