# Changelog

## Server

### 0.6.0 · Control & Proof
- Velocity limits: more than `LEEWAY_MAX_MICRO_PER_HOUR` (10) micro-payments or `LEEWAY_MAX_TX_PER_HOUR` (20) spends in a rolling hour need approval, so a looping agent cannot drain the daily budget $1 at a time
- Per-counterparty daily budgets (`LEEWAY_COUNTERPARTY_LIMITS="api.example.com=5,0xabc…=20"`): a spend above a merchant's or recipient's budget needs approval; spends are recorded per counterparty
- Proof ledger: append-only JSONL (`LEEWAY_LEDGER_LOG`, default `~/.leeway-mcp/ledger.jsonl`), each entry SHA-256 hash-chained to the previous one; history is kept across days; today's entries from an old `ledger.json` are imported once
- `verify_ledger`: recomputes the chain and reports the first broken entry
- `spending_report`: optional `days` (1-30) for per-day totals, plus per-counterparty totals, last-hour counts and the new limits
- Allowance hygiene: `list_allowances` lists the ERC-20 approvals a wallet granted (GoPlus approval index checked against live `allowance()` reads, on-chain `pairs` for testnets) with spender risk and a `REVOKE` / `REVIEW` / `OK` verdict; `revoke_allowance` sends `approve(spender, 0)` through the same simulate, policy and approval gate as `send_transaction`
- Simulation no longer flags the spender of a zero approval (a revoke grants nothing), so revoking a flagged spender is not blocked; synced to the playground and Leeway Guard

### 0.5.0
- ERC-4337 smart accounts (`LEEWAY_ACCOUNT=smart`): the agent acts from a Coinbase Smart Wallet owned by its key; approve + swap is one atomic user operation; optional paymaster; Pimlico public bundler by default on testnets
- Equity guardrails (`equity_policy_check`, enforced in `execute_swap`): market hours, Parity Guard per token, per-trade and per-ticker position caps, 1:1 tokens only

### 0.4.0
- Equity Rails (read-only): `get_equity_quote`, `parity_check`, `market_hours`; verified xStocks and Ondo tokens for TSLA, AAPL, NVDA, SPY

### 0.3.1
- `execute_swap` sells ERC-20 tokens with exact allowances; approve and swap are simulated together and covered by one approval
- Approval webhooks with HMAC-SHA256 signatures (email through Zapier, Make, n8n, Resend)

### 0.3.0
- Agent wallet with policy-gated execution (Base Sepolia by default): `wallet_info`, `send_transaction`, `execute_swap`
- `x402_pay`: USDC payments (x402 v1 and v2, EIP-3009), EIP-712 domain read from the token contract
- Human approvals bound to exact parameters: Telegram buttons, CLI, owner-only HTTP endpoint
- Streamable HTTP transport with separate agent and owner tokens

### 0.2.0
- `swap_quote`: best DEX route with impact, gas, token risk and policy checks
- `simulate_tx`: pre-sign simulation with asset changes, approvals, reverts and fail-closed pricing

### 0.1.0
- MCP server with market, wallet, risk, policy and x402 quote tools

## Leeway Guard (browser extension)

### Unreleased (0.3.0)
- EIP-5792 `wallet_sendCalls` is intercepted (with or without `atomicRequired`): every call is decoded and checked, the batch is simulated in order in one block (each call on its own, with a notice, on nodes without `eth_simulateV1`), the verdict is the worst of the calls, and the overlay lists each call ("Call 2 of 3: approve unlimited USDC to 0x…") with its own verdict
- NFT approvals: `setApprovalForAll(operator, true)` is "Do not sign" when the operator is a plain wallet or flagged and "Review" when it is a contract, with the collection name ("Gives 0x… control of ALL your <collection> NFTs"); `setApprovalForAll(operator, false)` is shown as a revoke; ERC-721 `approve(to, tokenId)` to a plain wallet is "Review"
- Look-alike check on signatures: permit spenders (EIP-2612, DAI-style, Permit2 `PermitSingle` / `PermitBatch` / `PermitTransferFrom`) and `to` / `recipient` / `receiver` fields in typed data; spenders are remembered when you continue a permit, NFT operators when you continue a `setApprovalForAll`
- Offline unit tests `extension/test/coverage.test.mjs` (run by `npm test` and CI); end-to-end scenarios for a batch with a drainer approve, `setApprovalForAll` to a plain wallet and a look-alike Permit2 spender

### 0.2.0
- Look-alike address check against address poisoning: counterparties you continue to (native transfers, ERC-20 `transfer` / `transferFrom` / `approve`) are remembered locally, 200 most recent; a new target with the same first 4 and last 4 hex characters as a remembered address is "Do not sign", the same last 4 only is "Review", a known address shows how often you used it
- Popup: "Remembered addresses: N · Clear"; remembered addresses never leave the device
- Offline unit tests (`extension/test/poison.test.mjs`), run by `npm test` and CI

### 0.1.3
- Popup docs link points to leeway.icu
- Firefox add-on ID `guard@leeway.icu`

### 0.1.2
- Links to docs, GitHub and Telegram in the popup

### 0.1.1
- Per-browser packages (Chrome, Edge, Firefox); DOM rendering without `innerHTML`
- `eth_sign`, `personal_sign` and Sign-In with Ethereum interception with phishing check
- Firefox fallback channel

### 0.1.0
- Transaction and Permit / Permit2 signature firewall, Scan with Leeway, popup
