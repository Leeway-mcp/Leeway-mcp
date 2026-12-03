# Changelog

## Server

### Unreleased
- One-click install: "Add to Cursor" deeplink, VS Code / VS Code Insiders install links and a copyable `claude mcp add leeway -- npx -y leeway-mcp` on the site (index `#install`, docs quick start) and in the README, all read-only by default (`LEEWAY_EXECUTION=off`)
- Claude Desktop MCP Bundle: `server/mcpb/manifest.json` (MCPB spec 0.3, settings form for signing, chains, limits, allowlist and Telegram, token and chat id stored as sensitive) and `server/scripts/build-mcpb.mjs` (`npm run build:mcpb`), validated and packed with the official `@anthropic-ai/mcpb@2.1.2` CLI. The npm publish workflow attaches `leeway-<version>.mcpb` to each server release
- `LEEWAY_EXECUTION` also accepts `false` / `0` / `no` as off (what an MCP Bundle boolean sends)
- `server.json`: `title`, `websiteUrl`, `LEEWAY_EXECUTION`; owner steps for the MCP Registry and Smithery in `docs/REGISTRY.md`. `check-site-claims` also fails on a `.mcpb` or release-asset link that does not exist
- Robinhood Chain (mainnet, chain id 4663, gas in ETH) as chain `robinhood`: `get_balance`, `get_gas`, `scan_token` (GoPlus covers 4663), `swap_quote` (KyberSwap), `simulate_tx` (`eth_simulateV1` works on Robinhood's public RPC `https://rpc.mainnet.chain.robinhood.com`), explorer links to Blockscout. WETH is curated. Execution stays off unless the owner opts in with `LEEWAY_EXECUTION_CHAINS=robinhood`, like every mainnet
- Honest gaps: DefiLlama has no price index for Robinhood Chain tokens (ERC-20 prices come from CoinGecko platform `robinhood` only, native ETH as before); the GoPlus approval index does not cover 4663, so `list_allowances` says `not supported on robinhood: …` and reads only the `pairs` passed
- `scan_token` without GoPlus data (any chain) now returns a limited on-chain scan instead of a bare `unknown`: bytecode present, ERC-20 metadata, totalSupply, `owner()`, EIP-1967 implementation / beacon / admin slots. It is labelled `limited: true`, never scores (`risk_score: null`) and lists what it did not check
- `equity_policy_check` says when holdings were not read because the token has no verified contract on the requested chain
- Tests: `test/robinhood.js` (offline chain config, opt-in gate, unsupported paths, limited scan; live read-only checks that skip on network failure)
### 0.7.1 · Fixes
- `x402_quote` now reads x402 v2 payment requirements from the base64 `PAYMENT-REQUIRED` header, not only the v1 JSON body. It shares one parser with `x402_pay`: a valid header wins, otherwise the body is read, and a 402 with neither returns no options and an `error` instead of a guess. Each option now carries `amount_atomic` and `payable` (whether `x402_pay` can settle it). Only USDC on Base / Base Sepolia is priced in USD; other assets are listed with `amount_usd: null` (before, every amount was divided by 1e6 whatever the asset). The policy decision is made on the cheapest priced option
- Grant reservations work across processes: `claimGrant()` checks and reserves a grant's room under the cross-process ledger lock, against the ledger and the open claims of every process (kept in `<ledger log name>.claims.json` next to the ledger log, e.g. `ledger.claims.json`). Two Leeway processes sharing one ledger (stdio + HTTP) can no longer both spend the same grant. `claimGrant()` returns a claim id; `record()` releases exactly that claim under the same lock; failed payments and swaps release theirs (`releaseClaim()`); a claim never released lapses after 10 minutes as before
- Swap grants are scoped to the sold token on one chain: counterparty `kyberswap:<chain>:<sellTokenAddress>` (native coin `0xeeee…eeee`). `swap_quote` / `execute_swap` evaluate grants with that scope (returned as `policy.grantScope`), while budgets, allow/deny lists and the ledger still use `kyberswap`. Swap approvals carry `grant_scope`, and Telegram's Approve + 1h grant on a swap creates the scoped grant. CLI: `grant kyberswap:base:<token> <usd> <hours>`
- Backward compatibility: a plain `kyberswap` grant (0.7.0, covered every swap) can no longer be created and no longer covers anything. Existing ones are listed with status `unscoped` (CLI: "pre-0.7.1 swap grant: covers nothing") until they expire, and can still be revoked; a pending 0.7.0 swap approval gets Approve once without a grant. A scope string passed as a plain merchant (e.g. through `policy_check`) matches no grant
- `list_grants` / `listGrants()`: each grant has a `scope` (`counterparty`, `swap` with chain and sell token, or `unscoped_swap`)
- Docs: policy_check example shows the real `evaluate()` fields (`counterparty`, `lastHour`, `grant`, `coveredReasons`); x402_quote, list_grants, spending_report and verify_ledger examples match the code; `LEEWAY_ALLOWLIST` is described as the restriction it is (swaps count as `kyberswap`), with example allowlists and profiles that no longer deny every swap; `get_gas` lists the testnet chains; `PORT` is documented; the admin token also guards the dashboard
- Tests: `test/x402.js` (mock merchant: v1 body, v2 header, both, malformed, non-USDC asset), `test/grant-race.js` (two processes racing for one grant), swap grant scope checks in `test/grants.js`
### Unreleased
- Security and trust: `SECURITY.md` (private reporting, response targets, scope, safe harbour), `docs/THREAT_MODEL.md` (assets, trust boundaries, threats mapped to code, known limitations), Contributor Covenant 2.1, issue and PR templates, `docs/MAINTAINERS.md`
- Supply chain: GitHub Actions pinned by commit SHA, least-privilege workflow permissions, OpenSSF Scorecard workflow, Dependabot (npm + Actions), `npm-publish.yml` publishing from a GitHub Release with `--provenance` and a CycloneDX SBOM attached to the release
- Dependencies: `cross-spawn` 7.0.6 → 7.1.2 in the lockfile (GHSA-ghv9-86vm-4v8m, via the MCP SDK); `overrides` pins `ws` to 8.23.0 in `server/` and `community/` (GHSA-37g9-w4hg-h9qr; `viem` 2.57.17 pins `ws` 8.21.0 and no `viem` release fixes it yet). Leeway uses only HTTP transports, so `ws` is not loaded at runtime. The override applies to installs from this repository, not to users of the published package

### 0.7.0 · Delegation
- Spend grants: time-boxed, scoped pre-approvals ("up to $X to counterparty Y for N hours", optional per-spend cap). A matching spend that would need approval passes with the reason `covered by grant <id> ($x of $y left, expires <time>)`; grants never override a deny and never cover tokenized-stock buys. Owner-only: Telegram button or CLI `grant <counterparty> <usd> <hours> [--per-tx <usd>]`, `grants`, `revoke-grant <id>`. Limits `LEEWAY_GRANT_MAX_HOURS` (24) and `LEEWAY_GRANT_MAX_USD` (daily limit); store `LEEWAY_GRANTS` (default `grants.json` next to the ledger)
- Grant usage comes from the ledger: spends under a grant carry a `grant` field in the hash-chained log (older entries without it still verify); the executor re-checks and reserves a grant's room right before signing
- `list_grants` (read-only): active and recently expired grants with spent and remaining USD; `spending_report` lists active grants
- Telegram approvals show the simulation summary (assets out / in with USD, allowances granted, risk verdict, counterparty, policy reasons) with Approve once / Approve + 1h grant / Deny buttons. The grant is max(request value, per-tx limit) for 1 hour, capped by `LEEWAY_GRANT_MAX_USD`, and is offered for x402 payments, swaps (not tokenized stocks) and plain transfers
- Ledger performance: evaluation keeps an in-memory index and reads only the bytes appended since the last call (by any process); rewritten logs are re-read in full; `verify_ledger` still reads everything
- Owner console: `leeway-mcp doctor` prints a ✓ / ! / ✗ checklist with a one-line fix for each item. It checks Node, every policy limit (velocity and counterparty budgets too), execution chains (warns on mainnet), wallet mode and address (never key material), RPC `eth_chainId` per enabled chain, the approval channel (Telegram `getMe`, webhook, CLI), ledger file + `verifyLedger` + today's spend, the approvals store and the HTTP bind. Tokens are masked; it exits 1 when anything is ✗
- Read-only dashboard on the HTTP transport: `GET /dashboard` (self-contained page, no CDN) and `GET /dashboard/data` (JSON), both behind `LEEWAY_ADMIN_TOKEN`. Shows today's spend vs limit, counterparty budgets, last-hour velocity, 30-day history, ledger integrity, pending and recent approvals, wallet and chains, and spend grants once the policy engine provides them. Constant-time token check, `no-store`, `nosniff`, `no-referrer`, nonce CSP; 404 when no owner token is set; no write endpoints
- Approval records carry the evaluated counterparty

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

### 0.3.1
- Popup: a small, dismissible card "Help shape Leeway Guard: 2-minute survey" with a "What's new in 0.3.1" line. It is only a plain link that opens `https://leeway.icu/leaderboard.html#survey` in a new tab: no network request, no ID, nothing sent. It sits below the last checks, never over a verdict, and stays hidden once dismissed until the next extension version (the only thing stored is the dismissed version number, in `storage.local`)
- Version 0.3.1 in the manifest, popup footer and `window.__leewayGuard`

### 0.3.0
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
