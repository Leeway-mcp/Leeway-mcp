# Changelog

## Server

### Unreleased (0.8.0)
On-chain enforcement, opt-in. Off by default: with `LEEWAY_ONCHAIN_LIMITS` unset or `off` the server behaves exactly as 0.7.2 (same 25 tools, same outputs; the new modules are not even loaded). Guide: [docs/ONCHAIN_LIMITS.md](docs/ONCHAIN_LIMITS.md).
- **On-chain spend limit with Coinbase Spend Permissions** (`LEEWAY_ONCHAIN_LIMITS=spend-permissions`). The owner's USDC stays in the owner's own Coinbase Smart Wallet / Base Account; the agent is only the `spender` of an EIP-712 SpendPermission the owner signs, enforced by Coinbase's audited `SpendPermissionManager` (`0xf852…67Ad`, Base and Base Sepolia). The policy maps to it: allowance = min(daily limit, hard cap) USDC per period (default 1 day, aligned to UTC midnight like the ledger), end = start + 7 days. Configurable: `LEEWAY_SP_ACCOUNT`, `LEEWAY_SP_CHAIN`, `LEEWAY_SP_PERIOD`, `LEEWAY_SP_DAYS`, `LEEWAY_SP_RENEW_HOURS`, `LEEWAY_SP_FALLBACK`, `LEEWAY_SP_PERMIT_URL`, `LEEWAY_SP_RPC`, `LEEWAY_SP_FILE`. USDC only for now
- **Execution.** After every existing off-chain check (simulation, policy, approvals, grants, deny lists, 0.7.2 rules), a USDC payment, x402 payment or USDC sale on the permission's chain that the permission covers pulls exactly its amount with `spend` and pays in the same batch: one atomic UserOperation `[approveWithSignature (first time), spend, payment]` in smart account mode; transactions in order in EOA mode (a payment that fails after its pull is reported as `pulled_unspent`); for x402 the pull is confirmed before the authorization is signed. The pull is dry-run against the contract first (eth_call, or eth_simulateV1 together with the signature registration) and the whole batch is simulated together; simulation counts the pull as funding, not income, so the policy sees the real outgoing value
- **Not covered → owner approval.** Above what is left this period, revoked, expired, not started, not signed, owner wallet short of USDC, RPC unreachable, or the contract's dry run refuses: the spend goes to the normal Telegram / CLI / webhook approval with the reason, and if approved is paid from the agent wallet's own balance as before. The agent never asks for, signs or widens a permission. `LEEWAY_SP_FALLBACK=block` refuses instead. A deny stays a deny; grants never cover such a spend; non-USDC spends are unchanged; USDC sent back to the owner wallet is never funded by the permission
- **Owner signing page** `site/permit.html` (leeway.icu/permit.html): static, no backend. It rebuilds the permission from the URL fragment the CLI prints, recomputes the EIP-712 hash in the browser (own keccak-256, no library) and refuses a link whose hash, token or parameters do not match, shows the permission in plain words (amount per day, term, worst case), connects the owner's wallet through EIP-6963 / injected providers or, for passkey wallets, the Base Account SDK 2.6.0 loaded on demand from jsDelivr with SRI, asks for `eth_signTypedData_v4`, and shows the signature with the `store-signature` command. `action=revoke` sends `revoke(permission)` from the owner's wallet
- **CLI** `leeway-mcp onchain-limits init | renew | link | typed-data | store-signature | status | spend-calldata | revoke | revoke-as-spender`. `store-signature` verifies the signature (ECDSA, ERC-1271, ERC-6492 for undeployed smart wallets, plus a dry run of `approveWithSignature`) and that the permission matches the configured owner wallet, spender, token, period, start and end, before storing it. `renew` prepares the next term starting exactly when the current one ends (permissions add up, so they never overlap); it takes over automatically
- **Status and reconciliation.** The contract's spend in the current period is compared with the pulls recorded in the ledger (new optional `funding` field on ledger entries). `doctor`, the dashboard (new card), Telegram (`/limits` in the owner chat, reminders before expiry and on a mismatch, at most once a day each), approval messages ("On-chain: …") and the new `onchain_limits` tool show allowance, spent, left, period reset, expiry, renewal and worst case
- **Revoke.** `onchain-limits revoke` prints the owner's revoke link and calls; the agent can stop itself with the new tool `revoke_onchain_permission` or `onchain-limits revoke-as-spender --yes` (`revokeAsSpender`)
- Threat model: S15 and a rewritten L1. Residual risk with the feature on: a compromised server or agent key can still pull what is left this period and the full allowance of each later period until the end or a revoke, and off-chain rules (lists, per-tx, velocity, approvals) do not bind that; the manager contract becomes an owner of the owner's wallet
- Migration from 0.7 smart mode is a documented guide, no automatic fund moves
- Tests: `test/onchainLimits.js` (mapping, typed data, period math, configuration, signatures: valid / wrong signer / wrong parameters / wrong chain, store and renewal, reconciliation, flag off: 25 tools and identical outputs; live with `--live`: getHash on Base Sepolia, ERC-6492 smart-wallet signature, `[approveWithSignature, spend, transfer]` against the real contract with state overrides, `ExceededSpendPermission`), `test/onchainExec.js` (execute.js with a mocked chain: covered spend → one batch, over allowance / revoked / expired / unsigned / RPC down / contract refusal → approval, block mode, x402, flag off ignores everything), `test/permitPage.js` (Playwright, not in `npm test`)
- `simulateTx` and `swapQuote` take an optional `funding` / `fundingCalls` (unused unless the flag is on)
- **Smart account mode only by default.** With the flag on and `LEEWAY_ACCOUNT=eoa` (or unset) the on-chain limits refuse to run (fail closed; `doctor` says why) unless `LEEWAY_SP_ALLOW_EOA=1`: in EOA mode pull and payment are two transactions, not atomic. The agent's kill switch works in either mode. Renewal reminder default: 48h before the end
- **Signing page without a CDN.** The Base Account SDK (`@base-org/account@2.6.0`) is served from leeway.icu (`site/vendor/`) with its SRI hash; the page's CSP now allows scripts from its own origin only. `server/scripts/vendor-base-account.mjs` downloads it from npm and checks the npm integrity and the file hash; `--check` runs in `npm test`
- **Contract verified.** `server/scripts/verify-spend-permission-manager.mjs [--recompile]`: the SpendPermissionManager on Base and Base Sepolia is byte for byte the verified source (Sourcify exact match, official repo at the deploy commit `ff1689c`, local solc-js 0.8.28 build with independently computed immutables)
- **End-to-end on Base Sepolia.** `server/scripts/e2e-onchain-limits.mjs` + [docs/E2E-0.8.md](docs/E2E-0.8.md): dry run by default (whole flow and Leeway's own smart-mode payment path against the real contracts, simulated); `--live` with explicit test keys signs, pays twice inside the allowance, hits the allowance (owner approval), revokes and prints a verification table read from the chain
- Live tests no longer depend on a third-party wallet: a deterministic counterfactual Coinbase Smart Wallet plus eth_call state overrides (`test/fixtures/smartWallet.js`)

### 0.7.2 · Security
Upgrade recommended for everyone running 0.7.0 or 0.7.1. Details will be published in a security advisory.

Reported by a researcher. Thanks to @anakintrading94 for the report.
- **Token approvals now always need a human.** An allowance moves no value when it is signed, so it was valued at $0 and a limited ERC-20 approval to a contract could pass as a micro-payment, without approval, after which the spender could take up to the approved amount. Now any allowance or operator right the agent would grant (ERC-20 `approve` / `increaseAllowance`, ERC-721 `approve`, `setApprovalForAll`, EIP-2612 / DAI `permit`, Permit2 `approve` / `permit`) needs owner approval whatever its size, and no micro-allowance or spend grant covers it. It is detected from the simulation logs and from the calldata of every step, so a node without log tracing does not hide it. Revokes (amount 0) still pass. The exact approve step of a swap stays covered by that swap's own decision; a swap route that would grant any other allowance is refused. The simulation reports these as `granted_allowances`
- **Owner approval key.** `leeway-mcp owner-key init` creates an Ed25519 key whose private half is encrypted with an owner passphrase (scrypt + AES-256-GCM). With it, an approval or a spend grant counts only if it is signed: by the owner on the CLI (`approve`, `grant`: the passphrase is read from a terminal only, never from arguments, environment or a pipe) or by the server's attestation of a button pressed in the Telegram owner chat. Signatures cover the request id, the exact parameters and the use-by time (grants: every field that decides what they cover) and are checked when an approval is used and when a grant is matched or claimed, so editing `approvals.json` or `grants.json` has no effect. With an owner key the admin endpoint can only deny. `LEEWAY_OWNER_PUBKEY` pins the public key; `owner-key show` prints it. Without an owner key nothing changes, but `doctor` and the startup log now warn that any process running as the server's OS user can approve, and `doctor` flags state files writable by that user. An agent with a shell as the same OS user can still change the server's configuration: run the server as a separate OS user or in a container (threat model L2)
- **Approved approvals expire.** An approval that was approved but not used stayed usable indefinitely. It must now be used within `LEEWAY_APPROVAL_USE_MIN` (default: `LEEWAY_APPROVAL_TTL_MIN`, 15 minutes) of the decision; after that it reads `expired` and a new approval is needed. Approval records show `use_by`. A missing or unparseable expiry on an approval or a spend grant now counts as expired, and claiming a grant always checks its expiry against the real clock

Found in an internal audit:
- **Parallel requests could overrun the limits.** Requests evaluated at the same time all saw the same remaining budget, so many micro-payments sent in parallel could exceed the daily limit, velocity limits and counterparty budgets without approval. Every allowed spend is now re-checked and reserved right before signing under the cross-process ledger lock (`reserveSpend`), and open reservations count like ledger entries until the spend is recorded or released. Approval use is also serialised across processes
- **x402 payments the merchant reported as failed were not counted.** Once the signed authorization is sent, the merchant can settle it until it expires, whatever it answers. The spend is now recorded as soon as the authorization has been sent (memo `unconfirmed` when the response did not confirm it)
- **Deny list and budgets matched only the literal name.** A merchant host written with a trailing dot, a port or different case, an ERC-20 transfer whose recipient (not the token contract) is denylisted, and an x402 pay-to address on the deny list are now all caught. Counterparties are normalised (lower case, no trailing dot, no port) for budgets, lists, grants and the ledger, so `api.shop:8443` and `api.shop.` share `api.shop`'s budget. x402 merchant hosts that look like a 0x address are refused
- Swaps now also refuse a route whose simulation has a high-severity finding (flagged recipient, approval to a wallet), like any other transaction
- Tests: `test/security.js` (agent-only reproductions of each issue: approvals, expiry with a fake clock, parallel payments, deny-list variants; offline), `test/owner-key.js` (owner key, CLI on a pipe, hand-edited approvals and grants, Telegram attestation, admin endpoint, doctor)

Also in 0.7.2:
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
